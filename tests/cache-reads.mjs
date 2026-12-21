// Count question SELECTs on a temporary database. Provider calls are replaced
// by deterministic answers so that this measures queue work in isolation.
import assert from "node:assert/strict";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { withPostgres } from "./local-pg.mjs";
import { claim, finish } from "../src/lib/db/queue.ts";
import { QuestionCache } from "../src/lib/db/question-cache.ts";
import { admitRun, insertDataset } from "../src/lib/db/store.ts";
import { decisionModel, models } from "../src/lib/eval.ts";

Object.assign(process.env, {
  DAILY_UPLOAD_LIMIT: "10",
  DAILY_RUN_LIMIT: "20",
  GLOBAL_DAILY_CASE_LIMIT: "20000",
  MODEL_CALLS_PER_MINUTE: "60000",
  GEMINI_API_KEY: "fixture-only",
  GROQ_API_KEY: "fixture-only",
});
await withPostgres(1, async (url, sql) => {
  let selects = 0;
  const client = postgres(url, {
    max: 1,
    prepare: false,
    debug(_, query) {
      if (query.includes('from "cases" left join "results"')) selects++;
    },
  });
  const conn = drizzle(client);
  const owner = "user-1";
  const createdAt = new Date().toISOString();
  try {
    for (const [n, mode] of [
      [20, "independent"],
      [500, "grouped"],
      [2000, "large"],
      [2001, "large"],
    ]) {
      const datasetId = "cache-" + n;
      const cases = Array.from({ length: n }, (_, position) => ({
        id: datasetId + "-" + position,
        position,
        datasetId,
        input: "Is " + position + " even?",
        expected: position % 2 ? "No" : "Yes",
      }));
      assert.ok(
        await insertDataset(
          owner,
          { id: datasetId, name: datasetId, createdAt, cases },
          conn,
        ),
      );
      const memory = new QuestionCache(16 * 1024 * 1024);
      for (const kind of ["off", "cold", "repeat"]) {
        const cache = kind === "off" ? undefined : memory;
        const id = "r-" + kind + n;
        const model = mode === "large" ? decisionModel : models[0];
        const prompt =
          mode === "large"
            ? JSON.stringify({ type: "noul", prompt: "{{input}}", context: "" })
            : "{{input}}";
        assert.equal(
          await admitRun(
            owner,
            {
              id,
              datasetId,
              createdAt,
              mode,
              model,
              grader: "exact",
              prompt,
              status: "queued",
              results: [],
            },
            conn,
          ),
          null,
        );
        const before = selects;
        const start = performance.now();
        let position = 0,
          batches = 0;
        while (position < n) {
          const job = await claim(conn, 1, { id, owner }, "all", cache);
          assert.ok(job, "worker missed a due batch");
          assert.equal(job.sizes.length, 1);
          const answers = job.work.map(({ item }) => {
            assert.deepEqual(item, cases[position++]);
            return {
              id: id + "-" + item.id,
              runId: id,
              caseId: item.id,
              output: item.expected,
              passed: true,
              error: null,
              latency: 1,
              tokensIn: 1,
              tokensOut: 1,
            };
          });
          assert.ok(await finish(conn, job, answers, cache));
          batches++;
        }
        const reads = selects - before;
        console.log({
          n,
          kind,
          batches,
          reads,
          queueMs: Math.round(performance.now() - start),
        });
        const [audit] =
          await sql`select count(*)::int as saved from results a join runs r on r.id=a.run_id where r.id=${id} and r.status like '%completed'`;
        assert.equal(audit.saved, n);
        if (!cache) assert.equal(reads, batches);
        else if (n <= 2000) assert.equal(reads, kind === "repeat" ? 0 : 1);
        else assert.equal(reads, 2);
      }
    }
  } finally {
    await client.end();
  }
});
