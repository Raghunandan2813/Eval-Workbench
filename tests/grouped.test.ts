import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomBytes } from "node:crypto";
import { fixture } from "./database";
import { demo, samples } from "../src/lib/demo";
import { geminiModel, models, stats } from "../src/lib/eval";
import { requestSizes, evaluateRequests } from "../src/lib/grouped";
import { evaluate } from "../src/lib/runner";
import {
  insertDataset,
  startRun,
  workspace,
  progress,
} from "../src/lib/db/store";
import { keyOptions, saveKey } from "../src/lib/db/provider-keys";
import { step, claim } from "../src/lib/db/queue";
import { usage } from "../src/lib/db/schema";

process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.GEMINI_API_KEY = "workspace-placeholder";
process.env.GROQ_API_KEY = "gsk_workspace-placeholder";
process.env.GEMINI_CALLS_PER_MINUTE = "14";
process.env.MODEL_CALLS_PER_MINUTE = "8";
const secret = "personal-test-key-unrelated-to-answers";
const dataset = (n: number) => ({
  ...demo,
  id: "d-short",
  cases: Array.from({ length: n }, (_, i) => ({
    id: "private-case-" + i,
    datasetId: "d-short",
    position: i,
    input: "Question-" + i,
    expected: "Reference-" + i,
  })),
});
const run = {
  ...samples[0],
  id: "r-grouped",
  model: geminiModel,
  datasetId: "d-short",
  prompt: "Short answer only. {{input}}",
  mode: "grouped" as const,
  results: [],
};
const largeRun = { ...run, mode: "large" as const };
type Question = { id: number; input: string };
function groupFrom(text: string): Question[] {
  const data = JSON.parse(text.slice(text.indexOf("\n") + 1));
  return data.items;
}
const reply = (items: Question[]) =>
  items
    .map(({ id, input }) => ({
      id,
      answer: input.replace("Question", "Reference"),
    }))
    .reverse();
function gemini(text: string) {
  return Response.json({
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: {
      promptTokenCount: 103,
      candidatesTokenCount: 43,
      thoughtsTokenCount: 1,
    },
  });
}
async function ready(t: TestContext, n: number) {
  const f = await fixture();
  t.after(() => f.pg.close());
  assert.ok(await insertDataset("a", dataset(n), f.conn));
  return f;
}
test("20 short Gemini questions use one personal request, no references, and 20 graded results", async (t) => {
  const { conn, pg } = await ready(t, 20);
  await saveKey(conn, "a", "gemini", secret, null);
  const providerKeyId = (await keyOptions(conn, "a")).personal.gemini!.id;
  assert.ok(await startRun("a", { ...run, providerKeyId }, conn));
  assert.equal(
    (
      await pg.query(
        "select id from runs where status in ('queued','v2:queued')",
      )
    ).rows.length,
    0,
  );
  let sent = "",
    key = "",
    url = "";
  const calls = t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body);
      key = new Headers(init?.headers).get("x-goog-api-key") ?? "";
      url = String(input);
      const data = JSON.parse(sent);
      const answers = reply(groupFrom(data.contents[0].parts[0].text));
      answers[1].answer = "Wrong answer";
      return gemini(JSON.stringify({ answers }));
    },
  );
  assert.ok(await step(conn, undefined, 2));
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(key, secret);
  assert.ok(url.endsWith(geminiModel + ":generateContent"));
  assert.ok(
    !sent.includes("Reference-") &&
      !sent.includes("private-case-") &&
      !sent.includes(secret),
  );
  const payload = JSON.parse(sent);
  assert.equal(payload.generationConfig.responseMimeType, "application/json");
  assert.ok(payload.generationConfig.responseJsonSchema.properties.answers);
  assert.equal(groupFrom(payload.contents[0].parts[0].text).length, 20);
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "completed",
    count: 20,
  });
  assert.equal(await progress("b", run.id, conn), null);
  const view = await workspace(
    "a",
    { section: "runs", page: 1, id: run.id },
    conn,
  );
  const result = view.runs[0];
  assert.equal(result.mode, "grouped");
  assert.equal(result.status, "completed");
  assert.equal(stats(result).passed, 19);
  assert.equal(stats(result).tokens, 147);
  assert.equal(
    result.results.find((x) => x.caseId === "private-case-18")?.passed,
    false,
  );
  const counters = await conn.select().from(usage);
  assert.equal(
    counters.find((x) => x.key.startsWith("rpm:gemini:user:a:"))?.used,
    1,
  );
  assert.equal(counters.find((x) => x.key.startsWith("cases:"))?.used, 20);
  const compare = await workspace("a", { section: "compare", page: 1 }, conn);
  assert.equal(compare.runs[0].id, run.id);
});
test("Groq groups enforce structured output and preserve exact per-row grades", async (t) => {
  const { conn } = await ready(t, 20);
  assert.ok(await startRun("a", { ...run, model: models[0] }, conn));
  let sent = "";
  const calls = t.mock.method(
    globalThis,
    "fetch",
    async (_: string | URL | Request, init?: RequestInit) => {
      sent = String(init?.body);
      const message = JSON.parse(sent).messages.at(-1);
      const answers = reply(groupFrom(message.content));
      return Response.json({
        id: "chatcmpl-local",
        object: "chat.completion",
        created: 1,
        model: models[0],
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: JSON.stringify({ answers }),
            },
          },
        ],
        usage: { prompt_tokens: 60, completion_tokens: 70, total_tokens: 130 },
      });
    },
  );
  assert.ok(await step(conn, undefined, 2));
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(JSON.parse(sent).response_format.type, "json_schema");
  assert.equal(JSON.parse(sent).response_format.json_schema.strict, true);
  assert.ok(!sent.includes("Reference-"));
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "completed",
    count: 20,
  });
  const view = await workspace(
    "a",
    { section: "runs", page: 1, id: run.id },
    conn,
  );
  assert.equal(stats(view.runs[0]).passed, 20);
  assert.equal(stats(view.runs[0]).tokens, 130);
});
test("only a missing answer is retried and never attributed to a neighbor", async (t) => {
  const { conn, pg } = await ready(t, 20);
  assert.ok(await startRun("a", run, conn));
  const prompts: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_: string | URL | Request, init?: RequestInit) => {
      const text = JSON.parse(String(init?.body)).contents[0].parts[0].text;
      prompts.push(text);
      if (prompts.length === 1)
        return gemini(
          JSON.stringify({
            answers: reply(groupFrom(text)).filter((x) => x.id !== 7),
          }),
        );
      return gemini("Reference-7");
    },
  );
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "retrying",
    count: 19,
  });
  await pg.exec("update runs set due=now()-interval '1 second'");
  assert.ok(await step(conn, undefined, 2));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1], "Short answer only. Question-7");
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "completed",
    count: 20,
  });
  const view = await workspace(
    "a",
    { section: "runs", page: 1, id: run.id },
    conn,
  );
  assert.equal(stats(view.runs[0]).passed, 20);
});
test("request limits count calls, long questions split and a duplicate answer cannot overwrite a result", async (t) => {
  const { conn, pg } = await ready(t, 60);
  await pg.exec(
    "insert into usage_limits(key,used) select 'rpm:gemini:'||floor(extract(epoch from now())/60+i)::text,13 from generate_series(0,1) i",
  );
  assert.ok(await startRun("a", run, conn));
  const job = await claim(conn, 2);
  assert.ok(job);
  assert.deepEqual(job.sizes, [20]);
  assert.equal(job.work.length, 20);
  assert.equal(job.pacingMs, Math.ceil(60000 / 14));
  const items = dataset(50).cases;
  assert.deepEqual(requestSizes(run, items, 32), [20, 20]);
  assert.deepEqual(
    requestSizes({ ...run, mode: "independent" }, items, 2),
    [1, 1],
  );
  assert.deepEqual(
    requestSizes(
      run,
      items.map((x) => ({ ...x, input: "界".repeat(4000) })),
      2,
    ),
    [1, 1],
  );
  // How many questions of 1,000 characters fit in one request.
  const long = dataset(150).cases.map((x) => ({
    ...x,
    input: "x".repeat(1000),
  }));
  const fit = (model: string) =>
    (["grouped", "large"] as const).map(
      (mode) => requestSizes({ ...run, model, mode }, long, 1)[0],
    );
  assert.deepEqual(fit(geminiModel), [20, 124]);
  assert.deepEqual(fit("gpt-6-luna"), [20, 87]);
  assert.deepEqual(fit(models[0]), [5, 87]);
  const mock = t.mock.method(globalThis, "fetch", async () =>
    gemini(
      JSON.stringify({
        answers: [
          { id: 1, answer: "Reference-1" },
          { id: 1, answer: "conflict" },
          { id: 0, answer: "Reference-0" },
          { id: 2, answer: 10 },
          null,
          { id: 99, answer: "unknown" },
        ],
      }),
    ),
  );
  const results = await evaluateRequests(run, items.slice(0, 3), [3], evaluate);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(results[0].passed, true);
  assert.equal(results[1].transient, true);
  assert.equal(results[1].output, "");
  assert.equal(results[2].transient, true);
  assert.equal(results[2].output, "");
});

test("349 short questions fit in 18 requests with the last 9 graded separately", async () => {
  const items = dataset(349).cases;
  const sizes: number[] = [];
  const pending = items.slice();
  while (pending.length) {
    const next = requestSizes(run, pending, 2);
    assert.ok(next.length);
    sizes.push(...next);
    pending.splice(
      0,
      next.reduce((total, n) => total + n, 0),
    );
  }
  assert.deepEqual(sizes, [...Array(17).fill(20), 9]);
  assert.deepEqual(requestSizes(run, items, 2, 1), [5, 5]);
  const results = await evaluateRequests(
    run,
    items.slice(-9),
    [9],
    async (r, item) => ({
      id: "fake",
      caseId: item.id,
      runId: r.id,
      passed: false,
      output: JSON.stringify({ answers: reply(groupFrom(item.input)) }),
      error: null,
      latency: 50,
      tokensIn: 50,
      tokensOut: 100,
    }),
  );
  assert.equal(results.length, 9);
  assert.ok(results.every((row) => row.passed));
});

test("500 Gemini answers in one call count as 500 cases, including reversed IDs and a wrong answer", async (t) => {
  const { conn, pg } = await ready(t, 500);
  assert.ok(await startRun("a", largeRun, conn));
  const queued = await pg.query("select status from runs");
  assert.deepEqual(queued.rows, [{ status: "large:queued" }]);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    sent.push(body);
    const data = JSON.parse(body);
    const answers = reply(groupFrom(data.contents[0].parts[0].text));
    answers[0].answer = "wrong";
    return gemini(JSON.stringify({ answers }));
  });
  assert.ok(await step(conn, undefined, 32));
  assert.equal(sent.length, 1);
  assert.ok(
    !sent[0].includes("Reference-") && !sent[0].includes("private-case-"),
  );
  const body = JSON.parse(sent[0]);
  assert.equal(body.generationConfig.maxOutputTokens, 24000);
  assert.equal(groupFrom(body.contents[0].parts[0].text).length, 500);
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "completed",
    count: 500,
  });
  assert.equal(await progress("b", run.id, conn), null);
  const view = await workspace(
    "a",
    { section: "runs", id: run.id, page: 10 },
    conn,
  );
  assert.equal(view.runs[0].mode, "large");
  assert.equal(stats(view.runs[0]).passed, 499);
  assert.equal(stats(view.runs[0]).tokens, 147);
  assert.equal(
    view.runs[0].results.find((x) => x.caseId === "private-case-499")?.passed,
    false,
  );
  const counters = await conn.select().from(usage);
  assert.equal(
    counters
      .filter((x) => x.key.startsWith("rpm:"))
      .reduce((n, x) => n + x.used, 0),
    1,
  );
  assert.equal(counters.find((x) => x.key.startsWith("cases:"))?.used, 500);
  const compare = await workspace("a", { section: "compare", page: 1 }, conn);
  assert.equal(compare.runs[0].mode, "large");
});

test("a partial 500-row reply retries only 41 missing IDs and keeps row 501 separate", async (t) => {
  const { conn, pg } = await ready(t, 501);
  assert.ok(await startRun("a", largeRun, conn));
  const requests: string[][] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const text = JSON.parse(String(init?.body)).contents[0].parts[0].text;
    if (!text.includes("\n")) {
      const q = text.split(" ").at(-1);
      requests.push([q]);
      return gemini(q.replace("Question", "Reference"));
    }
    const batch = groupFrom(text);
    requests.push(batch.map((q) => q.input));
    const answers = reply(batch).filter(
      (x) => batch.length !== 500 || x.id < 250 || x.id >= 291,
    );
    return gemini(JSON.stringify({ answers }));
  });
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "retrying",
    count: 459,
  });
  for (let i = 0; i < 3; i++) {
    await pg.exec("update runs set due=now()-interval '1 second'");
    assert.ok(await step(conn, undefined, 2));
  }
  assert.deepEqual(
    requests.map((x) => x.length),
    [500, 20, 20, 1, 1],
  );
  assert.deepEqual(requests.slice(1).flat(), [
    ...Array.from({ length: 41 }, (_, i) => "Question-" + (i + 250)),
    "Question-500",
  ]);
  const view = await workspace(
    "a",
    { section: "runs", id: run.id, page: 11 },
    conn,
  );
  assert.equal(stats(view.runs[0]).passed, 501);
  assert.equal(
    (
      await pg.query(
        "select * from usage_limits where key like 'retry:%' or key like 'batch:%'",
      )
    ).rows.length,
    0,
  );
});

test("oversized Groq requests get smaller retries and a lease longer than the request timeout", async (t) => {
  const { conn, pg } = await ready(t, 500);
  const groq = { ...largeRun, model: models[0] };
  assert.ok(await startRun("a", groq, conn));
  let sent = "";
  let leaseValid = false;
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    sent = String(init?.body);
    const active = await pg.query(
      "select id from runs where status='large:running' and due>now()+interval '180 seconds'",
    );
    leaseValid = active.rows.length === 1;
    return Response.json(
      { error: { message: "input too large", type: "tokens" } },
      { status: 413 },
    );
  });
  assert.ok(await step(conn, undefined, 2));
  assert.ok(leaseValid);
  assert.equal(groupFrom(JSON.parse(sent).messages.at(-1).content).length, 500);
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "retrying",
    count: 0,
  });
  await pg.exec("update runs set due=now()-interval '1 second'");
  const retry = await claim(conn, 2);
  assert.ok(retry);
  assert.deepEqual(retry.sizes, [20, 20]);
  assert.equal(retry.pacingMs, 15000);
  assert.equal(retry.run.mode, "large");
  const items = dataset(501).cases;
  assert.deepEqual(requestSizes(groq, items, 32), [500]);
  assert.deepEqual(requestSizes(groq, items, 2, 2), [5, 5]);
  const long = items.map((x) => ({ ...x, input: "界".repeat(4000) }));
  const sizes = requestSizes(largeRun, long, 2);
  assert.ok(sizes[0] > 1 && sizes[0] < 500);
});
