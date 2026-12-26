import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { fixture } from "./database";
import { askModel, type Ask } from "../src/lib/ai-call";
import { costUsd } from "../src/lib/ai-test";
import { keyTestGate, keyTestRule } from "../src/lib/attempts";
import { providerKeys } from "../src/lib/db/schema";
import {
  keyFormat,
  keyOptions,
  personalKey,
  removeKey,
  saveKey,
} from "../src/lib/db/provider-keys";

process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
// Settings a server could have. None may send a key elsewhere or log it.
process.env.ANTHROPIC_BASE_URL = "https://attacker.example";
process.env.ANTHROPIC_AUTH_TOKEN = "someone-elses-token";
process.env.OPENAI_BASE_URL = "https://attacker.example/v1";
process.env.OPENAI_ORG_ID = "org-someone-else";
process.env.OPENAI_PROJECT_ID = "proj-someone-else";
process.env.ANTHROPIC_LOG = "debug";
process.env.OPENAI_LOG = "debug";
// The SDKs add these after the key, so each line would otherwise win.
process.env.ANTHROPIC_CUSTOM_HEADERS =
  "Authorization: Bearer someone-elses-key\nx-api-key: someone-elses-key";
process.env.OPENAI_CUSTOM_HEADERS =
  "Authorization: Bearer someone-elses-key\nOpenAI-Organization: org-x\nOpenAI-Project: proj-x";

const claudeKey = "sk-ant-api03-" + "a".repeat(40),
  openaiKey = "sk-proj-" + "b".repeat(40);
const question = "What is 17 × 23? Reply with the number only.";
const ask: Ask = { question, effort: "low", maxTokens: 2000, timeoutMs: 5000 };

type Call = { url: string; init: RequestInit; headers: Headers; body: any };
// Stands in for fetch: records each request and answers with `reply`.
function fake(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const send = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const call = {
      url: String(input),
      init,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body ?? "null")),
    };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { send, calls };
}

// A finished Anthropic reply, as the server-sent events it streams.
function stream(
  stop: string,
  blocks: { type: "text" | "thinking"; text: string }[],
  usage = { input: 21, output: 9 },
) {
  const events: object[] = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
  ];
  blocks.forEach((b, index) => {
    const text = b.type === "text";
    events.push(
      {
        type: "content_block_start",
        index,
        content_block: text
          ? { type: "text", text: "" }
          : { type: "thinking", thinking: "", signature: "" },
      },
      {
        type: "content_block_delta",
        index,
        delta: text
          ? { type: "text_delta", text: b.text }
          : { type: "thinking_delta", thinking: b.text },
      },
      { type: "content_block_stop", index },
    );
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: usage.output },
    },
    { type: "message_stop" },
  );
  return sse(events);
}
const sse = (events: object[]) =>
  new Response(
    events
      .map(
        (e) =>
          `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

// A finished OpenAI reply with commentary before its final answer.
const response = (over: object = {}) =>
  Response.json({
    id: "resp_1",
    object: "response",
    created_at: 1,
    status: "completed",
    model: "gpt-6.2-sol",
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      {
        type: "message",
        id: "msg_0",
        role: "assistant",
        status: "completed",
        phase: "commentary",
        content: [
          {
            type: "output_text",
            text: "Let me work it out. ",
            annotations: [],
          },
        ],
      },
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text: "391", annotations: [] }],
      },
    ],
    incomplete_details: null,
    usage: {
      input_tokens: 2100,
      input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 0 },
      output_tokens: 300,
      output_tokens_details: { reasoning_tokens: 280 },
      total_tokens: 2400,
    },
    ...over,
  });

test("cost comes from each company's prices, thinking billed as output", () => {
  const million = { input: 1e6, cached: 0, cacheWrite: 0, output: 1e6 };
  assert.equal(costUsd("anthropic", million), 24);
  assert.equal(costUsd("openai", million), 12);
  assert.equal(
    costUsd("openai", { input: 0, cached: 1e6, cacheWrite: 1e6, output: 0 }),
    2.6,
  );
  // A high-effort Opus try: about 45,000 output tokens is about $0.90.
  assert.equal(
    costUsd("anthropic", {
      input: 500,
      cached: 0,
      cacheWrite: 0,
      output: 44_800,
    }).toFixed(3),
    "0.898",
  );
});

test("key formats catch a key pasted into the wrong card", () => {
  const body = "x".repeat(30);
  const cases: [Parameters<typeof keyFormat>[0], string, boolean][] = [
    ["anthropic", "sk-ant-api03-" + body, true],
    ["anthropic", "sk-proj-" + body, false],
    ["anthropic", "gsk_" + body, false],
    ["anthropic", "AIza" + body, false],
    ["openai", "sk-proj-" + body, true],
    ["openai", "sk-" + body, true],
    ["openai", "sk-svcacct-" + body, true],
    ["openai", "sk-ant-api03-" + body, false],
    ["openai", "gsk_" + body, false],
    // Admin keys can control a whole organization, so they are refused.
    ["anthropic", "sk-ant-admin01-" + body, false],
    ["openai", "sk-admin-" + body, false],
    // Groq and Gemini keep their old rules.
    ["groq", "gsk_" + body, true],
    ["groq", "sk-proj-" + body, false],
    ["gemini", "AIza" + body, true],
    ["gemini", "sk-ant-api03-" + body, false],
    ["gemini", "gsk_" + body, false],
    // Too short, a space, or not plain ASCII.
    ["openai", "sk-short", false],
    ["anthropic", "sk-ant-api03-" + body + " x", false],
    ["openai", "sk-proj-" + body + "é", false],
  ];
  for (const [provider, value, ok] of cases)
    assert.equal(keyFormat(provider, value), ok, `${provider} ${value}`);
});

test("Claude and OpenAI keys are encrypted and bound like other keys", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  assert.equal(await saveKey(conn, "a", "anthropic", openaiKey, null), false);
  assert.equal(await saveKey(conn, "a", "openai", claudeKey, null), false);
  const admin = "sk-admin-" + "d".repeat(40);
  assert.equal(await saveKey(conn, "a", "openai", admin, null), false);
  assert.equal(await saveKey(conn, "a", "anthropic", claudeKey, null), true);
  assert.equal(await saveKey(conn, "a", "openai", openaiKey, null), true);
  assert.equal(
    await saveKey(conn, "a", "groq", "gsk_" + "c".repeat(30), null),
    true,
  );
  const { personal } = await keyOptions(conn, "a");
  assert.deepEqual(Object.keys(personal).sort(), [
    "anthropic",
    "groq",
    "openai",
  ]);
  const claude = personal.anthropic!.id,
    openai = personal.openai!.id;
  for (const row of await conn.select().from(providerKeys)) {
    assert.ok(
      !row.sealed.includes(claudeKey) && !row.sealed.includes(openaiKey),
    );
  }
  assert.equal(await personalKey(conn, "a", "anthropic", claude), claudeKey);
  assert.equal(await personalKey(conn, "a", "openai", openai), openaiKey);
  // A key can't be read as another provider's or by another account.
  assert.equal(await personalKey(conn, "a", "openai", claude), null);
  assert.equal(await personalKey(conn, "b", "anthropic", claude), null);
  assert.equal(await removeKey(conn, "a", "openai", openai), true);
  // Relabelling the row in the database doesn't move the key either.
  await conn
    .update(providerKeys)
    .set({ provider: "openai" })
    .where(eq(providerKeys.id, claude));
  assert.equal(await personalKey(conn, "a", "openai", claude), null);
  assert.deepEqual((await keyOptions(conn, "b")).personal, {});
});

test("Claude: pinned request, and only the written answer counts", async (t) => {
  const logs = ["log", "info", "debug", "warn", "error"].map((name) =>
    t.mock.method(console, name as "log"),
  );
  const { send, calls } = fake(() =>
    stream("end_turn", [
      { type: "thinking", text: "17 × 20 = 340, plus 51." },
      { type: "text", text: "391" },
    ]),
  );
  const reply = await askModel("anthropic", claudeKey, ask, send);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://api.anthropic.com/v1/messages");
  assert.equal(call.init.redirect, "error");
  // This SDK version sends an API key as a bearer token.
  assert.equal(call.headers.get("authorization"), "Bearer " + claudeKey);
  assert.equal(call.headers.get("x-api-key"), null);
  assert.equal(call.body.model, "claude-opus-5-6");
  assert.equal(call.body.max_tokens, 2000);
  assert.deepEqual(call.body.output_config, { effort: "low" });
  assert.equal(call.body.stream, true);
  assert.deepEqual(call.body.messages, [{ role: "user", content: question }]);
  for (const field of ["thinking", "temperature", "top_p", "top_k", "system"])
    assert.ok(!(field in call.body), field);
  assert.ok(reply.ok);
  assert.equal(reply.answer, "391");
  assert.equal(reply.finish, "done");
  assert.deepEqual(reply.usage, {
    input: 21,
    cached: 0,
    cacheWrite: 0,
    output: 9,
  });
  assert.equal(reply.costUsd, (21 * 4 + 9 * 20) / 1e6);
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});

test("Claude: cut-off and refused replies are told apart", async () => {
  for (const [stop, finish] of [
    ["max_tokens", "cut_off"],
    ["model_context_window_exceeded", "cut_off"],
    ["refusal", "refused"],
    ["end_turn", "done"],
  ]) {
    const { send } = fake(() => stream(stop, [{ type: "text", text: "" }]));
    const reply = await askModel("anthropic", claudeKey, ask, send);
    assert.ok(reply.ok, stop);
    assert.equal(reply.finish, finish, stop);
  }
});

test("OpenAI: pinned request, and commentary isn't the answer", async () => {
  const { send, calls } = fake(() => response());
  const reply = await askModel("openai", openaiKey, ask, send);
  const [call] = calls;
  assert.equal(call.url, "https://api.openai.com/v1/responses");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.headers.get("authorization"), "Bearer " + openaiKey);
  assert.equal(call.headers.get("openai-organization"), null);
  assert.equal(call.headers.get("openai-project"), null);
  assert.deepEqual(call.body, {
    model: "gpt-6.2-sol",
    input: question,
    reasoning: { effort: "low" },
    max_output_tokens: 2000,
    store: false,
  });
  assert.ok(reply.ok);
  assert.equal(reply.answer, "391");
  assert.equal(reply.finish, "done");
  // Cached tokens are inside input_tokens, so they're split out.
  assert.deepEqual(reply.usage, {
    input: 100,
    cached: 2000,
    cacheWrite: 0,
    output: 300,
  });
  assert.equal(reply.costUsd, (100 * 2 + 2000 * 0.1 + 300 * 10) / 1e6);
});

test("OpenAI: cut-off, refused and unusable replies", async () => {
  const refusal = [
    {
      type: "message",
      id: "m",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "I can't help with that." }],
    },
  ];
  const cases: [object, string][] = [
    [
      {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
      "cut_off",
    ],
    [
      {
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      },
      "refused",
    ],
    [{ output: refusal }, "refused"],
    // No phase labels: every message counts.
    [
      {
        output: refusal.map((m) => ({
          ...m,
          content: [{ type: "output_text", text: "391", annotations: [] }],
        })),
      },
      "done",
    ],
  ];
  for (const [over, finish] of cases) {
    const { send } = fake(() => response(over));
    const reply = await askModel("openai", openaiKey, ask, send);
    assert.ok(reply.ok, JSON.stringify(over));
    assert.equal(reply.finish, finish, JSON.stringify(over));
  }
  const { send } = fake(() => response({ status: "failed" }));
  assert.deepEqual(
    { ...(await askModel("openai", openaiKey, ask, send)), ms: 0 },
    {
      ok: false,
      error: "OpenAI returned no usable reply.",
      retry: true,
      ms: 0,
    },
  );
});

test("errors become fixed sentences that never repeat the key or question", async () => {
  // Each provider message carries the key and question, as a real one could.
  const echo = `${claudeKey} ${openaiKey} ${question}`;
  const claude = (status: number, type: string, code?: string) => () =>
    Response.json(
      {
        type: "error",
        error: {
          type,
          message: echo,
          ...(code ? { details: { error_code: code } } : {}),
        },
      },
      { status },
    );
  const openai = (status: number, type: string, code: string | null) => () =>
    Response.json(
      { error: { message: echo, type, code, param: null } },
      { status },
    );
  const cases: ["anthropic" | "openai", () => Response, string, boolean][] = [
    [
      "anthropic",
      claude(401, "authentication_error"),
      "Anthropic rejected the API key (HTTP 401). Check it or replace it.",
      false,
    ],
    [
      "anthropic",
      claude(402, "billing_error"),
      "Anthropic reported a billing problem (HTTP 402). Check your credit.",
      false,
    ],
    [
      "anthropic",
      claude(403, "permission_error"),
      "Anthropic refused access (HTTP 403). Check the key's permissions and that Anthropic serves your country.",
      false,
    ],
    [
      "anthropic",
      claude(404, "not_found_error"),
      "This key can't use Claude Opus 5.6 (HTTP 404).",
      false,
    ],
    [
      "anthropic",
      claude(429, "rate_limit_error", "enforced_spend_limit_reached"),
      "Your Anthropic spend limit has been reached (HTTP 429).",
      false,
    ],
    [
      "anthropic",
      claude(429, "rate_limit_error"),
      "Anthropic rate limit reached (HTTP 429). Try again in a minute.",
      true,
    ],
    [
      "anthropic",
      claude(529, "overloaded_error"),
      "Anthropic is busy or having a problem (HTTP 529). Try again later.",
      true,
    ],
    [
      "anthropic",
      claude(400, "invalid_request_error"),
      "Anthropic refused the request (HTTP 400). Check your credit balance and spend limits.",
      false,
    ],
    [
      "anthropic",
      claude(413, "request_too_large"),
      "Anthropic refused the request (HTTP 413).",
      false,
    ],
    [
      "openai",
      openai(401, "invalid_request_error", "invalid_api_key"),
      "OpenAI rejected the API key (HTTP 401). Check it or replace it.",
      false,
    ],
    [
      "openai",
      openai(429, "insufficient_quota", "credit_balance_exhausted"),
      "Your OpenAI account has no credit left (HTTP 429).",
      false,
    ],
    [
      "openai",
      openai(429, "insufficient_quota", "project_spend_limit_exceeded"),
      "Your OpenAI spend limit has been reached (HTTP 429).",
      false,
    ],
    [
      "openai",
      openai(429, "requests", "api_key_spend_limit_exceeded"),
      "Your OpenAI spend limit has been reached (HTTP 429).",
      false,
    ],
    [
      "openai",
      openai(429, "requests", "rate_limit_exceeded"),
      "OpenAI rate limit reached (HTTP 429). Try again in a minute.",
      true,
    ],
    [
      "openai",
      openai(404, "invalid_request_error", "model_not_found"),
      "This key can't use GPT-6.2 Sol (HTTP 404).",
      false,
    ],
    [
      "openai",
      openai(403, "invalid_request_error", null),
      "OpenAI refused access (HTTP 403). Check the key's permissions and that OpenAI serves your country.",
      false,
    ],
    [
      "openai",
      openai(503, "service_unavailable_error", "server_is_overloaded"),
      "OpenAI is busy or having a problem (HTTP 503). Try again later.",
      true,
    ],
    [
      "openai",
      openai(400, "invalid_request_error", "unsupported_parameter"),
      "OpenAI refused the request (HTTP 400).",
      false,
    ],
  ];
  for (const [provider, reply, error, retry] of cases) {
    const { send, calls } = fake(reply);
    const key = provider === "anthropic" ? claudeKey : openaiKey;
    const result = await askModel(provider, key, ask, send);
    assert.equal(calls.length, 1, "no automatic retry");
    assert.deepEqual({ ...result, ms: 0 }, { ok: false, error, retry, ms: 0 });
  }
});

test("network failures, a stream error, time limits and a stop", async () => {
  const down = fake(() => Promise.reject(new TypeError("fetch failed")));
  for (const provider of ["anthropic", "openai"] as const) {
    const result = await askModel(provider, "sk-ant-x", ask, down.send);
    const name = provider === "anthropic" ? "Anthropic" : "OpenAI";
    assert.deepEqual(
      { ...result, ms: 0 },
      { ok: false, error: `Couldn't reach ${name}.`, retry: true, ms: 0 },
    );
  }
  // An error event partway through a streamed reply.
  const partway = fake(() =>
    sse([
      {
        type: "error",
        error: { type: "overloaded_error", message: claudeKey },
      },
    ]),
  );
  const broken = await askModel("anthropic", claudeKey, ask, partway.send);
  assert.ok(!broken.ok);
  assert.equal(
    broken.error,
    "Anthropic stopped partway with an error. Try again later.",
  );
  assert.equal(broken.retry, true);
  // A reply that never comes ends at the time limit, not later.
  const hang = fake(
    ({ init }) =>
      new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      ),
  );
  for (const provider of ["anthropic", "openai"] as const) {
    const late = await askModel(
      provider,
      claudeKey,
      { ...ask, timeoutMs: 60 },
      hang.send,
    );
    const model = provider === "anthropic" ? "Claude Opus 5.6" : "GPT-6.2 Sol";
    assert.ok(!late.ok);
    assert.equal(late.error, `${model} didn't finish within the time limit.`);
    assert.equal(late.retry, true);
    assert.ok(late.ms >= 50 && late.ms < 3000, String(late.ms));
  }
  // Stopped by the caller: not a timeout, and not worth retrying.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const stopped = await askModel(
    "openai",
    openaiKey,
    { ...ask, signal: stop.signal },
    hang.send,
  );
  assert.deepEqual(
    { ...stopped, ms: 0 },
    {
      ok: false,
      error: "Stopped before an answer arrived.",
      retry: false,
      ms: 0,
    },
  );
});

test("key tests are capped at 20 an hour per account", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const now = Date.UTC(2026, 11, 24, 10, 0, 0);
  for (let i = 0; i < keyTestRule.max; i++)
    assert.equal(await keyTestGate("a", conn, now), null, `test ${i + 1}`);
  const wait = await keyTestGate("a", conn, now);
  assert.equal(wait, 3600);
  // A refusal doesn't count, other accounts are separate, and a new hour resets it.
  assert.equal(await keyTestGate("a", conn, now + 1000), 3599);
  assert.equal(await keyTestGate("b", conn, now), null);
  assert.equal(await keyTestGate("a", conn, now + 3600 * 1000), null);
  const { rows } = await pg.query<{ used: number }>(
    "select used from usage_limits where key like 'auth:key-test:%' order by used desc limit 1",
  );
  assert.equal(rows[0].used, keyTestRule.max);
});
