import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./database";
import { submissionId } from "../src/lib/submission";
import { samples } from "../src/lib/demo";
import { importNext } from "../src/lib/db/imports";
import {
  getDataset,
  storeUpload,
  workspace,
  runInputs,
  submitRun,
  replayed,
} from "../src/lib/db/store";

test("submission IDs isolate accounts, payload edits and intentional reruns", () => {
  const key = submissionId("r", "one", "same", ["input"]);
  assert.equal(key, submissionId("r", "one", "same", ["input"]));
  assert.notEqual(key, submissionId("r", "two", "same", ["input"]));
  assert.notEqual(key, submissionId("r", "one", "same", ["edit"]));
  assert.notEqual(key, submissionId("r", "one", "fresh", ["input"]));
});

test("validated uploads survive a failed import and keep identical private previews", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const info = { id: "d-large", name: "New file", createdAt: "2026-01-02" };
  const inputs = Array.from({ length: 501 }, (_, i) => ({
    input: `Line ${i} 'अ'\n🧪`,
    expected: i === 500 ? null : "ok",
  }));
  const access = { role: "member", uploads: 1 } as const;
  assert.equal(
    await storeUpload("alice", info, inputs, conn, { role: "viewer" }),
    false,
  );
  assert.equal(await storeUpload("alice", info, inputs, conn, access), true);
  assert.equal(await storeUpload("alice", info, inputs, conn, access), true);
  assert.equal(
    await storeUpload(
      "alice",
      { ...info, id: "d-again" },
      inputs,
      conn,
      access,
    ),
    false,
  );
  const view = { section: "datasets", page: 11, id: info.id };
  const before = await workspace("alice", view, conn);
  assert.equal(before.ds[0].caseCount, 501);
  assert.equal(before.ds[0].cases.length, 1);
  assert.equal(before.ds[0].cases[0].input, inputs[500].input);
  assert.equal((await workspace("bob", view, conn)).ds.length, 0);
  assert.equal(
    (await workspace("alice", { section: "runs", id: "new", page: 1 }, conn))
      .ds[0].caseCount,
    501,
  );
  assert.equal((await runInputs("alice", info.id, conn)).missing, true);
  const all = await getDataset("alice", info.id, conn);
  assert.equal(all?.cases.length, 501);
  // Force a late insert failure so the importer has to roll back 500 rows.
  await pg.exec(
    "alter table cases add constraint interrupted check(position<500)",
  );
  await assert.rejects(importNext(conn));
  assert.equal((await pg.query("select id from cases")).rows.length, 0);
  assert.deepEqual(await workspace("alice", view, conn), before);
  await pg.exec("alter table cases drop constraint interrupted");
  assert.equal(await importNext(conn), true);
  assert.equal(await importNext(conn), false);
  assert.deepEqual(await workspace("alice", view, conn), before);
  assert.deepEqual(await getDataset("alice", info.id, conn), all);
});

test("starting a run can prioritize a pending import and replay after quota exhaustion", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const info = { id: "d-fast", name: "Ready", createdAt: "2026-01-02" };
  const inputs = Array.from({ length: 501 }, () => ({
    input: "test",
    expected: "ok",
  }));
  assert.ok(await storeUpload("alice", info, inputs, conn));
  const r = {
    ...samples[0],
    id: "r-retry",
    createdAt: info.createdAt,
    datasetId: info.id,
    results: [],
  };
  const access = { role: "member", runs: 1 } as const;
  assert.match(String(await submitRun("bob", r, conn, access)), /unavailable/);
  assert.equal((await pg.query("select id from cases")).rows.length, 0);
  assert.equal(await submitRun("alice", r, conn, access), null);
  assert.equal(await importNext(conn), false);
  await pg.exec("update runs set status='completed'");
  assert.equal(await submitRun("alice", r, conn, access), replayed);
  assert.match(
    String(await submitRun("alice", { ...r, id: "r-other" }, conn, access)),
    /no runs left/,
  );
  assert.equal((await pg.query("select id from runs")).rows.length, 1);
  assert.equal(
    (
      await pg.query<{ used: number }>(
        "select used from usage_limits where key like 'cases:%'",
      )
    ).rows[0].used,
    501,
  );
});
