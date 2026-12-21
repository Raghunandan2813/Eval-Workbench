import { db, limit } from "./lib/db/store";
import { runWorker } from "./lib/db/scheduler";
import { runImporter } from "./lib/db/imports";
import { MAX_PARALLEL } from "./lib/limits";
import { keysEnabled, workspaceKey } from "./lib/db/provider-keys";
import { workerScope } from "./lib/db/worker-health";
const scope = workerScope();
if (scope === "personal" && !keysEnabled())
  throw Error("Personal worker requires a valid PROVIDER_KEY_ENCRYPTION_KEY");
if (!db || !(workspaceKey("groq") || workspaceKey("gemini") || keysEnabled()))
  throw Error(
    "Worker requires DATABASE_URL and a workspace provider key or the personal key encryption secret",
  );
const conn = db;
const width = Math.min(MAX_PARALLEL, limit("WORKER_CONCURRENCY", 2));
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => shutdown.abort());

Promise.all([
  runImporter(conn, shutdown.signal),
  runWorker(conn, {
    width,
    scope,
    signal: shutdown.signal,
    listenUrl: process.env.WORKER_LISTEN_URL,
  }),
]).finally(() => conn.$client.end());
