// Exercise real PostgreSQL row locks with no network provider or hosted data.
// Run with node --import tsx tests/queue-contention.mjs
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { withPostgres } from "./local-pg.mjs";
import { claim, finish, hasReadyRun } from "../src/lib/db/queue.ts";
import { admitRun } from "../src/lib/db/store.ts";
import { models } from "../src/lib/eval.ts";

Object.assign(process.env, {
  DAILY_RUN_LIMIT: "1",
  GLOBAL_DAILY_CASE_LIMIT: "1000",
  MODEL_CALLS_PER_MINUTE: "3",
});
await withPostgres(100, async (_, sql) => {
  const conn = drizzle(sql);
  const createdAt = new Date().toISOString();
  const submissions = await Promise.all(
    Array.from({ length: 200 }, (_, i) => {
      const n = 1 + Math.floor(i / 2);
      return admitRun(
        "user-" + n,
        {
          id: "r-race-" + i,
          createdAt,
          datasetId: "d-" + n,
          model: models[0],
          mode: "grouped",
          prompt: "{{input}}",
          grader: "exact",
          status: "running",
          results: [],
        },
        conn,
      );
    }),
  );
  assert.equal(submissions.filter((x) => x === null).length, 50);
  const [usage] = await sql`select
    sum(used) filter (where key like 'cases:%')::int as cases,
    sum(used) filter (where key like 'run:%')::int as runs,
    max(used) filter (where key like 'run:%')::int as peak
    from usage_limits`;
  assert.deepEqual(usage, { cases: 1000, runs: 50, peak: 1 });
  assert.equal(await hasReadyRun(conn), true);
  // Keep the test inside one minute so all claims contend for one budget.
  const [clock] = await sql`select extract(second from now())::int as seconds`;
  if (clock.seconds >= 55) await sql`select pg_sleep(6)`;
  const jobs = (
    await Promise.all(Array.from({ length: 12 }, () => claim(conn, 2)))
  ).filter(Boolean);
  assert.equal(jobs.length, 3);
  assert.equal(new Set(jobs.map((j) => j.run.id)).size, 3);
  assert.equal(await hasReadyRun(conn), false);
  const [leases] =
    await sql`select count(*)::int as n from runs where lease is not null`;
  assert.equal(leases.n, 3);
  for (const job of jobs) {
    const answers = job.work.map(({ item }) => ({
      id: "out-" + item.id,
      caseId: item.id,
      runId: job.run.id,
      output: "fixture",
      passed: true,
      error: null,
      latency: 1,
      tokensIn: 1,
      tokensOut: 1,
    }));
    const saved = await Promise.all([
      finish(conn, job, answers),
      finish(conn, job, answers),
    ]);
    assert.equal(saved.filter(Boolean).length, 1);
  }
  const [results] =
    await sql`select count(*)::int as n from results where run_id like 'r-race-%'`;
  assert.equal(results.n, 60);
  console.log(
    "200 submissions respected 50 available runs. 12 claims used 3 slots and saved 60 answers exactly once.",
  );
});
