import { db, limit } from "./lib/db/store";
import { step } from "./lib/db/queue";
import { setTimeout as wait } from "node:timers/promises";
if (!db || !process.env.GROQ_API_KEY)
  throw Error("Worker requires DATABASE_URL and GROQ_API_KEY");
const conn = db;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopping = true;
  });
async function loop() {
  while (!stopping) {
    try {
      if (!(await step(conn))) await wait(2000 + Math.random() * 1000);
    } catch {
      console.error(
        "Worker step failed. Check database connectivity and schema.",
      );
      await wait(5000);
    }
  }
}
Promise.all(
  Array.from({ length: Math.min(32, limit("WORKER_CONCURRENCY", 2)) }, loop),
).then(() => conn.$client.end());
