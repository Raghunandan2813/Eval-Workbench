import { test } from "node:test";
import assert from "node:assert/strict";
import { workspaceAccess } from "../src/lib/access";
import { fixture } from "./database";
import {
  insertDataset,
  startRun,
  progress,
  workspace,
} from "../src/lib/db/store";
import { demo, samples } from "../src/lib/demo";
test("verified role settings and owner restrictions", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const limited = workspaceAccess({ workbench: { uploads: 1, runs: 1 } });
  const viewer = workspaceAccess({ workbench: { role: "viewer" } });
  assert.equal(
    workspaceAccess({ workbench: { role: "super" } }).role,
    "disabled",
  );
  assert.equal(workspaceAccess({ workbench: { runs: -1 } }).role, "disabled");
  assert.equal(workspaceAccess({}).role, "member");
  const d = {
    ...demo,
    id: "d-1",
    cases: [{ ...demo.cases[0], id: "private-1", datasetId: "d-1" }],
  };
  const r = { ...samples[0], id: "r-1", datasetId: d.id, results: [] };
  assert.equal(await insertDataset("a", d, conn, viewer), false);
  assert.equal(await insertDataset("a", d, conn, limited), true);
  assert.equal(await insertDataset("a", d, conn, limited), false);
  assert.equal(await startRun("a", r, conn, viewer), false);
  assert.equal(await startRun("a", r, conn, { role: "disabled" }), false);
  assert.equal(
    await startRun("a", r, conn, { role: "member", runs: 0 }),
    false,
  );
  assert.equal(await startRun("a", r, conn, limited), true);
  assert.equal(await startRun("a", { ...r, id: "r-2" }, conn, limited), false);
  assert.deepEqual(await progress("a", r.id, conn), {
    status: "queued",
    count: 0,
  });
  assert.equal(await progress("b", r.id, conn), null);
  for (const query of [
    { section: "compare", a: r.id, b: "sample-2" },
    { section: "datasets", id: d.id },
    { section: "runs", id: "new", dataset: d.id },
  ]) {
    const view = await workspace("b", { page: 1, ...query }, conn);
    assert.ok(!view.ds.some((x) => x.id === d.id));
    assert.ok(!view.runs.some((x) => x.id === r.id));
  }
});
