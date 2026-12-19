// This exercise never targets a deployed URL, live users, or a model provider.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:http2";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { withPostgres } from "./local-pg.mjs";

const headroom = process.argv.includes("--headroom");
const total = headroom ? 10000 : 1000;
const host = "127.0.0.1";
const address = "http://" + host + ":3120";
const servers = [],
  children = [],
  dispatch = [0, 0];
function processFor(file, args, env) {
  const child = spawn(file, args, {
    windowsHide: true,
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  let shown = 0;
  child.stderr.on("data", (chunk) => {
    if (shown++ < 4) console.error(chunk.toString().slice(0, 480));
  });
  return child;
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}
async function instance(i, url) {
  // Each web instance gets its own mock Supabase user endpoint so dispatches can be counted.
  const auth = createServer((req, res) => {
    const match = /^Bearer fixture-(\d+)$/.exec(
      req.headers.authorization || "",
    );
    if (!match || req.url !== "/auth/v1/user") {
      res.writeHead(401).end();
      return;
    }
    dispatch[i]++;
    const id = "user-" + match[1];
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(
      JSON.stringify({
        id,
        email: id + "@example.invalid",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: {},
        user_metadata: {},
      }),
    );
  });
  servers.push(auth);
  auth.listen(0, host);
  await once(auth, "listening");
  const port = 3121 + i;
  const child = processFor(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      host,
      "-p",
      String(port),
    ],
    {
      SUPABASE_URL: "http://" + host + ":" + auth.address().port,
      SUPABASE_PUBLISHABLE_KEY: "local-fixture",
      DATABASE_URL: url,
      LOCAL_DEMO: "",
      GROQ_API_KEY: "",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  );
  await ready(child, "http://" + host + ":" + port);
  return child;
}
async function ready(child, base) {
  for (let n = 0; n < 60; n++) {
    if (child.exitCode !== null) throw Error("Process exited before check");
    try {
      if (
        (await (
          await fetch(base + "/healthz", { signal: AbortSignal.timeout(1500) })
        ).text()) === "ok"
      )
        return;
    } catch {}
    await wait(250);
  }
  throw Error("Readiness timeout");
}
async function page(n) {
  const response = await fetch(address + "/", {
    headers: { cookie: "ew-session=fixture-" + n },
  });
  const body = await response.text();
  assert.ok(
    response.ok && body.includes("Private set [" + n + "]"),
    "Missing dashboard for " + n + " HTTP " + response.status,
  );
}
async function burst(count, offset = 0) {
  const sessions = Array.from({ length: count / 100 }, () => connect(address));
  try {
    await Promise.all(sessions.map((s) => once(s, "remoteSettings")));
    dispatch.fill(0);
    const start = performance.now();
    const results = await Promise.all(
      Array.from(
        { length: count },
        (_, i) =>
          new Promise((resolve) => {
            const n = offset + i + 1;
            const request = sessions[i % sessions.length].request({
              ":path": "/",
              cookie: "ew-session=fixture-" + n,
            });
            let status = 0,
              html = "",
              retry = "";
            const done = (code) =>
              resolve({ code, ms: performance.now() - start });
            request.setEncoding("utf8");
            request.setTimeout(90000, () => {
              done("timeout");
              request.close();
            });
            request.on("response", (h) => {
              status = h[":status"];
              retry = h["retry-after"];
            });
            request.on("data", (d) => {
              html += d;
            });
            request.on("error", () => done("transport-error"));
            request.on("end", () => {
              if (
                status === 503 &&
                retry === "5" &&
                html.includes("Temporarily busy")
              )
                return done("busy");
              if (status !== 200) return done("HTTP " + status);
              const names = html.match(/Private set \[\d+\]/g);
              const valid =
                names?.length &&
                names.every((x) => x === "Private set [" + n + "]") &&
                html.includes("user-" + n + "@example.invalid");
              done(valid ? "ok" : "wrong-workspace");
            });
            request.end();
          }),
      ),
    );
    const counts = {};
    for (const { code } of results) counts[code] = (counts[code] || 0) + 1;
    const times = results
      .filter((r) => r.code === "ok")
      .map((r) => r.ms)
      .sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        count,
        offset,
        counts,
        dispatch,
        successfulP95ms: Math.round(times[Math.ceil(times.length * 0.95) - 1]),
        durationMs: Math.round(performance.now() - start),
      }),
    );
    assert.ok(
      dispatch.every((x) => x > 0),
      "Both servers must receive traffic",
    );
    assert.ok(
      counts.ok > 0 && counts.ok + (counts.busy || 0) === count,
      "Unexpected HTTP errors or incorrect data",
    );
    if (count <= 1000) assert.equal(counts.ok, count);
    return counts;
  } finally {
    for (const s of sessions) s.destroy();
  }
}
await withPostgres(total, async (url) => {
  try {
    const [a, b] = await Promise.all([instance(0, url), instance(1, url)]);
    const proxy = processFor(
      process.env.CADDY_BIN || resolve(".local/tools/caddy/caddy.exe"),
      ["run", "--config", "deploy/Caddyfile"],
      {
        EW_SITE: address,
        EW_PROTOCOLS: "h1 h2c",
        EW_BIND: host,
        EW_WEB_A: host + ":3121",
        EW_WEB_B: host + ":3122",
        NO_PROXY: host,
      },
    );
    await ready(proxy, address);
    await Promise.all([page(1), page(2), page(3), page(4)]);
    await burst(total);
    await page(1);
    assert.equal(a.exitCode, null);
    assert.equal(b.exitCode, null);
    console.log("Dashboard recovery OK");
    await stop(a);
    await wait(4000);
    await page(total);
    console.log("Health-checked failover to one web server OK");
  } finally {
    for (const child of children.reverse()) await stop(child);
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  }
});
