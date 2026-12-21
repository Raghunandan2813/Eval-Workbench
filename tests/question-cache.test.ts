import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createQuestionCache,
  QuestionCache,
} from "../src/lib/db/question-cache";
import { keyOptions, workspaceKey } from "../src/lib/db/provider-keys";
import { fixture } from "./database";
import { admitRun, insertDataset } from "../src/lib/db/store";
import { claim, finish } from "../src/lib/db/queue";
import { samples, demo } from "../src/lib/demo";

test("cache respects account, dataset, position, version, budget, lookahead and expiry", () => {
  let now = 0;
  const cache = new QuestionCache(2400, () => now);
  const source = {
    id: "run",
    owner: "A",
    datasetId: "d",
    status: "large:queued",
  };
  const items = [0, 1, 2].map((position) => ({
    id: "c" + position,
    datasetId: "d",
    input: "x",
    expected: "y",
    position,
  }));
  cache.remember(source, items, false);
  assert.equal(cache.read(source, "1", 2)?.length, 3);
  assert.equal(cache.read({ ...source, owner: "B" }, "1", 2), undefined);
  assert.equal(cache.read({ ...source, datasetId: "e" }, "1", 2), undefined);
  assert.equal(cache.read(source, "1", 3), undefined);
  const active = { ...source, status: "large:running" };
  cache.advance(source, "2", 1);
  assert.equal(cache.read(active, "2", 1)?.[0].item.id, "c1");
  assert.equal(cache.read(active, "3", 1), undefined);
  assert.equal(cache.read({ ...active, id: "other" }, "2", 1), undefined);
  assert.equal(
    cache.read({ ...active, status: "retrying" }, "2", 1),
    undefined,
  );
  cache.remember({ ...source, owner: "B" }, items, true);
  assert.equal(cache.read(source, "1", 1), undefined);
  now = 120000;
  assert.equal(cache.read({ ...source, owner: "B" }, "1", 2), undefined);
  cache.expire();
  cache.remember(source, [{ ...items[0], input: "x".repeat(3000) }], true);
  assert.equal(cache.read(source, "1", 1), undefined);
  process.env.WORKER_CACHE_MB = "0";
  assert.equal(createQuestionCache(), undefined);
  delete process.env.WORKER_CACHE_MB;
});

test("personal-only deployment hides workspace funding even with environment keys", async () => {
  process.env.WORKER_SCOPE = "personal";
  process.env.GROQ_API_KEY = "fixture-only";
  process.env.GEMINI_API_KEY = "fixture-only";
  assert.equal(workspaceKey("groq"), null);
  assert.deepEqual((await keyOptions(null, "a")).workspace, {
    groq: false,
    gemini: false,
  });
  delete process.env.WORKER_SCOPE;
  assert.equal(workspaceKey("groq"), "fixture-only");
});

test("a second worker, partial retry and expired lease override the cached cursor", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "60000";
  const d = {
    ...demo,
    id: "d",
    cases: Array.from({ length: 6 }, (_, position) => ({
      ...demo.cases[0],
      datasetId: "d",
      id: "c" + position,
      position,
    })),
  };
  await insertDataset("a", d, conn);
  assert.equal(
    await admitRun(
      "a",
      { ...samples[0], id: "r", datasetId: "d", results: [] },
      conn,
    ),
    null,
  );
  const cache = new QuestionCache(100000);
  async function take(position: number, local = true) {
    const job = await claim(
      conn,
      1,
      undefined,
      "all",
      local ? cache : undefined,
    );
    assert.ok(job);
    assert.equal(job.item.position, position);
    return job;
  }
  const answer = (i: number) => ({
    ...samples[0].results[0],
    id: "out-" + i,
    runId: "r",
    caseId: "c" + i,
    passed: true,
    error: null,
  });
  assert.ok(await finish(conn, await take(0), answer(0), cache));
  const remote = await take(1, false);
  assert.ok(await finish(conn, remote, answer(1)));
  const stale = await take(2);
  await pg.exec("update runs set due=now()-interval '1 second' where id='r'");
  const recovered = await take(2);
  assert.equal(recovered.cacheable, false);
  assert.equal(await finish(conn, stale, answer(2), cache), false);
  assert.ok(await finish(conn, recovered, answer(2), cache));
  const partial = await claim(conn, 2, undefined, "all", cache);
  assert.ok(partial);
  assert.deepEqual(
    partial.work.map((w) => w.item.position),
    [3, 4],
  );
  assert.ok(
    await finish(
      conn,
      partial,
      [
        { ...answer(3), passed: false, error: "timeout", transient: true },
        answer(4),
      ],
      cache,
    ),
  );
  await pg.exec("update runs set due=now()-interval '1 second' where id='r'");
  const retry = await take(3);
  assert.equal(retry.cacheable, false);
  assert.ok(await finish(conn, retry, answer(3), cache));
  assert.ok(await finish(conn, await take(5), answer(5), cache));
  assert.equal((await pg.query("select * from results")).rows.length, 6);
});
