import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  fake,
  response,
  sse,
  stream,
  type Block,
  type Call,
} from "./ai-replies";
import { fixture } from "./database";
import { askModel, type Ask, type Reply } from "../src/lib/ai-call";
import { costUsd } from "../src/lib/ai-models";
import { aiModels } from "../src/lib/ai-test";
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

test("cost comes from each company's prices, thinking billed as output", () => {
  const million = { input: 1e6, cached: 0, cacheWrite: 0, output: 1e6 };
  assert.equal(costUsd(aiModels.anthropic, million), 24);
  assert.equal(costUsd(aiModels.openai, million), 12);
  assert.equal(
    costUsd(aiModels.openai, {
      input: 0,
      cached: 1e6,
      cacheWrite: 1e6,
      output: 0,
    }),
    2.6,
  );
  // A high-effort Opus try: about 45,000 output tokens is about $0.90.
  assert.equal(
    costUsd(aiModels.anthropic, {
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
  for (const field of [
    "thinking",
    "temperature",
    "top_p",
    "top_k",
    "system",
    // Only when code is allowed.
    "tools",
    "container",
    "cache_control",
  ])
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
    background: false,
    store: false,
  });
  // Only a question that may take long runs in the background.
  const slow = fake(() => response());
  const long = { ...ask, timeoutMs: 20 * 60_000 };
  await askModel("openai", openaiKey, long, slow.send);
  assert.equal(slow.calls[0].body.background, true);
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
      next: "retry",
      costUsd: null,
      ms: 0,
    },
  );
});

test("OpenAI: code is allowed, shown with what it printed, and paid for", async () => {
  const program = (code: string, logs: string | null) => ({
    type: "code_interpreter_call",
    id: "ci_1",
    container_id: "cntr_1",
    status: "completed",
    code,
    outputs: logs === null ? null : [{ type: "logs", logs }],
  });
  const message = (phase: string, text: string) => ({
    type: "message",
    id: "m",
    role: "assistant",
    status: "completed",
    phase,
    content: [{ type: "output_text", text, annotations: [] }],
  });
  const output = [
    message("commentary", "Let me count."),
    program("print(17 * 23)", "391\n"),
    program("while True: print(1)", "1\n".repeat(50_000) + "Stopped"),
    program("x = 1", null),
    message("final_answer", "Done.\nAnswer: 391"),
  ];
  const { send, calls } = background([() => response({ output })]);
  const withCode = { ...ask, codeRuns: 20, timeoutMs: 20 * 60_000 };
  const reply = await askModel("openai", openaiKey, withCode, send);
  const [create, check] = calls;
  assert.deepEqual(create.body.tools, [
    { type: "code_interpreter", container: { type: "auto" } },
  ]);
  assert.equal(create.body.max_tool_calls, 20);
  assert.equal(create.body.background, true);
  assert.equal(create.body.store, false);
  // Asked for with every check, or OpenAI leaves out what was printed.
  assert.deepEqual(create.body.include, ["code_interpreter_call.outputs"]);
  assert.match(
    decodeURIComponent(check.url),
    /\/responses\/resp_1\?include(\[0?\])?=code_interpreter_call\.outputs$/,
  );
  assert.ok(reply.ok);
  assert.equal(reply.answer, "Done.\nAnswer: 391");
  assert.equal(reply.codeRuns, 3);
  const parts = reply.whole.split("\n\n");
  assert.deepEqual(
    [...parts.slice(0, 4), ...parts.slice(5)],
    [
      "Let me count.",
      "Ran this code:\nprint(17 * 23)",
      "It printed:\n391",
      "Ran this code:\nwhile True: print(1)",
      "Ran this code:\nx = 1",
      "Done.\nAnswer: 391",
    ],
  );
  assert.ok(parts[4].length < 2100, "a flood of output is cut");
  assert.match(parts[4], /^It printed:\n… [1\n]+Stopped$/);
  // The computer costs 3 cents, and only a reply that used it pays.
  const tokens = (100 * 2 + 2000 * 0.1 + 300 * 10) / 1e6;
  assert.equal(reply.costUsd, tokens + 0.03);
  const none = await askModel(
    "openai",
    openaiKey,
    withCode,
    fake(() => response()).send,
  );
  assert.ok(none.ok && none.codeRuns === 0);
  assert.equal(none.costUsd, tokens);
});

test("Claude: code is allowed, and a paused reply goes on where it was", async () => {
  const use = (id: string, name: string, input: object) => ({
    whole: { type: "server_tool_use", id, name, input },
  });
  const result = (id: string, stdout: string, stderr = "") => ({
    whole: {
      type: "bash_code_execution_tool_result",
      tool_use_id: id,
      content: {
        type: "bash_code_execution_result",
        stdout,
        stderr,
        return_code: 0,
        content: [],
      },
    },
  });
  const file = { command: "create", path: "a.py", file_text: "print(17 * 23)" };
  const first: Block[] = [
    { type: "text", text: "Let me count." },
    use("t1", "text_editor_code_execution", file),
    use("t2", "bash_code_execution", { command: "python a.py" }),
    result("t2", "391\n"),
  ];
  const last: Block[] = [
    use("t3", "bash_code_execution", { command: "python b.py" }),
    result("t3", "", "No such file"),
    { type: "text", text: "Answer: 391" },
  ];
  const replies = [
    stream("pause_turn", first, { input: 5, output: 100, cached: 0 }, "box"),
    stream("end_turn", last, { input: 7, output: 50, cached: 900 }),
  ];
  const { send, calls } = fake(() => replies.shift()!);
  const withCode = { ...ask, codeRuns: 20 };
  const reply = await askModel("anthropic", claudeKey, withCode, send);
  assert.equal(calls.length, 2);
  for (const { body } of calls) {
    assert.deepEqual(body.tools, [
      { type: "code_execution_20260521", name: "code_execution" },
    ]);
    assert.deepEqual(body.cache_control, { type: "ephemeral" });
    assert.equal(body.max_tokens, 2000);
  }
  // Sent back unchanged, to the same computer, with nothing added.
  assert.equal(calls[0].body.container, undefined);
  assert.equal(calls[1].body.container, "box");
  const [asked, before, ...more] = calls[1].body.messages;
  assert.deepEqual(asked, { role: "user", content: question });
  assert.equal(before.role, "assistant");
  assert.deepEqual(
    before.content.map((b: { type: string }) => b.type),
    [
      "text",
      "server_tool_use",
      "server_tool_use",
      "bash_code_execution_tool_result",
    ],
  );
  assert.deepEqual(more, []);
  assert.ok(reply.ok);
  assert.equal(reply.finish, "done");
  // On its own line, so the final answer is found.
  assert.equal(reply.answer, "Let me count.\nAnswer: 391");
  assert.equal(
    reply.whole,
    [
      "Let me count.",
      "Ran this code:\nprint(17 * 23)",
      "Ran this code:\npython a.py",
      "It printed:\n391",
      "Ran this code:\npython b.py",
      "It printed:\nNo such file",
      "Answer: 391",
    ].join("\n\n"),
  );
  assert.equal(reply.codeRuns, 2, "writing a file isn't running it");
  assert.deepEqual(reply.usage, {
    input: 12,
    cached: 900,
    cacheWrite: 0,
    output: 150,
  });
  assert.equal(
    reply.costUsd,
    costUsd(aiModels.anthropic, reply.usage),
    "Anthropic's computer is free",
  );
  // Still not done after the programs it may run: cut off, not sent again.
  const endless = fake(() => stream("pause_turn", last));
  const cut = await askModel("anthropic", claudeKey, withCode, endless.send);
  assert.equal(endless.calls.length, 2);
  assert.ok(cut.ok && cut.finish === "cut_off");
  // A second part that fails leaves the bill of the first unknown.
  const parts = [
    stream("pause_turn", first),
    Response.json(
      { type: "error", error: { type: "overloaded_error", message: "x" } },
      { status: 529 },
    ),
  ];
  const lost = fake(() => parts.shift()!);
  const broken = await askModel("anthropic", claudeKey, withCode, lost.send);
  assert.ok(!broken.ok && broken.costUsd === null);
});

const files = [
  { name: "stock.csv", data: Buffer.from("bags\n140\n") },
  { name: "lease.pdf", data: Buffer.from("%PDF-1.7") },
  { name: "shelf.png", data: Buffer.from("\x89PNG", "latin1") },
];

test("OpenAI: files go along in the request, before the question", async () => {
  const { send, calls } = fake(() => response());
  const reply = await askModel("openai", openaiKey, { ...ask, files }, send);
  assert.ok(reply.ok);
  assert.equal(calls.length, 1);
  const base64 = (i: number) => files[i].data.toString("base64");
  assert.deepEqual(calls[0].body.input, [
    {
      role: "user",
      content: [
        { type: "input_text", text: "File stock.csv:" },
        {
          type: "input_file",
          filename: "stock.csv",
          file_data: "data:text/csv;base64," + base64(0),
        },
        { type: "input_text", text: "File lease.pdf:" },
        {
          type: "input_file",
          filename: "lease.pdf",
          file_data: "data:application/pdf;base64," + base64(1),
        },
        { type: "input_text", text: "File shelf.png:" },
        {
          type: "input_image",
          image_url: "data:image/png;base64," + base64(2),
          detail: "high",
        },
        { type: "input_text", text: question },
      ],
    },
  ]);
  assert.equal(calls[0].body.tools, undefined);
  // Nothing about a request without files changes.
  await askModel("openai", openaiKey, { ...ask, files: [] }, send);
  assert.equal(calls[1].body.input, question);
});

test("Claude: files are sent first, for an hour, and opened with programs", async () => {
  const { send, calls } = fake(({ body }) =>
    body instanceof FormData
      ? Response.json({ id: "file_" + (body.get("file") as File).name })
      : stream("end_turn", [{ type: "text", text: "391" }]),
  );
  const reply = await askModel("anthropic", claudeKey, { ...ask, files }, send);
  assert.ok(reply.ok);
  assert.equal(calls.length, 4);
  const [sent, asked] = [calls.slice(0, 3), calls[3]];
  for (const [i, { url, headers, body, init }] of sent.entries()) {
    assert.equal(url, "https://api.anthropic.com/v1/files");
    assert.equal(headers.get("authorization"), "Bearer " + claudeKey);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(init.redirect, "error");
    assert.equal(body.get("expires_in_seconds"), "3600");
    const file: File = body.get("file");
    assert.equal(file.name, files[i].name);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), files[i].data);
  }
  assert.deepEqual(
    sent.map(({ body }) => body.get("file").type),
    ["text/csv", "application/pdf", "image/png"],
  );
  const source = (name: string) => ({ type: "file", file_id: "file_" + name });
  const upload = (name: string) => [
    { type: "text", text: `File ${name}:` },
    { type: "container_upload", file_id: "file_" + name },
  ];
  assert.deepEqual(asked.body.messages[0].content, [
    ...upload("stock.csv"),
    ...upload("lease.pdf"),
    { type: "document", source: source("lease.pdf") },
    ...upload("shelf.png"),
    { type: "image", source: source("shelf.png") },
    { type: "text", text: question },
  ]);
  // Without this tool, Claude couldn't open a spreadsheet.
  assert.equal(asked.body.tools[0].name, "code_execution");

  // Stopped while the files are on their way: nothing to pay yet.
  const stop = new AbortController();
  const slow = fake(({ init }) => {
    setTimeout(() => stop.abort(), 20);
    return new Promise<Response>((_, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  });
  const early = await askModel(
    "anthropic",
    claudeKey,
    { ...ask, files, signal: stop.signal },
    slow.send,
  );
  assert.ok(!early.ok);
  assert.equal(early.costUsd, 0);
  assert.equal(early.error, "Stopped before an answer arrived.");
});

test("a refused request with files says that a file may be the reason", async () => {
  const refuse = () =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "x" } },
      { status: 400 },
    );
  for (const [provider, key] of [
    ["openai", openaiKey],
    ["anthropic", claudeKey],
  ] as const) {
    const said = async (files?: Ask["files"]) => {
      const { send } = fake(refuse);
      const reply = await askModel(provider, key, { ...ask, files }, send);
      return reply.ok ? "" : reply.error;
    };
    const plain = await said();
    assert.doesNotMatch(plain, /file/);
    assert.equal(
      await said(files),
      plain + " A file may be damaged or locked with a password.",
    );
  }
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
  type Next = Extract<Reply, { ok: false }>["next"];
  const cases: ["anthropic" | "openai", () => Response, string, Next][] = [
    [
      "anthropic",
      claude(401, "authentication_error"),
      "Anthropic rejected the API key (HTTP 401). Check it or replace it.",
      "stop",
    ],
    [
      "anthropic",
      claude(402, "billing_error"),
      "Anthropic reported a billing problem (HTTP 402). Check your credit.",
      "stop",
    ],
    [
      "anthropic",
      claude(403, "permission_error"),
      "Anthropic refused access (HTTP 403). Check the key's permissions and that Anthropic serves your country.",
      "stop",
    ],
    [
      "anthropic",
      claude(404, "not_found_error"),
      "This key can't use Claude Opus 5.6 (HTTP 404).",
      "stop",
    ],
    [
      "anthropic",
      claude(429, "rate_limit_error", "enforced_spend_limit_reached"),
      "Your Anthropic spend limit has been reached (HTTP 429).",
      "stop",
    ],
    [
      "anthropic",
      claude(429, "rate_limit_error"),
      "Anthropic rate limit reached (HTTP 429). Try again in a minute.",
      "retry",
    ],
    [
      "anthropic",
      claude(529, "overloaded_error"),
      "Anthropic is busy or having a problem (HTTP 529). Try again later.",
      "retry",
    ],
    [
      "anthropic",
      claude(400, "invalid_request_error"),
      "Anthropic refused the request (HTTP 400). Check your credit balance and spend limits.",
      "stop",
    ],
    [
      "anthropic",
      claude(413, "request_too_large"),
      "Anthropic refused the request (HTTP 413).",
      "skip",
    ],
    [
      "openai",
      openai(401, "invalid_request_error", "invalid_api_key"),
      "OpenAI rejected the API key (HTTP 401). Check it or replace it.",
      "stop",
    ],
    [
      "openai",
      openai(429, "insufficient_quota", "credit_balance_exhausted"),
      "Your OpenAI account has no credit left (HTTP 429).",
      "stop",
    ],
    [
      "openai",
      openai(429, "insufficient_quota", "project_spend_limit_exceeded"),
      "Your OpenAI spend limit has been reached (HTTP 429).",
      "stop",
    ],
    [
      "openai",
      openai(429, "requests", "api_key_spend_limit_exceeded"),
      "Your OpenAI spend limit has been reached (HTTP 429).",
      "stop",
    ],
    [
      "openai",
      openai(429, "requests", "rate_limit_exceeded"),
      "OpenAI rate limit reached (HTTP 429). Try again in a minute.",
      "retry",
    ],
    [
      "openai",
      openai(404, "invalid_request_error", "model_not_found"),
      "This key can't use GPT-6.2 Sol (HTTP 404).",
      "stop",
    ],
    [
      "openai",
      openai(403, "invalid_request_error", null),
      "OpenAI refused access (HTTP 403). Check the key's permissions and that OpenAI serves your country.",
      "stop",
    ],
    [
      "openai",
      openai(503, "service_unavailable_error", "server_is_overloaded"),
      "OpenAI is busy or having a problem (HTTP 503). Try again later.",
      "retry",
    ],
    [
      "openai",
      openai(400, "invalid_request_error", "unsupported_parameter"),
      "OpenAI refused the request (HTTP 400).",
      "skip",
    ],
  ];
  for (const [provider, reply, error, next] of cases) {
    const { send, calls } = fake(reply);
    const key = provider === "anthropic" ? claudeKey : openaiKey;
    const result = await askModel(provider, key, ask, send);
    assert.equal(calls.length, 1, "no automatic retry");
    // A refused request costs nothing.
    assert.deepEqual(
      { ...result, ms: 0 },
      {
        ok: false,
        error,
        next,
        ...(error.includes("rate limit") ? { retryAfter: null } : {}),
        costUsd: 0,
        ms: 0,
      },
    );
  }
  // How long the company asks to wait is passed on, only for a rate limit.
  for (const [provider, reply] of [
    ["anthropic", claude(429, "rate_limit_error")],
    ["openai", openai(429, "requests", "rate_limit_exceeded")],
  ] as const) {
    const { send } = fake(() => {
      const busy = reply();
      busy.headers.set("retry-after", "12");
      return busy;
    });
    const result = await askModel(provider, claudeKey, ask, send);
    assert.ok(!result.ok);
    assert.equal(result.retryAfter, "12");
  }
});

test("network failures, a stream error, time limits and a stop", async () => {
  const down = fake(() => Promise.reject(new TypeError("fetch failed")));
  for (const provider of ["anthropic", "openai"] as const) {
    const result = await askModel(provider, "sk-ant-x", ask, down.send);
    const name = provider === "anthropic" ? "Anthropic" : "OpenAI";
    assert.deepEqual(
      { ...result, ms: 0 },
      {
        ok: false,
        error: `Couldn't reach ${name}.`,
        next: "retry",
        costUsd: 0,
        ms: 0,
      },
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
  assert.equal(broken.next, "retry");
  assert.equal(broken.costUsd, null);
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
    assert.equal(late.next, "retry");
    // It may have started, so the bill isn't known.
    assert.equal(late.costUsd, null);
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
      next: "skip",
      costUsd: null,
      ms: 0,
    },
  );
  // Stopped before anything was sent: nothing to pay.
  const never = fake(() => response());
  const early = await askModel(
    "openai",
    openaiKey,
    { ...ask, signal: AbortSignal.abort() },
    never.send,
  );
  assert.ok(!early.ok);
  assert.equal(early.costUsd, 0);
  assert.equal(never.calls.length, 0);
});

// Answers the first request with a reply still in progress, and each later
// check with the next step.
function background(steps: (() => Response | Promise<Response>)[]) {
  return fake((call) => {
    if (call.url.endsWith("/cancel")) return response({ status: "cancelled" });
    if (call.init.method?.toUpperCase() === "POST")
      return response({ status: "queued", output: [], usage: null });
    return (
      steps.shift() ??
      (() => response({ status: "in_progress", output: [], usage: null }))
    )();
  });
}
const working = () =>
  response({ status: "in_progress", output: [], usage: null });
const cancelled = (calls: Call[]) =>
  calls.filter(
    (c) => c.url === "https://api.openai.com/v1/responses/resp_1/cancel",
  ).length;

test(
  "OpenAI: a long reply is checked until it's ready, or cancelled",
  { concurrency: true },
  async (t) => {
    await Promise.all([
      t.test("a dropped or refused check doesn't lose the reply", async () => {
        const { send, calls } = background([
          () => Promise.reject(new TypeError("fetch failed")),
          () => Response.json({ error: { message: "busy" } }, { status: 503 }),
          working,
          () => response(),
        ]);
        const long = { ...ask, timeoutMs: 20_000 };
        const reply = await askModel("openai", openaiKey, long, send);
        assert.ok(reply.ok);
        assert.equal(reply.answer, "391");
        assert.equal(calls.length, 5);
        for (const call of calls.slice(1)) {
          assert.equal(
            call.url,
            "https://api.openai.com/v1/responses/resp_1",
            "each check reads the same reply",
          );
          assert.equal(call.init.redirect, "error");
          assert.equal(
            call.headers.get("authorization"),
            "Bearer " + openaiKey,
          );
        }
      }),
      t.test("a check that can't succeed ends the try", async () => {
        const { send, calls } = background([
          () => Response.json({ error: { message: "gone" } }, { status: 404 }),
        ]);
        const reply = await askModel("openai", openaiKey, ask, send);
        assert.ok(!reply.ok);
        assert.equal(reply.costUsd, null);
        assert.equal(cancelled(calls), 1);
      }),
      t.test("a stop cancels the reply at OpenAI", async () => {
        const stop = new AbortController();
        const { send, calls } = background([]);
        setTimeout(() => stop.abort(), 300);
        const reply = await askModel(
          "openai",
          openaiKey,
          { ...ask, signal: stop.signal },
          send,
        );
        assert.ok(!reply.ok);
        assert.equal(reply.error, "Stopped before an answer arrived.");
        assert.equal(reply.costUsd, null);
        assert.equal(cancelled(calls), 1);
      }),
      t.test("so does the time limit", async () => {
        const { send, calls } = background([]);
        const short = { ...ask, timeoutMs: 1500 };
        const reply = await askModel("openai", openaiKey, short, send);
        assert.ok(!reply.ok);
        assert.equal(
          reply.error,
          "GPT-6.2 Sol didn't finish within the time limit.",
        );
        assert.equal(reply.costUsd, null);
        assert.equal(cancelled(calls), 1);
      }),
    ]);
  },
);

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
