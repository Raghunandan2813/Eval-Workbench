// Real loopback PostgreSQL and the production scheduler. No external requests.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import { withPostgres } from "./local-pg.mjs";
import { decisionModel } from "../src/lib/eval.ts";
import { admitRun, insertDataset, progress } from "../src/lib/db/store.ts";
import { runWorker } from "../src/lib/db/scheduler.ts";
import { runChannel } from "../src/lib/db/queue-status.ts";

Object.assign(process.env, {
  DAILY_UPLOAD_LIMIT: "10",
  DAILY_RUN_LIMIT: "10",
  GLOBAL_DAILY_CASE_LIMIT: "20000",
  GEMINI_DECISION_CALLS_PER_MINUTE: "200",
  GEMINI_API_KEY: "fixture-only",
});
const createdAt = new Date().toISOString();
const ten = Array(10).fill(10);
const mixed = [2000, 500, 1, 10, 15, 50, 1, 10, 15, 50];

async function until(check) {
  const start = performance.now();
  while (!(await check())) {
    if (performance.now() - start > 20000) throw Error("Scheduler stalled");
    await wait(15);
  }
}

await withPostgres(10, async (url, sql) => {
  const conn = drizzle(sql);
  const notifications = [];
  const listener = await sql.listen(runChannel, (value) =>
    notifications.push(value),
  );
  const original = globalThis.fetch;
  try {
    for (const [label, width, sizes] of [
      ["serial", 1, ten],
      ["default", 2, ten],
      ["parallel", 10, ten],
      ["mixed", 10, mixed],
    ]) {
      const prefix = "r-" + label + "-";
      const runs = sizes.map((n, i) => ({
        id: prefix + i,
        datasetId: "d-" + label + "-" + i,
        owner: "user-" + (i + 1),
        model: decisionModel,
        mode: "large",
        grader: "exact",
        status: "queued",
        results: [],
        createdAt,
        prompt: JSON.stringify({
          type: "noul",
          prompt: "{{input}}",
          context: "",
        }),
      }));
      for (const [i, run] of runs.entries()) {
        const id = run.datasetId;
        assert.ok(
          await insertDataset(
            run.owner,
            {
              id,
              name: label,
              createdAt,
              cases: Array.from({ length: sizes[i] }, (_, pos) => ({
                datasetId: id,
                position: pos,
                id: id + "-" + pos,
                input: "Is " + pos + " even?",
                expected: pos % 2 ? "No" : "Yes",
              })),
            },
            conn,
          ),
        );
      }
      let active = 0,
        peak = 0,
        calls = 0;
      globalThis.fetch = async (target, init) => {
        assert.equal(
          String(target),
          "https://generativelanguage.googleapis.com/v1beta/decisions",
        );
        const data = JSON.parse(init.body);
        calls++;
        peak = Math.max(++active, peak);
        await wait(485);
        active--;
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(data.questions).map(([key, q]) => [
              key,
              {
                type: "noul",
                noul: Number(q.instructions.split(" ")[1]) % 2 ? 0.01 : 0.99,
              },
            ]),
          ),
        });
      };
      const controller = new AbortController();
      // In the mixed case submit to a running listener. Other cases start
      // with the exact same backlog so pickup times are comparable.
      const startWorker = () =>
        runWorker(conn, {
          width,
          signal: controller.signal,
          listenUrl: label === "mixed" ? url : undefined,
        });
      let worker;
      try {
        if (label === "mixed") {
          worker = startWorker();
          await until(async () => {
            const [row] =
              await sql`select count(*)::int as n from pg_stat_activity
              where state='idle' and lower(query) like 'listen %workbench_runs%'`;
            return row.n >= 2;
          });
        }
        const before = notifications.length;
        const submitted = performance.now();
        await Promise.all(
          runs.map(async (run) => {
            assert.equal(await admitRun(run.owner, run, conn), null);
          }),
        );
        const start = worker ? submitted : performance.now();
        worker ??= startWorker();
        let first;
        await until(async () => {
          const [row] = await sql`select count(*)::int as done from runs
            where starts_with(id,${prefix}) and status='large:completed'`;
          if (row.done) first ??= Math.round(performance.now() - start);
          return row.done === runs.length;
        });
        const last = Math.round(performance.now() - start);
        const [saved] =
          await sql`select count(*)::int as n, bool_and(passed) as correct
          from results where starts_with(run_id,${prefix})`;
        assert.equal(
          saved.n,
          sizes.reduce((a, b) => a + b, 0),
        );
        assert.equal(saved.correct, true);
        assert.equal(
          calls,
          sizes.reduce((a, n) => a + Math.ceil(n / 1000), 0),
        );
        assert.ok(peak <= width && (width === 1 || peak > 1));
        assert.equal(await progress(runs[1].owner, runs[0].id, conn), null);
        assert.equal(notifications.length - before, runs.length);
        assert.ok(notifications.every((value) => value === ""));
        console.log({
          label,
          width,
          peak,
          calls,
          answers: saved.n,
          firstMs: first,
          lastMs: last,
        });
      } finally {
        controller.abort();
        await worker;
      }
    }
  } finally {
    globalThis.fetch = original;
    await listener.unlisten();
  }
});
