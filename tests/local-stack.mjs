// Test-only services. All listeners bind to loopback and the database is disposable.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { withPostgres } from "./local-pg.mjs";

export const fixturePassword = (n) => "fixture-only-" + n;
const host = "127.0.0.1";
export const address = "http://" + host + ":3120";
export async function withLocalStack(
  total,
  exercise,
  { allowQueue = false } = {},
) {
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
    createInterface({ input: child.stderr }).on("line", (line) => {
      // Keep proxy health transitions visible even during a flood of 503s.
      if (line.includes("health_checker") || shown++ < 3)
        console.error(line.slice(0, 480));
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
    // Each process gets a separate loopback Auth fixture. No Supabase or
    // email service is contacted. Only reserved synthetic addresses work.
    const auth = createServer(async (req, res) => {
      const login =
        req.method === "POST" &&
        req.url === "/auth/v1/token?grant_type=password";
      let number;
      if (login) {
        let body = "";
        for await (const chunk of req) body += chunk;
        const credentials = JSON.parse(body);
        const match = /^user-([1-9]\d*)@example\.invalid$/.exec(
          credentials.email,
        );
        if (match && credentials.password === fixturePassword(Number(match[1])))
          number = match[1];
      } else if (req.method === "GET" && req.url === "/auth/v1/user") {
        number = /^Bearer fixture-([1-9]\d*)$/.exec(
          req.headers.authorization ?? "",
        )?.[1];
      }
      if (!number || Number(number) > total) {
        res
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ message: "Invalid test account" }));
        return;
      }
      dispatch[i]++;
      const id = "user-" + number;
      const user = {
        id,
        email: id + "@example.invalid",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: {},
        user_metadata: {},
      };
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(
        JSON.stringify(
          login
            ? {
                access_token: "fixture-" + number,
                refresh_token: "loopback-only",
                token_type: "bearer",
                expires_in: 3600,
                user,
              }
            : user,
        ),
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
        DAILY_UPLOAD_LIMIT: "20",
        NO_PROXY: host,
        // No inference worker is started. Only enable the web enqueue form
        // when the caller supplies an in-process fake worker for its test.
        GROQ_API_KEY: allowQueue ? "local-placeholder" : "",
        GLOBAL_DAILY_CASE_LIMIT: "10000",
        MODEL_CALLS_PER_MINUTE: "8",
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
            await fetch(base + "/healthz", {
              signal: AbortSignal.timeout(1500),
            })
          ).text()) === "ok"
        )
          return;
      } catch {}
      await wait(250);
    }
    throw Error("Readiness timeout");
  }
  await withPostgres(total, async (url, sql) => {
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
      return await exercise({ a, b, stop, dispatch, sql });
    } finally {
      for (const child of children.reverse()) await stop(child);
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
    }
  });
}
