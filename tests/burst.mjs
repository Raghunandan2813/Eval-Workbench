// This exercise never targets a deployed URL, live users, or a model provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:http2";
import { setTimeout as wait } from "node:timers/promises";
import { address, withLocalStack } from "./local-stack.mjs";
const headroom = process.argv.includes("--headroom");
const total = headroom ? 10000 : 1000;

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
async function burst(count, dispatch, offset = 0) {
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

await withLocalStack(total, async ({ a, b, stop, dispatch }) => {
  await Promise.all([page(1), page(2), page(3), page(4)]);
  await burst(total, dispatch);
  await page(1);
  assert.equal(a.exitCode, null);
  assert.equal(b.exitCode, null);
  console.log("Dashboard recovery OK");
  await stop(a);
  await wait(4000);
  await page(total);
  console.log("Health-checked failover to one web server OK");
});
