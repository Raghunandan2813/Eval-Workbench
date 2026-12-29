// Test-only services. All listeners bind to loopback and the database is disposable.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { createAuthFixture, fixturePassword } from "./auth-fixture.mjs";
import { withPostgres } from "./local-pg.mjs";

export { fixturePassword };
const host = "127.0.0.1";
export const address = "http://" + host + ":3120";
export async function withLocalStack(
  total,
  exercise,
  {
    allowQueue = false,
    monitorToken = "",
    keySecret = "",
    // Web processes behind the proxy, on ports 3121, 3122 and up.
    instances = 2,
    // Give the app a secret key so it forwards each visitor's address.
    forwarding = false,
    // Make the Auth stand-in apply Supabase's per-IP rate limits.
    providerLimits = false,
  } = {},
) {
  const servers = [],
    children = [],
    dispatch = Array(instances).fill(0);
  // One shared account store, like the single hosted Auth service.
  const auth = createAuthFixture(total, { providerLimits });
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
    // Each process gets a separate loopback Auth listener that counts its
    // calls. No Supabase or email service is contacted.
    const listener = createServer((req, res) =>
      auth
        .handle(req, res, () => dispatch[i]++)
        .catch(() => res.writeHead(500).end()),
    );
    servers.push(listener);
    listener.listen(0, host);
    await once(listener, "listening");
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
        SUPABASE_URL: "http://" + host + ":" + listener.address().port,
        SUPABASE_PUBLISHABLE_KEY: "local-fixture",
        SUPABASE_SECRET_KEY: forwarding ? "sb_secret_local_fixture" : "",
        SITE_URL: "",
        GOOGLE_CLIENT_ID: "",
        GOOGLE_CLIENT_SECRET: "",
        DATABASE_URL: url,
        WORKER_SCOPE: "all",
        WORKER_MONITOR_TOKEN: monitorToken,
        LOCAL_DEMO: "",
        DAILY_UPLOAD_LIMIT: "20",
        NO_PROXY: host,
        // No inference worker is started. Only enable the web enqueue form
        // when the caller supplies a simulated provider for its test.
        GROQ_API_KEY: allowQueue ? "local-placeholder" : "",
        GEMINI_API_KEY: allowQueue ? "local-placeholder" : "",
        GEMINI_CALLS_PER_MINUTE: "8",
        PROVIDER_KEY_ENCRYPTION_KEY: keySecret,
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
      const apps = await Promise.all(
        Array.from({ length: instances }, (_, i) => instance(i, url)),
      );
      const upstreams = apps.map((_, i) => host + ":" + (3121 + i));
      const proxy = processFor(
        process.env.CADDY_BIN || resolve(".local/tools/caddy/caddy.exe"),
        ["run", "--config", "deploy/Caddyfile"],
        {
          EW_SITE: address,
          EW_PROTOCOLS: "h1 h2c",
          EW_BIND: host,
          EW_WEB_A: upstreams[0],
          EW_WEB_B: upstreams[1],
          EW_WEB_MORE: upstreams.slice(2).join(" "),
          NO_PROXY: host,
        },
      );
      await ready(proxy, address);
      const [a, b] = apps;
      return await exercise({ a, b, apps, stop, dispatch, sql, auth, url });
    } finally {
      for (const child of children.reverse()) await stop(child);
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
    }
  });
}
