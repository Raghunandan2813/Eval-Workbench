// Use real lease expiry. Neither the app clock nor the database is advanced.
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { withPostgres } from "./local-pg.mjs";
import {
  startFixtureWorker,
  stopFixtureWorker,
  until,
} from "./local-worker.mjs";
import { decisionModel } from "../src/lib/eval.ts";
import { admitRun } from "../src/lib/db/store.ts";
import { workerHealth } from "../src/lib/db/worker-health.ts";

Object.assign(process.env, {
  GEMINI_API_KEY: "fixture-only",
  DAILY_RUN_LIMIT: "10",
  GLOBAL_DAILY_CASE_LIMIT: "10000",
});
await withPostgres(1, async (url, sql) => {
  const conn = drizzle(sql);
  assert.equal((await workerHealth(conn, "all")).healthy, false);
  let child = startFixtureWorker(url, { crash: true });
  try {
    await until(async () => (await workerHealth(conn, "all")).healthy);
    assert.equal((await workerHealth(conn, "personal")).healthy, false);
    const start = performance.now();
    assert.equal(
      await admitRun(
        "user-1",
        {
          id: "r-recover",
          datasetId: "d-1",
          createdAt: new Date().toISOString(),
          mode: "large",
          model: decisionModel,
          grader: "exact",
          status: "queued",
          results: [],
          prompt: JSON.stringify({
            prompt: "{{input}}",
            type: "choice",
            labels: ["demo", "other"],
            context: "",
          }),
        },
        conn,
      ),
      null,
    );
    await until(() => child.exitCode !== null);
    assert.equal(child.exitCode, 73);
    const [leased] = await sql`select lease,attempts, due > now() as protected,
      ceil(extract(epoch from due-now()))::int as remaining from runs where id='r-recover'`;
    assert.ok(leased.lease && leased.protected);
    assert.equal(leased.attempts, 1);
    assert.equal(
      (await sql`select id from results where run_id='r-recover'`).length,
      0,
    );
    console.log(
      "Worker exited during inference. Waiting for real lease expiry in seconds",
      leased.remaining,
    );
    child = startFixtureWorker(url);
    await until(
      async () => {
        assert.equal(child.exitCode, null);
        const [run] =
          await sql`select status,lease from runs where id='r-recover'`;
        if (run.status === "large:completed") {
          assert.equal(run.lease, null);
          return true;
        }
        assert.notEqual(run.status, "large:failed");
        return false;
      },
      (leased.remaining + 30) * 1000,
    );
    const [saved] =
      await sql`select count(*)::int as total, count(distinct case_id)::int as unique_cases,
      count(*) filter (where passed and error is null)::int as correct from results where run_id='r-recover'`;
    assert.deepEqual(
      { ...saved },
      { total: 20, unique_cases: 20, correct: 20 },
    );
    assert.ok((await workerHealth(conn, "all")).healthy);
    console.log("Automatic recovery passed", {
      ...saved,
      elapsedMs: Math.round(performance.now() - start),
    });
  } finally {
    await stopFixtureWorker(child);
  }
});
