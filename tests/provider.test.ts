import { test } from "node:test";
import assert from "node:assert/strict";
import { APICallError } from "ai";
import { eq, sql } from "drizzle-orm";
import { evaluate, providerFailure } from "../src/lib/runner";
import { stats } from "../src/lib/eval";
import { samples, demo } from "../src/lib/demo";
import { startRun, progress } from "../src/lib/db/store";
import { claim, finish } from "../src/lib/db/queue";
import { runs, usage } from "../src/lib/db/schema";
import { fixture } from "./database";

function failure(statusCode: number, after?: string) {
  return providerFailure(
    new APICallError({
      message: "private provider detail",
      url: "https://example.invalid",
      requestBodyValues: { prompt: "private" },
      statusCode,
      responseHeaders: after ? { "retry-after": after } : {},
    }),
  );
}

test("show safe HTTP errors and respect Groq retry advice", () => {
  assert.equal(failure(429, "12.4").retryAfterSeconds, 13);
  assert.equal(failure(429).retryAfterSeconds, 60);
  assert.equal(failure(503, "invalid").retryAfterSeconds, 10);
  assert.equal(failure(429, "3600").stopRun, true);
  for (const status of [401, 403, 404]) {
    const info = failure(status);
    assert.ok(info.stopRun);
    assert.equal(info.retryAfterSeconds, undefined);
    assert.match(info.error!, new RegExp(String(status)));
    assert.doesNotMatch(info.error!, /private/);
  }
});

test("the Groq SDK passes throttling to the worker without immediate retries", async (t) => {
  const prior = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "test-only";
  t.after(() => {
    if (prior === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prior;
  });
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        error: {
          message: "private rate details",
          type: "tokens",
          code: "rate_limit_exceeded",
        },
      },
      { status: 429, headers: { "Retry-After": "32" } },
    ),
  );
  const row = await evaluate(samples[2], demo.cases[0]);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(row.retryAfterSeconds, 32);
  assert.match(row.error!, /429/);
  assert.doesNotMatch(row.error!, /private/);
});

test("answer accuracy excludes provider errors and handles no valid answers", () => {
  const sample = samples[0];
  const good = { ...sample.results[0], passed: true };
  const bad = { ...good, passed: false, error: "Request failed" };
  const mixed = stats({
    ...sample,
    results: [...Array(14).fill(good), ...Array(24).fill(bad)],
  });
  assert.deepEqual(
    [mixed.passed, mixed.answered, mixed.errors, mixed.accuracy, mixed.rate],
    [14, 14, 24, 100, 37],
  );
  assert.equal(stats({ ...sample, results: [bad] }).accuracy, null);
  assert.equal(
    stats({ ...sample, results: [good, { ...good, passed: false }, bad] })
      .accuracy,
    50,
  );
});

test("throttling pauses the same model, preserves completed cases and stops after three attempts", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const run = { ...samples[0], id: "r-a", datasetId: demo.id, results: [] };
  assert.ok(await startRun("owner-a", run, conn));
  const expire = async () => {
    await conn
      .update(usage)
      .set({ used: 0 })
      .where(eq(usage.key, "groq:resume:" + run.model));
    await conn
      .update(runs)
      .set({ due: sql`now()-interval '1 second'` })
      .where(eq(runs.id, run.id));
  };
  const first = await claim(conn);
  assert.ok(first);
  const result = {
    ...samples[0].results[0],
    id: "res-a",
    runId: run.id,
    caseId: first.item.id,
  };
  assert.ok(await finish(conn, first, result));
  await expire();
  const second = await claim(conn);
  assert.ok(second);
  assert.notEqual(first.item.id, second.item.id);
  const rejected = {
    ...result,
    ...failure(429, "40"),
    passed: false,
    id: "res-b",
    caseId: second.item.id,
  };
  assert.ok(await finish(conn, second, rejected));
  assert.equal(await finish(conn, second, rejected), false);
  assert.deepEqual(await progress("owner-a", run.id, conn), {
    status: "retrying",
    count: 1,
  });
  const [timing] = await conn
    .select({
      waiting: sql<boolean>`${runs.due} >= now() + interval '35 seconds'`,
    })
    .from(runs);
  assert.ok(timing.waiting);
  assert.ok(await startRun("owner-b", { ...run, id: "r-b" }, conn));
  assert.equal(await claim(conn), null);
  assert.ok(
    await startRun(
      "owner-c",
      { ...run, id: "r-c", model: samples[2].model },
      conn,
    ),
  );
  assert.equal((await claim(conn))?.run.id, "r-c");
  await conn
    .update(runs)
    .set({ due: sql`now()+interval '1 hour'` })
    .where(eq(runs.id, "r-b"));
  for (let attempt = 2; attempt <= 3; attempt++) {
    await expire();
    const retry = await claim(conn);
    assert.ok(retry);
    assert.equal(retry.item.id, second.item.id);
    assert.ok(await finish(conn, retry, rejected));
  }
  assert.deepEqual(await progress("owner-a", run.id, conn), {
    status: "failed",
    count: 2,
  });
  await expire();
  assert.equal(await claim(conn), null);
});
