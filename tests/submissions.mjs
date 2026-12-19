// Exercise database admission separately from the HTTP test. No inference is performed.
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { withPostgres } from "./local-pg.mjs";
import { startRun } from "../src/lib/db/store.ts";
import { claim } from "../src/lib/db/queue.ts";
import { models } from "../src/lib/eval.ts";

process.env.DAILY_RUN_LIMIT = "10";
process.env.GLOBAL_DAILY_CASE_LIMIT = "10000";
process.env.MODEL_CALLS_PER_MINUTE = "30";
await withPostgres(1000, async (_, sql) => {
  const conn = drizzle(sql);
  const date = new Date().toISOString();
  const start = performance.now();
  const submitted = await Promise.all(
    Array.from({ length: 1000 }, (_, index) => {
      const n = index + 1;
      return startRun(
        "user-" + n,
        {
          id: "r-test-" + n,
          datasetId: "d-" + n,
          createdAt: date,
          results: [],
          prompt: "{{input}}",
          model: models[0],
          grader: "exact",
          status: "queued",
        },
        conn,
        { role: "member" },
      );
    }),
  );
  const [row] =
    await sql`select count(*)::int as n,count(distinct owner_id)::int as owners from runs where status='queued'`;
  assert.equal(submitted.filter(Boolean).length, 500);
  assert.deepEqual({ ...row }, { n: 500, owners: 500 });
  const [usage] =
    await sql`select sum(used)::int as total from usage_limits where key like 'run:%'`;
  assert.equal(usage.total, 500, "Quota refunds must roll back rejected jobs");
  const [cases] =
    await sql`select used from usage_limits where key like 'cases:%'`;
  assert.equal(cases.used, 10000);
  console.log({
    submitted: submitted.length,
    accepted: row.n,
    limited: 1000 - row.n,
    elapsedMs: Math.round(performance.now() - start),
  });
  const jobs = await Promise.all(Array.from({ length: 10 }, () => claim(conn)));
  assert.equal(new Set(jobs.map((j) => j?.run.id)).size, 10);
  assert.ok(jobs.every((j) => j && j.item.datasetId === j.run.datasetId));
  console.log("10 worker claims picked distinct jobs");
});
