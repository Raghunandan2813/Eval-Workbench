import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import {
  getDataset,
  insertDataset,
  startRun,
  workspace,
} from "../src/lib/db/store";
import { claim, finish, step } from "../src/lib/db/queue";
import { demo, samples } from "../src/lib/demo";
import { runs } from "../src/lib/db/schema";
import { sql } from "drizzle-orm";
test("ownership, quotas, job recovery, pagination and durable results", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  Object.assign(process.env, {
    DAILY_RUN_LIMIT: "1",
    DAILY_UPLOAD_LIMIT: "14",
    MODEL_CALLS_PER_MINUTE: "30",
    GLOBAL_DAILY_CASE_LIMIT: "3",
  });
  const d = {
    ...demo,
    id: "d-private",
    cases: demo.cases
      .slice(0, 2)
      .map((c) => ({ ...c, id: "private" + c.id, datasetId: "d-private" })),
  };
  const run = { ...samples[0], id: "r-private", datasetId: d.id, results: [] };
  assert.ok(await insertDataset("a", d, conn));
  assert.equal(await getDataset("b", d.id, conn), undefined);
  assert.equal(await startRun("b", run, conn), false);
  assert.ok(await startRun("a", run, conn));
  assert.equal(await startRun("a", { ...run, id: "r-extra" }, conn), false);
  assert.equal(
    await startRun("b", { ...run, id: "r-demo", datasetId: "support" }, conn),
    false,
  );
  const hidden = await workspace(
    "b",
    { page: 1, section: "runs", id: run.id },
    conn,
  );
  assert.ok(!hidden.runs.some((r) => r.id === run.id));
  const old = await claim(conn);
  assert.ok(old);
  assert.equal(await claim(conn), null);
  await conn.update(runs).set({ due: sql`now()-interval '1 second'` });
  const recovered = await claim(conn);
  assert.ok(recovered);
  const row = { ...samples[0].results[0], runId: run.id, caseId: old.item.id };
  assert.equal(await finish(conn, old, row), false);
  assert.ok(await finish(conn, recovered, row));
  assert.equal(await claim(conn), null, "wait between consecutive model calls");
  await conn.update(runs).set({ due: sql`now()-interval '1 second'` });
  assert.ok(
    await step(conn, async (_, c) => ({ ...row, id: "new", caseId: c.id })),
  );
  const view = await workspace(
    "a",
    { page: 1, section: "runs", id: run.id },
    conn,
  );
  assert.equal(view.runs[0].status, "completed");
  assert.equal(view.runs[0].results.length, 2);
  assert.equal(view.ds[0].cases.length, 2);
  for (let i = 0; i < 13; i++)
    assert.ok(
      await insertDataset(
        "a",
        {
          ...d,
          id: "d-" + i,
          cases: [{ ...d.cases[0], id: "c-" + i, datasetId: "d-" + i }],
        },
        conn,
      ),
    );
  assert.equal(await insertDataset("a", d, conn), false);
  assert.ok(
    (await workspace("a", { page: 1, section: "datasets" }, conn)).more,
  );
  assert.equal(
    (await workspace("a", { page: 2, section: "datasets" }, conn)).ds.length,
    3,
  );
});
