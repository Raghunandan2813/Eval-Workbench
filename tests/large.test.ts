import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import {
  getDataset,
  insertDataset,
  runInputs,
  startRun,
  workspace,
} from "../src/lib/db/store";
import { samples } from "../src/lib/demo";
import { stats } from "../src/lib/eval";
import { parseUpload } from "../src/lib/upload";

test("concurrent uploads use one statement each and share a single daily allowance", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const calls = t.mock.method(pg, "query");
  const uploads = ["d-first", "d-second"].map((id) => ({
    id,
    name: "Quotes and Unicode",
    createdAt: "2026-01-01",
    cases: [
      {
        id: "c-" + id,
        datasetId: id,
        position: 0,
        input: '"Quoted", ₹100\nnext line 😃',
        expected: "O'Brien",
      },
      {
        id: "c-empty-" + id,
        datasetId: id,
        position: 1,
        input: "Another question",
        expected: null,
      },
    ],
  }));
  const accepted = await Promise.all(
    uploads.map((d) =>
      insertDataset("a", d, conn, { role: "member", uploads: 1 }),
    ),
  );
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(accepted.filter(Boolean).length, 1);
  for (const [i, d] of uploads.entries()) {
    const saved = await getDataset("a", d.id, conn);
    assert.deepEqual(saved?.cases, accepted[i] ? d.cases : undefined);
  }
});

test("large uploads are atomic, validate all rows and paginate without changing full scores", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.DAILY_UPLOAD_LIMIT = "1";
  process.env.GLOBAL_DAILY_CASE_LIMIT = "10000";
  const id = "d-bulk";
  const csv =
    "input,expected\r\n" +
    Array.from(
      { length: 10000 },
      (_, i) => "Question " + i + "," + (i === 9999 ? "" : "OK"),
    ).join("\r\n");
  const rows = parseUpload("questions.csv", csv);
  const d = {
    id,
    name: "Bulk",
    createdAt: "2026-01-01",
    cases: rows.map((c, position) => ({
      ...c,
      id: "c-" + position,
      datasetId: id,
      position,
    })),
  };
  // A late duplicate primary key must roll back every case, the dataset
  // and the single upload reservation.
  await assert.rejects(
    insertDataset(
      "a",
      { ...d, cases: [...d.cases.slice(0, 500), d.cases[0]] },
      conn,
    ),
  );
  assert.equal(await getDataset("a", id, conn), undefined);
  assert.equal(
    await insertDataset("a", { ...d, cases: [...d.cases, d.cases[0]] }, conn),
    false,
  );
  assert.ok(await insertDataset("a", d, conn));
  assert.equal((await getDataset("a", id, conn))?.cases.length, 10000);
  const inputs = await runInputs("a", id, conn);
  assert.equal(inputs.total, 10000);
  assert.equal(
    inputs.missing,
    true,
    "detect a missing expected answer on the last page",
  );
  assert.equal((await runInputs("b", id, conn)).total, 0);
  const r = {
    ...samples[0],
    id: "r-full",
    datasetId: id,
    grader: "json_valid",
    results: [],
  };
  assert.ok(await startRun("a", r, conn));
  assert.equal(await startRun("a", { ...r, id: "r-again" }, conn), false);
  await pg.exec(`
    insert into results(id,run_id,case_id,output,passed,error,latency_ms,tokens_in,tokens_out)
      select 'x-'||id,'r-full',id,'result '||position,position>1,
        case when position=0 then 'unavailable' end,
        case when position=0 then 10000 else 200 end,2,3
      from cases where dataset_id='d-bulk';
    update runs set status='completed' where id='r-full';
  `);
  const detail = await workspace(
    "a",
    { section: "runs", id: r.id, page: 200 },
    conn,
  );
  const result = detail.runs.find((x) => x.id === r.id)!;
  assert.equal(result.results.length, 50);
  assert.ok(result.results.some((x) => x.output === "result 9999"));
  assert.equal(detail.ds[0].caseCount, 10000);
  assert.equal(detail.ds[0].cases[0].position, 9950);
  const s = stats(result);
  assert.equal(s.completed, 10000);
  assert.equal(s.errors, 1);
  assert.equal(s.passed, 9998);
  assert.equal(s.latency, 200);
  assert.equal(s.tokens, 50000);
  const home = await workspace("a", { section: "", page: 1 }, conn);
  assert.deepEqual(stats(home.runs[0]), s);
  assert.ok(home.runs[0].results.length <= 50);
  const other = await workspace(
    "b",
    { section: "runs", id: r.id, page: 200 },
    conn,
  );
  assert.ok(!other.runs.some((x) => x.id === r.id));
});
