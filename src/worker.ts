import { db, limit } from "./lib/db/store";
import { runWorker, workerWake } from "./lib/db/scheduler";
import { runImporter } from "./lib/db/imports";
import { runAiTests } from "./lib/db/ai-worker";
import { runReviews } from "./lib/db/review-worker";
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
// Plain status lines for the host's log. Never URLs, keys or run content.
const log = (line: string) => console.log(line);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (!shutdown.signal.aborted) log("Stopping: finishing work in progress.");
    shutdown.abort();
  });

// Reviews start at once, like runs, when the database can signal them.
const reviews = workerWake();
log(`Worker started: scope ${scope}, up to ${width} model calls at once.`);
Promise.all([
  runImporter(conn, shutdown.signal),
  runWorker(conn, {
    width,
    scope,
    signal: shutdown.signal,
    listenUrl: process.env.WORKER_LISTEN_URL,
    onWake: reviews.wake,
    log,
  }),
  // Test against AI needs personal keys and a host that stays up. One try
  // can take 20 minutes, and Vercel's monthly quota can stop its worker
  // partway through a call that is being paid for.
  keysEnabled() && !process.env.VERCEL
    ? runAiTests(conn, { signal: shutdown.signal, log })
    : null,
  // The free checks of Review task need no key, but memory for their files.
  process.env.VERCEL
    ? null
    : runReviews(conn, { signal: shutdown.signal, log, ...reviews }),
]).finally(() => {
  log("Worker stopped.");
  return conn.$client.end();
});
