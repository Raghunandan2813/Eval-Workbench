import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

export function startFixtureWorker(url, { crash = false, width = 2 } = {}) {
  const address = new URL(url);
  assert.equal(address.host, "127.0.0.1:55437");
  assert.equal(address.username, "fixture");
  assert.equal(address.search, "");
  return spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./tests/mock-inference.mjs",
      "src/worker.ts",
    ],
    {
      windowsHide: true,
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_URL: url,
        WORKER_SCOPE: "all",
        WORKER_CACHE_MB: "16",
        WORKER_LISTEN_URL: "",
        WORKER_CONCURRENCY: String(width),
        PROVIDER_KEY_ENCRYPTION_KEY: "",
        GROQ_API_KEY: "",
        GEMINI_API_KEY: "fixture-only",
        GEMINI_DECISION_CALLS_PER_MINUTE: "2000",
        FIXTURE_CRASH: crash ? "1" : "0",
      },
    },
  );
}

export async function stopFixtureWorker(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

export async function until(check, timeoutMs = 30000) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await check()) return;
    await wait(150);
  } while (performance.now() < deadline);
  throw Error("Local worker deadline exceeded");
}
