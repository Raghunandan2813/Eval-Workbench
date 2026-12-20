import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./database";
import { samples, demo } from "../src/lib/demo";
import {
  admitRun,
  dailyQuota,
  progress,
  insertDataset,
  startRun,
} from "../src/lib/db/store";
import {
  claim,
  finish,
  hasReadyRun,
  step,
  type Job,
} from "../src/lib/db/queue";
import { balance, caseProblem, timeEstimate } from "../src/lib/quota";
import { providerFailure, retryPlan } from "../src/lib/runner";

const user = { role: "member" as const, runs: 1, uploads: 2 };
const dataset = (n: number) => ({
  ...demo,
  id: "d-speed",
  cases: Array.from({ length: n }, (_, i) => ({
    ...demo.cases[0],
    datasetId: "d-speed",
    id: "speed-" + i,
    position: i,
  })),
});
const run = { ...samples[0], id: "r-speed", datasetId: "d-speed", results: [] };
const answer = (job: Job, i: number) => ({
  ...samples[0].results[0],
  id: "out-" + job.work[i].item.id,
  runId: job.run.id,
  caseId: job.work[i].item.id,
});

test("an exhausted shared budget never suggests a smaller upload", () => {
  for (const used of [20_000, 21_000]) {
    const message = caseProblem(balance(20_000, used), 349);
    assert.match(message, /349 cases.*20,000.*midnight UTC/);
    assert.doesNotMatch(message, /smaller/);
  }
  assert.match(caseProblem(balance(20_000, 19_652), 349), /348 left.*smaller/);
  assert.equal(caseProblem(balance(20_000, 19_651), 349), "");
  assert.equal(caseProblem(balance(20_000, 13_740), 349), "");
  const oversized = caseProblem(balance(300, 300), 349);
  assert.match(oversized, /daily limit is 300.*midnight UTC/);
  assert.doesNotMatch(oversized, /smaller/);
});

test("daily balances distinguish member and shared limits, including rollback and UTC reset", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  Object.assign(process.env, {
    DAILY_RUN_LIMIT: "10",
    GLOBAL_DAILY_CASE_LIMIT: "400",
    DAILY_UPLOAD_LIMIT: "20",
  });
  const d = { ...dataset(349), createdAt: run.createdAt };
  const day = run.createdAt.slice(0, 10);
  const quota = (owner: string) => dailyQuota(owner, user, conn, day);
  assert.ok(await insertDataset("alice", d, conn, user));
  assert.equal((await quota("alice")).uploads?.remaining, 1);
  assert.equal(await admitRun("alice", run, conn, user), null);
  const q = await quota("alice");
  assert.deepEqual(q.runs, { limit: 1, remaining: 0 });
  assert.deepEqual(q.cases, { limit: 400, remaining: 51 });
  assert.equal((await quota("bob")).runs.remaining, 1);
  assert.match(
    (await admitRun("alice", { ...run, id: "r-again" }, conn, user))!,
    /no runs left/,
  );
  assert.match(
    (await admitRun("alice", { ...run, id: "r-again" }, conn))!,
    /349 cases.*51 left/,
  );
  assert.equal(
    (await dailyQuota("alice", { role: "member" }, conn, day)).runs.remaining,
    9,
  );
  assert.equal(
    (await dailyQuota("alice", user, conn, "2026-01-05")).cases?.remaining,
    400,
  );
  assert.match(caseProblem(q.cases, 401), /daily limit is 400/);
  assert.equal(caseProblem(q.cases, 51), "");
  assert.equal(timeEstimate(349, 8), "44 min");
  assert.equal(timeEstimate(349, 100), "4 min");
  assert.equal(timeEstimate(20, 60, 30000, 10), "1 min");
});

test("one 349-case run executes in parallel, preserves every answer and counts each attempt", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  // Synthetic high-throughput provider only. The real web and worker settings are unchanged.
  Object.assign(process.env, {
    MODEL_CALLS_PER_MINUTE: "60000",
    GLOBAL_DAILY_CASE_LIMIT: "10000",
  });
  assert.ok(await insertDataset("alice", dataset(349), conn));
  assert.ok(await startRun("alice", run, conn));
  let active = 0,
    peak = 0;
  const calls = new Set<string>();
  let groups = 0;
  while (calls.size < 349) {
    assert.ok(++groups < 200, "queue stalled");
    const saved = await step(
      conn,
      async (r, item) => {
        assert.ok(!calls.has(item.id));
        calls.add(item.id);
        peak = Math.max(++active, peak);
        await wait(item.position % 2 ? 1 : 4);
        active--;
        return {
          ...samples[0].results[0],
          id: "res-" + item.id,
          caseId: item.id,
          runId: r.id,
        };
      },
      8,
    );
    if (!saved) await wait(5);
  }
  assert.equal(peak, 8);
  assert.deepEqual(await progress("alice", run.id, conn), {
    status: "completed",
    count: 349,
  });
  const counters = await pg.query<{ total: number }>(
    "select sum(used)::int as total from usage_limits where key like 'rpm:%'",
  );
  assert.equal(counters.rows[0].total, 349);
  assert.equal(
    (
      await pg.query(
        "select key from usage_limits where key like 'batch:%' or key like 'retry:%'",
      )
    ).rows.length,
    0,
  );
});

test("a throttled sibling is retried alone, including at a 50-case checkpoint", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "120";
  assert.ok(await insertDataset("alice", dataset(54), conn));
  assert.ok(await startRun("alice", run, conn));
  await pg.exec(`insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out)
    select 'out-'||id,'r-speed',id,'ok',true,10,1,1 from cases where position<48`);
  const expire = () =>
    pg.exec(
      "update runs set due=now()-interval '1 second';update usage_limits set used=0 where key like 'groq:resume:%'",
    );
  const job = await claim(conn, 4);
  assert.ok(job);
  assert.deepEqual(
    job.work.map((c) => c.item.position),
    [48, 49, 50, 51],
  );
  assert.equal(await claim(conn, 4), null);
  const answers = job.work.map((_, i) => answer(job, i));
  const failed = {
    ...answers[1],
    passed: false,
    error: "throttled",
    retryAfterSeconds: 20,
  };
  assert.ok(await finish(conn, job, [answers[0], failed, ...answers.slice(2)]));
  assert.equal(await finish(conn, job, answers), false);
  assert.deepEqual(await progress("alice", run.id, conn), {
    status: "retrying",
    count: 51,
  });
  assert.equal(await claim(conn, 4), null);
  await expire();
  const retry = await claim(conn, 4);
  assert.ok(retry);
  assert.deepEqual(
    retry.work.map((c) => c.item.position),
    [49],
  );
  assert.equal(retry.work[0].retries, 1);
  assert.ok(await finish(conn, retry, answers[1]));
  await expire();
  const last = await claim(conn, 4);
  assert.ok(last);
  assert.deepEqual(
    last.work.map((c) => c.item.position),
    [52, 53],
  );
  assert.ok(
    await finish(
      conn,
      last,
      last.work.map((_, i) => answer(last, i)),
    ),
  );
  assert.deepEqual(await progress("alice", run.id, conn), {
    status: "completed",
    count: 54,
  });
  assert.equal(
    (
      await pg.query(
        "select key from usage_limits where key like 'retry:%' or key like 'batch:%'",
      )
    ).rows.length,
    0,
  );
});

test("worker limits concurrent attempts to available minute slots, even on a stale lease", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "3";
  assert.equal(await hasReadyRun(conn), false);
  assert.ok(await insertDataset("alice", dataset(12), conn));
  assert.ok(await startRun("alice", run, conn));
  assert.equal(await hasReadyRun(conn), true);
  const first = await claim(conn, 2);
  assert.ok(first);
  assert.equal(first.work.length, 2);
  assert.equal(await hasReadyRun(conn), false);
  await pg.exec("update runs set due=now()-interval '1 second'");
  const second = await claim(conn, 8);
  assert.ok(second);
  assert.equal(second.work.length, 1);
  assert.equal(
    await finish(conn, first, [answer(first, 0), answer(first, 1)]),
    false,
  );
  assert.ok(await finish(conn, second, answer(second, 0)));
  await pg.exec("update runs set due=now()-interval '1 second'");
  assert.equal(await hasReadyRun(conn), false);
  assert.equal(await claim(conn, 8), null);
});

test("a failed batch insert rolls back completion and the lease can publish only once", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "3";
  assert.ok(await insertDataset("alice", dataset(2), conn));
  assert.ok(await startRun("alice", run, conn));
  const job = await claim(conn, 2);
  assert.ok(job);
  const a = answer(job, 0);
  const b = answer(job, 1);
  await assert.rejects(finish(conn, job, [a, { ...b, id: a.id }]));
  assert.deepEqual(await progress("alice", run.id, conn), {
    status: "running",
    count: 0,
  });
  const calls = t.mock.method(pg, "query");
  assert.equal(await finish(conn, job, [a, b]), true);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(await finish(conn, job, [a, b]), false);
  assert.deepEqual(await progress("alice", run.id, conn), {
    status: "completed",
    count: 2,
  });
});

test("transient network timeouts have a bounded retry budget and wrong answers never retry", () => {
  const failure = providerFailure(new DOMException("timeout", "TimeoutError"));
  const row = { ...samples[0].results[0], ...failure };
  assert.equal(retryPlan(row, 0).delay, 5);
  assert.equal(retryPlan(row, 1).delay, 10);
  assert.equal(retryPlan(row, 2).delay, 0);
  assert.equal(
    retryPlan({ ...samples[0].results[0], passed: false }, 0).delay,
    0,
  );
});
