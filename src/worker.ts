import { db, limit } from "./lib/db/store";
import { hasReadyRun, step } from "./lib/db/queue";
import { MAX_PARALLEL } from "./lib/limits";
import { setTimeout as wait } from "node:timers/promises";
import { keysEnabled, workspaceKey } from "./lib/db/provider-keys";
if (!db || !(workspaceKey("groq") || workspaceKey("gemini") || keysEnabled()))
  throw Error(
    "Worker requires DATABASE_URL and a workspace provider key or the personal key encryption secret",
  );
const conn = db;
const width = Math.min(MAX_PARALLEL, limit("WORKER_CONCURRENCY", 2));
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopping = true;
  });
async function loop() {
  let activeUntil = 0;
  let idle = true;
  while (!stopping) {
    try {
      // Probe once per worker, never per visitor. Drain ready jobs without
      // an extra probe or sleep between claims.
      if (
        (!idle || (await hasReadyRun(conn))) &&
        !stopping &&
        (await step(conn, undefined, width))
      ) {
        idle = false;
        activeUntil = Date.now() + 20000;
        continue;
      }
      idle = true;
      await wait(
        Date.now() < activeUntil
          ? 250 + Math.random() * 200
          : 650 + Math.random() * 250,
      );
    } catch {
      // The lease can be reclaimed after a transient database failure.
      // Never print queries, credentials, or repeated outage messages.
      idle = true;
      await wait(5000);
    }
  }
}
// One scheduler per process. The width bounds all concurrent calls, even
// when several questions from the same run are ready together.
loop().finally(() => conn.$client.end());
