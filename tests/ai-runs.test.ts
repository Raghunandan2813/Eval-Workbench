import { after, before, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { fake, response, stream, type Call } from "./ai-replies";
import { fixture } from "./database";
import {
  aiRunModel,
  groupLimits,
  haiku,
  luna,
  opus,
  requestMostUsd,
  rowLimits,
  sol,
  typicalRowUsd,
  type AiModel,
} from "../src/lib/ai-models";
import {
  keyOptions,
  removeKey,
  saveKey,
  workspaceKey,
} from "../src/lib/db/provider-keys";
import { claim, processJob } from "../src/lib/db/queue";
import { caseExtras, cases, datasets, usage } from "../src/lib/db/schema";
import type { Run, TableColumns } from "../src/lib/db/schema";
import {
  budgetProblem,
  micros,
  monthSpendUsd,
  spendKey,
} from "../src/lib/db/spend";
import { submitRun, workspace, type Database } from "../src/lib/db/store";
import { measures, modelLabel, runCost, stats } from "../src/lib/eval";
import { MAX_ANSWER_CHARS } from "../src/lib/connections";
import { answerSchema, evaluate } from "../src/lib/runner";

process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const keys = {
  anthropic: "sk-ant-api03-" + "a".repeat(40),
  openai: "sk-proj-" + "b".repeat(40),
};
let pg: PGlite;
let conn: Database;
const sums = [2, 3, 4, 5, 6].map((n) => [`What is ${n} + 1?`, String(n + 1)]);
async function dataset(
  id: string,
  rows: (string | null)[][],
  columns?: TableColumns,
) {
  await conn.insert(datasets).values({ id, owner: "a", name: id, columns });
  await conn.insert(cases).values(
    rows.map(([input, expected], position) => ({
      id: `${id}-${position}`,
      datasetId: id,
      input: input!,
      expected,
      position,
    })),
  );
}
before(async () => {
  ({ pg, conn } = await fixture());
  await saveKey(conn, "a", "openai", keys.openai, null);
  await saveKey(conn, "a", "anthropic", keys.anthropic, null);
  await dataset("sums", sums);
});
after(() => pg.close());
beforeEach(async () => {
  delete process.env.AI_MONTHLY_USD;
  delete process.env.OPENAI_CALLS_PER_MINUTE;
  await pg.exec("truncate results, runs, usage_limits");
});

const keyId = async (model: AiModel) =>
  (await keyOptions(conn, "a")).personal[model.provider]!.id;
let made = 0;
async function start(model: AiModel, over: Partial<Run> = {}) {
  const run: Run = {
    id: "r-" + ++made,
    datasetId: "sums",
    model: model.id,
    grader: "exact",
    prompt: "Answer with just the answer.\n{{input}}",
    mode: "independent",
    providerKeyId: await keyId(model),
    settings: {
      price: { input: model.price.input, output: model.price.output },
    },
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
    ...over,
  };
  assert.equal(await submitRun("a", run, conn), null);
  return run.id;
}
const saved = async (id: string) =>
  (await workspace("a", { section: "runs", id, page: 1 }, conn)).runs.find(
    (r) => r.id === id,
  )!;
const stored = async (id: string) =>
  (
    await pg.query<{ status: string }>(
      "select status from runs where id = $1",
      [id],
    )
  ).rows[0].status;
const errors = async (id: string) =>
  (await saved(id)).results.map((r) => r.error).filter(Boolean);
const spent = async () => micros(await monthSpendUsd(conn, "a"));
const counters = async (like: string) =>
  (
    await pg.query<{ key: string; used: number }>(
      "select key, used from usage_limits where key like $1 order by key",
      [like],
    )
  ).rows;
const skipPause = () =>
  pg.exec("update runs set due = now() - interval '1 second'");
// The worker's loop, without its waits. Null once nothing can be claimed.
async function group(width = 4) {
  const job = await claim(conn, width);
  if (job) await processJob(conn, job);
  await skipPause();
  return job;
}
async function drain() {
  for (let i = 0; i < 20; i++) if (!(await group())) return;
  throw Error("The run did not finish");
}

// What the companies answer, for the rest of one test.
function answers(t: TestContext, reply: Parameters<typeof fake>[0]) {
  const { send, calls } = fake(reply);
  t.mock.method(globalThis, "fetch", send);
  return calls;
}
const said = (text: string, over: object = {}) =>
  response({
    output: [
      {
        type: "message",
        id: "m",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: { input_tokens: 100, output_tokens: 50 },
    ...over,
  });
const sum = (text: string) => {
  const [, a, b] = /(\d+) \+ (\d+)/.exec(text)!;
  return String(Number(a) + Number(b));
};
const refusal = (status: number, code: string, wait?: string) => () =>
  Response.json(
    { error: { message: "echo " + keys.openai, type: code, code } },
    { status, headers: wait ? { "retry-after": wait } : {} },
  );

test("a run on an OpenAI model answers, grades and counts every row", async (t) => {
  // The third answer is wrong.
  const calls = answers(t, ({ body }) =>
    said(body.input.includes("4 + 1") ? "6" : sum(body.input)),
  );
  const id = await start(luna);
  // Workers from before this feature don't know this status, so they leave
  // the run alone.
  assert.equal(await stored(id), "ai:queued");
  assert.equal((await saved(id)).status, "queued");
  const job = await group();
  assert.equal(job!.work.length, 4);
  assert.deepEqual(job!.sizes, [1, 1, 1, 1], "one row per request");
  assert.equal(job!.leaseSeconds, rowLimits.timeoutMs / 1000 + 60);
  assert.equal(job!.pacingMs, 4000, "60 a minute");
  assert.equal(await stored(id), "ai:running");
  await drain();

  assert.equal(calls.length, 5);
  assert.equal(calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + keys.openai);
  assert.deepEqual(calls[0].body, {
    model: "gpt-6-luna",
    input: "Answer with just the answer.\nWhat is 2 + 1?",
    reasoning: { effort: "medium" },
    max_output_tokens: 8000,
    background: false,
    store: false,
  });
  const run = await saved(id);
  assert.equal(await stored(id), "completed");
  assert.equal(run.mode, "independent");
  assert.equal(modelLabel(run.model), "GPT-6 Luna");
  const s = stats(run);
  assert.deepEqual([s.completed, s.passed, s.errors], [5, 4, 0]);
  assert.equal(s.tokens, 5 * 150);
  assert.equal(run.results[2].output, "6");
  // The run page and the month's counter show the same cost.
  const cost = (5 * (100 * 0.1 + 50 * 0.5)) / 1e6;
  assert.equal(micros(runCost(run, measures(run))!), micros(cost));
  assert.equal(await spent(), micros(cost));
});

test("a run on a Claude model streams each row with the same limits", async (t) => {
  const calls = answers(t, ({ body }) =>
    stream(
      "end_turn",
      [
        { type: "thinking", text: "Let me add these." },
        { type: "text", text: sum(body.messages[0].content) },
      ],
      { input: 80, output: 40, cached: 20 },
    ),
  );
  const id = await start(haiku);
  await drain();
  const [{ url, headers, body }] = calls;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(headers.get("authorization"), "Bearer " + keys.anthropic);
  assert.equal(body.model, "claude-haiku-5-5");
  assert.equal(body.max_tokens, 8000);
  assert.deepEqual(body.output_config, { effort: "medium" });
  const run = await saved(id);
  assert.equal(run.status, "completed");
  assert.equal(stats(run).passed, 5);
  assert.deepEqual(
    [run.results[0].tokensIn, run.results[0].tokensOut],
    [100, 40],
  );
  assert.equal(await spent(), 5 * micros((80 * 0.1 + 20 * 0.01 + 20) / 1e6));
});

test("a company's models share a minute, and other companies don't", async (t) => {
  answers(t, ({ url, body }) =>
    url.includes("anthropic")
      ? stream("end_turn", [
          { type: "text", text: sum(body.messages[0].content) },
        ])
      : said(sum(body.input)),
  );
  process.env.OPENAI_CALLS_PER_MINUTE = "3";
  await start(luna);
  assert.equal((await group(8))!.work.length, 3);
  await start(sol);
  assert.equal(await group(8), null, "the minute is used up for both");
  await start(opus);
  assert.equal((await group(8))!.run.model, opus.id);
  const [claude, gpt] = await counters("rpm:%");
  assert.match(claude.key, /^rpm:anthropic:user:a:\d+$/);
  assert.match(gpt.key, /^rpm:openai:user:a:\d+$/);
  assert.equal(gpt.used, 3);
});

test("a problem with the key or the account stops the run", async (t) => {
  for (const [reply, error] of [
    [
      refusal(401, "invalid_api_key"),
      "OpenAI rejected the API key (HTTP 401). Check it or replace it.",
    ],
    [
      refusal(429, "insufficient_quota"),
      "Your OpenAI account has no credit left (HTTP 429).",
    ],
    // A wait this long needs a person.
    [
      refusal(429, "rate_limit_exceeded", "900"),
      "OpenAI rate limit reached (HTTP 429). Try again in about 15 minutes.",
    ],
  ] as const) {
    answers(t, reply);
    const id = await start(luna);
    await drain();
    assert.equal(await stored(id), "failed");
    // The company's own message can repeat the key, so it's never saved.
    assert.deepEqual(await errors(id), Array(4).fill(error));
    t.mock.restoreAll();
    await pg.exec("truncate results, runs, usage_limits");
  }
});

test("a rate limit pauses only its own model, and a busy company is asked again", async (t) => {
  let reply: () => Response = refusal(429, "rate_limit_exceeded", "12");
  const calls = answers(t, () => reply());
  const id = await start(luna);
  await group();
  assert.equal(await stored(id), "ai:retrying");
  assert.deepEqual((await saved(id)).results, []);
  const [pause] = await counters("%resume%");
  assert.equal(pause.key, "openai:resume:user:a:gpt-6-luna");
  assert.equal(await group(), null, "paused");
  await start(sol);
  reply = () => said("3");
  assert.equal((await group())!.run.model, sol.id);
  await pg.exec(
    "delete from usage_limits where key like '%resume%'; delete from results; delete from runs where model = 'gpt-6.2-sol'",
  );
  // The refused calls cost nothing. A server error is tried again too.
  reply = refusal(503, "server_error");
  await group();
  assert.equal(await stored(id), "ai:retrying");
  const before = await spent();
  reply = () => said("3");
  calls.length = 0;
  await drain();
  assert.equal(await stored(id), "completed");
  assert.equal(calls.length, 5, "every row once more");
  assert.equal(await spent(), before + 5 * 35);
});

test("a reply without an answer fails its row, and its cost counts", async (t) => {
  const incomplete = (reason: string) => ({
    status: "incomplete",
    incomplete_details: { reason },
  });
  const replies: ((call: Call) => Response)[] = [
    () => said("", incomplete("content_filter")),
    () => said("The answer", incomplete("max_output_tokens")),
    () => said("  "),
    refusal(400, "invalid_prompt"),
    ({ body }) => said(sum(body.input)),
  ];
  let n = 0;
  answers(t, (call) => replies[n++](call));
  const id = await start(luna);
  await drain();
  assert.equal(await stored(id), "completed", "the other rows go on");
  const { results } = await saved(id);
  assert.deepEqual(
    results.map((r) => r.error),
    [
      "GPT-6 Luna declined to answer.",
      "GPT-6 Luna reached its limit before finishing its answer.",
      "GPT-6 Luna returned no answer.",
      "OpenAI refused the request (HTTP 400).",
      null,
    ],
  );
  assert.ok(results.slice(0, 4).every((r) => !r.passed && !r.output));
  assert.deepEqual(
    results.map((r) => r.tokensIn + r.tokensOut),
    [150, 150, 150, 0, 150],
  );
  assert.equal(await spent(), 4 * 35);
});

test("a row that runs out of time isn't paid for twice", async (t) => {
  const calls = answers(
    t,
    ({ init }) =>
      new Promise<Response>((_, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(init.signal!.reason),
        ),
      ),
  );
  const { timeoutMs } = rowLimits;
  Object.assign(rowLimits, { timeoutMs: 40 });
  t.after(() => Object.assign(rowLimits, { timeoutMs }));
  const id = await start(luna);
  await drain();
  assert.equal(calls.length, 5, "no row is asked again");
  assert.deepEqual(
    await errors(id),
    Array(5).fill("GPT-6 Luna didn't finish within the time limit."),
  );
  // It may have been billed, so the most it could cost stays counted.
  const prompt = Buffer.byteLength(calls[0].body.input);
  assert.equal(await spent(), 5 * micros(requestMostUsd(luna, prompt, 1)));
});

// A group's reply: the sum for each of its rows, as JSON.
const sumsOf = (text: string): { id: number; answer: string }[] =>
  JSON.parse(text.slice(text.indexOf("\n"))).items.map(
    (row: { id: number; input: string }) => ({
      id: row.id,
      answer: sum(row.input),
    }),
  );

test("a group shares one request, and only a missing answer is asked again", async (t) => {
  const calls = answers(t, ({ body }) => {
    if (!body.text) return said(sum(body.input));
    const group = sumsOf(body.input);
    // A group's reply can be longer than one row's answer may be.
    group[1].answer = "x".repeat(MAX_ANSWER_CHARS);
    return said(JSON.stringify({ answers: group.filter((r) => r.id !== 2) }));
  });
  const id = await start(luna, { mode: "grouped" });
  assert.equal(await stored(id), "ai:grouped:queued");
  const job = await group();
  assert.deepEqual(job!.sizes, [5]);
  assert.equal(job!.leaseSeconds, groupLimits.timeoutMs / 1000 + 60);
  assert.equal(await stored(id), "ai:grouped:retrying");
  await drain();
  assert.deepEqual(
    calls.map(({ body }) => [body.max_output_tokens, body.background]),
    [
      [32_000, false],
      [8000, false],
    ],
  );
  assert.deepEqual(calls[0].body.text.format, {
    type: "json_schema",
    name: "answers",
    strict: true,
    schema: answerSchema,
  });
  assert.equal(
    calls[1].body.input,
    "Answer with just the answer.\nWhat is 4 + 1?",
  );
  assert.equal(await stored(id), "grouped:completed");
  const run = await saved(id);
  assert.equal(run.mode, "grouped");
  assert.deepEqual(
    run.results.map((r) => r.passed),
    [true, false, true, true, true],
  );
  assert.equal(await spent(), 2 * 35);
});

test("a group that fails is asked again in smaller parts", async (t) => {
  const many = Array.from({ length: 25 }, (_, i) => i);
  await dataset(
    "many",
    many.map((i) => [`What is ${i} + 1?`, String(i + 1)]),
  );
  const { timeoutMs } = groupLimits;
  Object.assign(groupLimits, { timeoutMs: 300 });
  t.after(() => Object.assign(groupLimits, { timeoutMs }));
  const text = (stop: string, text: string) =>
    stream(stop, [{ type: "text", text }]);
  for (const fail of [
    () => text("max_tokens", '{"answers":[{"id":0,'),
    () => text("refusal", ""),
    // No reply at all, until the time limit.
    ({ init }: Call) =>
      new Promise<Response>((_, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(init.signal!.reason),
        ),
      ),
  ]) {
    const calls = answers(t, (call) => {
      const rows = sumsOf(call.body.messages[0].content);
      return rows.length > 20
        ? fail(call)
        : text("end_turn", JSON.stringify({ answers: rows }));
    });
    const id = await start(haiku, { datasetId: "many", mode: "large" });
    assert.equal(await stored(id), "ai:large:queued");
    await drain();
    assert.deepEqual(
      calls.map((c) => sumsOf(c.body.messages[0].content).length),
      [25, 20, 5],
    );
    assert.deepEqual(calls[0].body.output_config, {
      effort: "medium",
      format: { type: "json_schema", schema: answerSchema },
    });
    assert.equal(await stored(id), "large:completed");
    assert.equal(stats(await saved(id)).passed, 25);
    t.mock.restoreAll();
  }
});

test("a run stops before it could pass the month's limit", async (t) => {
  const held: number[] = [];
  const calls = answers(t, async ({ body }) => {
    held.push(await spent());
    return said(sum(body.input));
  });
  process.env.AI_MONTHLY_USD = "1";
  const prompt = "Answer with just the answer.\nWhat is 2 + 1?";
  const most = micros(requestMostUsd(sol, prompt.length, 1));
  // Room for the first four rows. The fifth could then pass the limit.
  await conn
    .insert(usage)
    .values({ key: spendKey("a"), used: 1_000_000 - 4 * most });
  const least = requestMostUsd(sol, 0, 1);
  assert.equal(await budgetProblem(conn, "a", least, "run"), null);
  const id = await start(sol);
  await group();
  assert.deepEqual(held, Array(4).fill(1_000_000), "all four are set aside");
  const left = 1_000_000 - (await spent());
  assert.equal(left, 4 * most - 4 * micros((100 * 2 + 50 * 10) / 1e6));
  await conn
    .update(usage)
    .set({ used: 1_000_000 - most + 1 })
    .where(eq(usage.key, spendKey("a")));
  await drain();
  assert.equal(calls.length, 4, "no call goes out");
  assert.equal(await stored(id), "failed");
  assert.deepEqual(await errors(id), [
    "This run stopped because it could pass your $1 limit for this month.",
  ]);
  assert.equal(stats(await saved(id)).passed, 4, "paid answers are kept");
  assert.equal(await spent(), 1_000_000 - most + 1);
  // The form says so before the next run starts.
  assert.equal(
    await budgetProblem(conn, "a", 0.09, "run"),
    "This run could pass your $1 limit for this month, so it wasn’t started.",
  );
});

test("replacing or removing the key stops an unfinished run", async (t) => {
  const calls = answers(t, ({ body }) => said(sum(body.input)));
  const old = await keyId(luna);
  const id = await start(luna);
  await group();
  assert.equal(calls.length, 4);
  assert.ok(await saveKey(conn, "a", "openai", keys.openai + "c", old));
  await drain();
  assert.equal(calls.length, 4);
  const gone =
    "Your OpenAI key is no longer available. Check API keys and start a new run.";
  assert.deepEqual(await errors(id), [gone]);
  const next = await start(luna);
  assert.ok(await removeKey(conn, "a", "openai", await keyId(luna)));
  await drain();
  assert.deepEqual(await errors(next), Array(4).fill(gone));
  assert.equal(calls.length, 4);
  await saveKey(conn, "a", "openai", keys.openai, null);
  // A key of another company or another account is refused at the start.
  const claude = await keyId(haiku);
  const refused = await submitRun(
    "a",
    {
      ...(await saved(id)),
      id: "r-x",
      providerKeyId: claude,
      status: "running",
    },
    conn,
  );
  assert.match(String(refused), /personal key is unavailable/);
});

test("a row with nothing to send isn't sent", async (t) => {
  const calls = answers(t, () => said("ok"));
  const columns = { inputs: ["question", "note"], answers: ["x"], outputs: [] };
  await dataset(
    "notes",
    [
      ["one", "ok"],
      ["two", "ok"],
    ],
    columns,
  );
  await conn.insert(caseExtras).values([
    { caseId: "notes-0", data: { inputs: ["short"] } },
    { caseId: "notes-1", data: { inputs: [""] } },
  ]);
  const id = await start(luna, { datasetId: "notes", prompt: "{{note}}" });
  await drain();
  assert.deepEqual(
    calls.map((c) => c.body.input),
    ["short"],
  );
  assert.deepEqual(
    (await saved(id)).results.map((r) => r.error),
    [null, "This row has no text to send."],
  );
  assert.equal(await spent(), 35);
});

test("an OpenAI or Claude row never goes to another company", async (t) => {
  const calls = answers(t, () => said("3"));
  Object.assign(process.env, { GROQ_API_KEY: "gsk_x", GEMINI_API_KEY: "gem" });
  t.after(() => {
    delete process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });
  // WorkBench has no key of its own for these companies.
  for (const provider of ["openai", "anthropic"])
    assert.equal(workspaceKey(provider as never), null);
  const { workspace: shared } = await keyOptions(conn, "a");
  assert.deepEqual(shared, { groq: true, gemini: true });
  const id = await start(luna);
  const run = await saved(id);
  const [item] = (await claim(conn, 1))!.work;
  const row = await evaluate(run, item.item, 20_000, keys.openai);
  assert.equal(row.stopRun, true);
  assert.equal(calls.length, 0);
  // A model that WorkBench dropped while its run was in line ends the run.
  await pg.exec(
    "update runs set model = 'gpt-5-old', lease = null, attempts = 0, status = 'ai:queued'",
  );
  await skipPause();
  await drain();
  assert.equal(await stored(id), "failed");
  assert.match((await errors(id))[0]!, /no longer available/);
  assert.equal(calls.length, 0);
});

test("what a row costs: a guess for the form, and a ceiling for the limit", () => {
  assert.equal(aiRunModel("gpt-6-luna"), luna);
  assert.equal(aiRunModel("openai/gpt-oss-20b"), undefined);
  const hundred = [luna, haiku, sol, opus].map(
    (m) => +(100 * typicalRowUsd(m)).toFixed(3),
  );
  assert.deepEqual(hundred, [0.022, 0.022, 0.44, 0.88]);
  const most = [luna, haiku, sol, opus].map((m) =>
    [1, 20].map((n) => +requestMostUsd(m, 100_000, n).toFixed(4)),
  );
  assert.deepEqual(most, [
    [0.0165, 0.0285],
    [0.0165, 0.0285],
    [0.33, 0.57],
    [0.66, 1.14],
  ]);
});
