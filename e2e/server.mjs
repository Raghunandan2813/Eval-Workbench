// Starts WorkBench for the browser tests: a production build in local mode
// with a throwaway data folder. It never applies .env files, so a test can't
// reach a real database, accounts or API keys.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = process.env.E2E_PORT || "3100";
const data = join(tmpdir(), "workbench-e2e-" + port);
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });

// The flag stops Next.js from applying .env files. Blank values are a
// second guard: a value that is already set wins over any .env file.
const blank = [
  "DATABASE_URL",
  "DIRECT_URL",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "GROQ_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "PROVIDER_KEY_ENCRYPTION_KEY",
  "WORKER_MONITOR_TOKEN",
  "SITE_URL",
  "VERCEL",
];
const env = {
  ...process.env,
  ...Object.fromEntries(blank.map((name) => [name, ""])),
  __NEXT_PROCESSED_ENV: "true",
  NEXT_TELEMETRY_DISABLED: "1",
  LOCAL_DEMO: "1",
  WORKBENCH_LOCAL_DIR: data,
};

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
// E2E_SKIP_BUILD=1 reuses the last test build while writing tests.
if (process.env.E2E_SKIP_BUILD !== "1") {
  const build = spawnSync(process.execPath, [next, "build", "--webpack"], {
    env,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}
const server = spawn(
  process.execPath,
  [next, "start", "-H", "127.0.0.1", "-p", port],
  { env, stdio: "inherit" },
);
const stop = () => server.kill();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", stop);
server.on("exit", (code) => process.exit(code ?? 1));
