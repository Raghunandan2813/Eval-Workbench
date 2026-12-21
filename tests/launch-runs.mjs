// 500 existing owners, one 20-question grouped request each. All inference is simulated.
import { withPostgres } from "./local-pg.mjs";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
Object.assign(process.env, {
  DATABASE_URL: "",
  GEMINI_API_KEY: "loopback-only",
  GROQ_API_KEY: "",
  DAILY_RUN_LIMIT: "1",
  GLOBAL_DAILY_CASE_LIMIT: "10000",
  GEMINI_DECISION_CALLS_PER_MINUTE: "2000",
});
const width = process.argv.includes("--wide") ? 32 : 10;
const { decisionModel } = await import("../src/lib/eval.ts");
const { admitRun, progress } = await import("../src/lib/db/store.ts");
const { runWorker } = await import("../src/lib/db/scheduler.ts");
let active = 0,
  peak = 0,
  calls = 0,
  bad = 0;
globalThis.fetch = async (target, init) => {
  if (
    String(target) !==
    "https://generativelanguage.googleapis.com/v1beta/decisions"
  )
    throw Error("No real API calls allowed");
  const { questions } = JSON.parse(init.body);
  calls++;
  if (Object.keys(questions).length !== 20) bad++;
  peak = Math.max(peak, ++active);
  await wait(485);
  --active;
  return Response.json({
    answers: Object.fromEntries(
      Object.keys(questions).map((k) => [k, { type: "choice", choice: "c0" }]),
    ),
  });
};
await withPostgres(500, async (url, sql) => {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const db = postgres(url, { max: 3, prepare: false });
  const web = postgres(url, { max: 3, prepare: false });
  const ctrl = new AbortController(),
    conn = drizzle(web);
  const worker = runWorker(drizzle(db), {
    signal: ctrl.signal,
    width,
    listenUrl: url,
  });
  try {
    const elapsedBefore = performance.now();
    const ms = () => Math.round(performance.now() - elapsedBefore);
    const starts = [],
      saved = new Map();
    const createdAt = new Date().toISOString();
    const submits = Promise.all(
      Array.from({ length: 500 }, async (_, i) => {
        const n = i + 1,
          owner = "user-" + n;
        const problem = await admitRun(
          owner,
          {
            id: "r-accept-" + n,
            datasetId: "d-" + n,
            createdAt,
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
        );
        assert.equal(problem, null);
        starts.push(ms());
      }),
    );
    const timer = setInterval(
      () =>
        console.log({
          elapsed: ms(),
          admitted: starts.length,
          saved: saved.size,
          calls,
          peak,
        }),
      15000,
    );
    try {
      const monitor = async () => {
        while (saved.size < 500 && ms() < 180000) {
          const ids =
            await sql`select id from runs where starts_with(id,'r-accept-') and status='large:completed'`;
          const t = ms();
          for (const { id } of ids) if (!saved.has(id)) saved.set(id, t);
          await wait(100);
        }
      };
      await Promise.all([submits, monitor()]);
    } finally {
      clearInterval(timer);
    }
    const times = (a) => {
      const seq = a.slice().sort((x, y) => x - y);
      return {
        min: seq[0],
        p50: seq[249],
        p95: seq[474],
        p99: seq[494],
        max: seq.at(-1),
      };
    };
    const [results] =
      await sql`select count(*)::int as total,count(distinct (a.run_id,a.case_id))::int as uniq, count(distinct r.owner_id)::int as owners, count(*) filter (where not a.passed or a.error is not null or c.dataset_id<>r.dataset_id or r.owner_id<>d.owner_id or r.lease is not null)::int as errors from results a join runs r on r.id=a.run_id join cases c on c.id=a.case_id join datasets d on d.id=c.dataset_id where starts_with(r.id,'r-accept-')`;
    const [limits] =
      await sql`select sum(used) filter(where starts_with(key,'run:'))::int as runs, sum(used) filter(where starts_with(key,'cases:'))::int as cases,sum(used) filter(where starts_with(key,'rpm:'))::int as rpm from usage_limits`;
    console.log(
      JSON.stringify({
        admitted: starts.length,
        completed: saved.size,
        admissionMs: times(starts),
        completionMs: times([...saved.values()]),
        calls,
        peak,
        bad,
        results,
        limits,
      }),
    );
    assert.equal(saved.size, 500);
    assert.equal(bad, 0);
    assert.ok(peak <= width);
    assert.equal(calls, 500);
    assert.deepEqual(
      { ...results },
      { total: 10000, uniq: 10000, owners: 500, errors: 0 },
    );
    assert.deepEqual({ ...limits }, { runs: 500, cases: 10000, rpm: 500 });
    assert.equal(await progress("user-2", "r-accept-1", conn), null);
  } finally {
    ctrl.abort();
    await worker;
    await Promise.all([db.end(), web.end()]);
  }
});
