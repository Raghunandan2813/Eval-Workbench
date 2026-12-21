import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import { workspace } from "../src/lib/db/store";

test("navigation bounds queries and loads full answers only for the selected runs", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  await pg.exec(`
    insert into datasets(id, owner_id, name) values ('d-tests','me','Tests');
    insert into cases(id,dataset_id,position,input,expected)
      values ('c-1','d-tests',1,'Second','two'), ('c-0','d-tests',0,'First','one');
    insert into runs(id,dataset_id,owner_id,model,grader,prompt,status,created_at)
      select 'r-' || n,'d-tests','me','test','exact','{{input}}','completed',
        timestamp '2026-01-01' + n * interval '1 minute'
      from generate_series(1,32) n;
    insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out)
      select 'answer-' || id, id, 'c-0', 'output for ' || id, true, 123, 2, 1 from runs;
  `);
  const calls = t.mock.method(pg, "query");
  async function open(
    view: Omit<Parameters<typeof workspace>[1], "page">,
    page = 1,
  ) {
    const before = calls.mock.callCount();
    const data = await workspace("me", { page, ...view }, conn);
    assert.equal(calls.mock.callCount() - before, 1);
    return data;
  }
  const home = await open({ section: "" });
  assert.equal(home.ds[0].runCount, 32);
  assert.equal(home.ds[0].caseCount, 2);
  assert.deepEqual(home.ds[0].cases, []);
  assert.deepEqual(home.runs[0].results, []);
  assert.equal(home.runs[0].prompt, "");
  assert.equal(home.runs[0].totals?.totalLatency, 123);
  assert.equal(home.runs[0].totals?.completed, 1);
  const first = await open({ section: "runs" });
  assert.equal(first.more, true);
  assert.equal(first.runs[0].id, "r-32");
  assert.deepEqual(first.runs[0].results, []);
  const last = await open({ section: "runs" }, 3);
  assert.equal(last.more, false);
  assert.equal(last.runs[0].id, "r-8");
  const dataset = await open({ section: "datasets", id: "d-tests" });
  assert.equal(dataset.ds[0].caseCount, 2);
  assert.deepEqual(dataset.runs, []);
  const privatePage = await workspace(
    "other",
    { section: "datasets", id: "d-tests", page: 1 },
    conn,
  );
  assert.deepEqual(privatePage.ds, []);
  assert.deepEqual(
    dataset.ds[0].cases.map((c) => c.input),
    ["First", "Second"],
  );
  const detail = await open({ section: "runs", id: "r-1" });
  assert.equal(
    detail.runs.find((r) => r.id === "r-1")?.results[0].output,
    "output for r-1",
  );
  assert.equal(detail.runs.find((r) => r.id === "r-1")?.prompt, "{{input}}");
  assert.deepEqual(detail.runs.find((r) => r.id === "r-32")?.results, []);
  const current = await open({ section: "compare" });
  assert.equal(
    current.runs.filter((r) => r.id.startsWith("r-") && r.results.length)
      .length,
    2,
  );
  const outputs = (data: typeof current) =>
    data.runs
      .filter((r) => r.id.startsWith("r-"))
      .flatMap((r) => r.results.map((x) => x.output))
      .filter(Boolean);
  assert.deepEqual(outputs(current), ["output for r-32", "output for r-31"]);
  const older = await open({ section: "compare", a: "r-1", b: "r-31" });
  assert.deepEqual(outputs(older), ["output for r-31", "output for r-1"]);
  assert.equal(older.ds[0].cases.length, 2);
  const hidden = await workspace(
    "other",
    { section: "compare", page: 1, a: "r-1", b: "r-31" },
    conn,
  );
  assert.deepEqual(outputs(hidden), []);
  assert.ok(!hidden.ds.some((d) => d.id === "d-tests"));
  const before = calls.mock.callCount();
  await workspace("me", { page: 1, section: "datasets", id: "new" }, conn);
  const shared = await workspace(
    "me",
    { page: 1, section: "datasets", id: "support" },
    conn,
  );
  assert.equal(shared.ds[0].cases.length, 20);
  assert.equal(calls.mock.callCount(), before);
});
