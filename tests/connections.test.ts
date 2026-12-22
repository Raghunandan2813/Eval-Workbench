import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { fixture } from "./database";
import { demo, samples } from "../src/lib/demo";
import {
  chatbotModel,
  formatCost,
  graders,
  measures,
  runCost,
  stats,
} from "../src/lib/eval";
import {
  addressProblem,
  guardedLookup,
  isPublicAddress,
  post,
  HttpFailure,
  type HttpClient,
  type HttpReply,
} from "../src/lib/chatbot-http";
import {
  chatbotRequest,
  cleanSettings,
  keyProblem,
  readReply,
  settingsProblem,
  waitText,
  CHATBOT_GRADER,
  PRICE_PATTERN,
  type ChatbotTarget,
} from "../src/lib/connections";
import { parseConnectionForm } from "../src/lib/connection-form";
import { transport, probeChatbot } from "../src/lib/chatbot";
import {
  chatbotPauseKey,
  chatbotTarget,
  connectionList,
  connectionSnapshot,
  createConnection,
  deleteConnection,
  pauseProblem,
  testAllowed,
  updateConnection,
  type ConnectionInput,
} from "../src/lib/db/connections";
import {
  claimableStatuses,
  displayStatus,
  queueStatus,
  statusMode,
} from "../src/lib/db/queue-status";
import { claim, processJob } from "../src/lib/db/queue";
import {
  admitRun,
  storeTable,
  submitRun,
  workspace,
} from "../src/lib/db/store";
import { parseTable } from "../src/lib/table";
import type { Run } from "../src/lib/db/schema";

process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.GROQ_API_KEY = "workspace-groq";
process.env.DAILY_RUN_LIMIT = "50";

const groqKey = "gsk_test-chatbot-key-1234";
const groq: ConnectionInput = {
  name: "Test bot",
  format: "openai",
  url: "https://api.groq.com/openai/v1/chat/completions",
  settings: { model: "llama-3.1-8b-instant", system: "Answer with a label." },
  rpm: 30,
  timeoutMs: 30000,
  key: groqKey,
};

async function database(t: TestContext) {
  const f = await fixture();
  t.after(() => f.pg.close());
  return f;
}
type Conn = Awaited<ReturnType<typeof fixture>>["conn"];
type PG = Awaited<ReturnType<typeof fixture>>["pg"];

async function connection(conn: Conn, owner = "a", input = groq) {
  const created = await createConnection(conn, owner, input);
  assert.ok("id" in created, JSON.stringify(created));
  return created.id;
}

async function chatbotRun(
  conn: Conn,
  id: string,
  connectionId: string,
  extra: Partial<Run> = {},
  owner = "a",
): Promise<Run> {
  const snapshot = await connectionSnapshot(conn, owner, connectionId);
  return {
    ...samples[0],
    id,
    datasetId: demo.id,
    model: chatbotModel(connectionId),
    prompt: "{{input}}",
    grader: "exact",
    mode: "independent",
    providerKeyId: null,
    settings: snapshot ? { connection: snapshot } : null,
    results: [],
    ...extra,
  };
}

// The demo answer for each ticket, so a fake chatbot can be right or wrong.
const labels = new Map(demo.cases.map((c) => [c.input, c.expected!]));
function openaiReply(
  content: unknown,
  usage = { prompt_tokens: 7, completion_tokens: 2 },
): HttpReply {
  return {
    status: 200,
    retryAfter: null,
    body: JSON.stringify({ choices: [{ message: { content } }], usage }),
  };
}
type Sent = {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
};

async function drain(conn: Conn, pg: PG, scope?: "personal") {
  for (let i = 0; i < 30; i++) {
    const job = await claim(conn, 8, undefined, scope);
    if (!job) return;
    await processJob(conn, job);
    // Skip the pacing delay between groups.
    await pg.exec("update runs set due = now() - interval '1 second'");
  }
  throw Error("The run did not finish");
}

async function savedRun(conn: Conn, id: string, owner = "a") {
  const view = await workspace(owner, { section: "runs", id, page: 1 }, conn);
  return view.runs.find((r) => r.id === id)!;
}

test("only public addresses are allowed, in every IPv4 and IPv6 spelling", () => {
  for (const ip of [
    "8.8.8.8",
    "1.1.1.1",
    "104.18.32.7",
    "2606:4700::1111",
    "2a00:1450:4001::200e",
  ])
    assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.2",
    "203.0.113.9",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::a9fe:a9fe",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "ff02::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "not an address",
    "",
  ])
    assert.equal(isPublicAddress(ip), false, ip);
});

test("saved addresses must be public HTTPS addresses without credentials", () => {
  assert.equal(
    addressProblem("https://api.groq.com/openai/v1/chat/completions"),
    null,
  );
  assert.equal(addressProblem("https://bot.example.com:8443/chat?x=1"), null);
  assert.equal(addressProblem("https://[2606:4700::1111]/chat"), null);
  const https = "Use an address that starts with https://.";
  const local =
    "Use a public address. WorkBench runs online, so it can't reach this computer or a private network.";
  assert.equal(addressProblem("http://bot.example.com/chat"), https);
  assert.equal(addressProblem("ftp://bot.example.com/chat"), https);
  assert.equal(
    addressProblem("bot.example.com/chat"),
    "Enter the full address, starting with https://.",
  );
  assert.match(
    addressProblem("https://user:pass@bot.example.com/")!,
    /Remove the user name/,
  );
  for (const address of [
    "https://localhost:3000/chat",
    "https://LOCALHOST./chat",
    "https://app.localhost/chat",
    "https://intranet/chat",
    "https://127.0.0.1/chat",
    "https://2130706433/chat",
    "https://0x7f.1/chat",
    "https://[::1]/chat",
    "https://[::ffff:169.254.169.254]/latest",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/chat",
  ])
    assert.equal(addressProblem(address), local, address);
  assert.equal(
    addressProblem("https://a.co/" + "x".repeat(2040)),
    "Use an address up to 2,048 characters.",
  );
});

test("connection settings are checked with a clear fix for each mistake", () => {
  assert.equal(
    settingsProblem("openai", { model: "llama-3.1-8b-instant" }),
    null,
  );
  assert.match(settingsProblem("openai", {})!, /Enter the model name/);
  assert.match(
    settingsProblem("openai", { model: "llama 3" })!,
    /without spaces/,
  );
  assert.match(
    settingsProblem("openai", { model: "m", system: "x".repeat(4001) })!,
    /4,000/,
  );
  assert.equal(
    settingsProblem("json", { body: '{"message": "{{message}}"}' }),
    null,
  );
  assert.equal(
    settingsProblem("json", {
      body: '{"input": {"text": ["{{message}}"]}, "stream": false}',
      answer: "data.items[0].text",
      header: "x-api-key",
    }),
    null,
  );
  assert.match(settingsProblem("json", {})!, /Enter the request body/);
  assert.match(
    settingsProblem("json", { body: '{"message": {{message}}}' })!,
    /valid JSON/,
  );
  assert.match(
    settingsProblem("json", { body: '"{{message}}"' })!,
    /JSON object/,
  );
  assert.match(
    settingsProblem("json", { body: '{"message": "hi"}' })!,
    /Put \{\{message\}\}/,
  );
  assert.match(
    settingsProblem("json", { body: '{"{{message}}": 1}' })!,
    /Put \{\{message\}\}/,
  );
  assert.match(
    settingsProblem("json", {
      body: '{"m": "{{message}}"}',
      answer: "data..x",
    })!,
    /answer field/,
  );
  assert.match(
    settingsProblem("json", { body: '{"m": "{{message}}"}', answer: "a b" })!,
    /answer field/,
  );
  for (const header of ["Content-Type", "host", "Cookie", "bad header", "x:y"])
    assert.match(
      settingsProblem("json", { body: '{"m": "{{message}}"}', header })!,
      /key header/,
      header,
    );
  assert.equal(keyProblem(groqKey), null);
  assert.ok(keyProblem("has space"));
  assert.ok(keyProblem("x".repeat(4097)));
  assert.ok(keyProblem("line\nbreak"));
  // Only the fields of the chosen format are kept, without blanks.
  assert.deepEqual(
    cleanSettings("openai", {
      model: " m ",
      system: "  ",
      body: "{}",
      header: "h",
    }),
    { model: "m", system: undefined },
  );
  assert.deepEqual(
    cleanSettings("json", {
      model: "m",
      body: " {} ",
      answer: "",
      header: "x-api-key",
    }),
    { body: "{}", answer: undefined, header: "x-api-key" },
  );
});

test("the form is read strictly and the address is stored in one spelling", () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    const all = {
      id: "",
      version: "",
      name: "Test bot",
      format: "openai",
      url: "https://API.Groq.com/openai/v1/chat/completions#docs",
      model: "llama-3.1-8b-instant",
      rpm: "30",
      timeout: "30",
      ...fields,
    };
    for (const [k, v] of Object.entries(all)) data.set(k, v);
    return data;
  };
  const ok = parseConnectionForm(
    form({ key: "  " + groqKey + " ", system: "Be brief." }),
  );
  assert.equal(ok.problem, undefined);
  assert.deepEqual(ok.input, {
    name: "Test bot",
    format: "openai",
    url: "https://api.groq.com/openai/v1/chat/completions",
    settings: { model: "llama-3.1-8b-instant", system: "Be brief." },
    rpm: 30,
    timeoutMs: 30000,
    key: groqKey,
  });
  assert.equal(ok.id, "");
  const accepted = (fields: Record<string, string>) => {
    const parsed = parseConnectionForm(form(fields));
    assert.equal(parsed.problem, undefined);
    return parsed.input;
  };
  // A blank key keeps the saved one; the box removes it.
  assert.equal(accepted({}).key, undefined);
  assert.equal(accepted({ removeKey: "on" }).key, null);
  const refused: Record<string, string>[] = [
    { rpm: "0" },
    { rpm: "601" },
    { rpm: "2.5" },
    { timeout: "4" },
    { timeout: "61" },
    { name: "" },
    { name: "x".repeat(61) },
    { format: "xml" },
    { id: "not-a-uuid" },
    { version: "-1" },
  ];
  for (const bad of refused)
    assert.match(
      parseConnectionForm(form(bad)).problem!,
      /Enter a name up to 60 characters/,
      JSON.stringify(bad),
    );
  assert.match(
    parseConnectionForm(form({ name: "Bad\u0007name" })).problem!,
    /control characters/,
  );
  assert.match(
    parseConnectionForm(form({ system: "a\0b" })).problem!,
    /control characters/,
  );
  assert.match(
    parseConnectionForm(form({ url: "http://bot.example.com" })).problem!,
    /https/,
  );
  assert.match(
    parseConnectionForm(form({ url: "https://192.168.0.10/chat" })).problem!,
    /public address/,
  );
  assert.match(parseConnectionForm(form({ model: "" })).problem!, /model name/);
  assert.match(
    parseConnectionForm(form({ key: "two words" })).problem!,
    /without spaces/,
  );
  const json = accepted({
    format: "json",
    url: "https://bot.example.com/chat",
    body: '{"q": "{{message}}"}',
    answer: "reply",
    header: "x-api-key",
    model: "ignored",
  });
  assert.deepEqual(json.settings, {
    body: '{"q": "{{message}}"}',
    answer: "reply",
    header: "x-api-key",
  });
});

test("request bodies place each message as data and send the key only in its header", () => {
  const target = {
    format: "openai" as const,
    settings: groq.settings,
    key: groqKey,
    timeoutMs: 30000,
  };
  const openai = chatbotRequest(target);
  assert.deepEqual(openai.headers, {
    "content-type": "application/json",
    accept: "application/json, text/plain;q=0.9, */*;q=0.1",
    authorization: "Bearer " + groqKey,
  });
  assert.deepEqual(JSON.parse(openai.body("Where is my parcel?")), {
    model: "llama-3.1-8b-instant",
    messages: [
      { role: "system", content: "Answer with a label." },
      { role: "user", content: "Where is my parcel?" },
    ],
  });
  const plain = chatbotRequest({
    ...target,
    settings: { model: "m" },
    key: null,
  });
  assert.equal(plain.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(plain.body("hi")).messages, [
    { role: "user", content: "hi" },
  ]);
  // Quotes, backslashes, $ patterns and the placeholder itself stay text.
  const tricky = 'He said "hi" \\ $& $1 {{message}}\n';
  const custom = chatbotRequest({
    format: "json",
    settings: {
      body: '{"session": "eval", "input": {"text": "Q: {{message}}", "parts": ["{{message}}", 3, true, null]}}',
      header: "x-api-key",
    },
    key: "abc123",
    timeoutMs: 1000,
  });
  assert.equal(custom.headers["x-api-key"], "abc123");
  assert.equal(custom.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(custom.body(tricky)), {
    session: "eval",
    input: { text: "Q: " + tricky, parts: [tricky, 3, true, null] },
  });
  const bearer = chatbotRequest({
    format: "json",
    settings: { body: '{"m": "{{message}}"}', header: "authorization" },
    key: "abc123",
    timeoutMs: 1000,
  });
  assert.equal(bearer.headers.authorization, "Bearer abc123");
  // A "__proto__" key stays an ordinary field of the body.
  const proto = chatbotRequest({
    format: "json",
    settings: { body: '{"__proto__": {"x": "{{message}}"}}' },
    key: null,
    timeoutMs: 1000,
  });
  assert.equal(JSON.parse(proto.body("m")).__proto__.x, "m");
  assert.equal(({} as Record<string, unknown>).x, undefined);
});

test("answers are read from the configured field and nothing else", () => {
  const openai = { format: "openai" as const, settings: {} };
  assert.deepEqual(
    readReply(
      openai,
      JSON.stringify({
        choices: [{ message: { content: "Billing" } }],
        usage: { prompt_tokens: 12, completion_tokens: 1 },
      }),
    ),
    { answer: "Billing", tokensIn: 12, tokensOut: 1 },
  );
  assert.deepEqual(
    readReply(
      openai,
      JSON.stringify({
        choices: [
          {
            message: {
              content: [
                { type: "text", text: "Bill" },
                { type: "image" },
                { type: "text", text: "ing" },
              ],
            },
          },
        ],
      }),
    ),
    { answer: "Billing", tokensIn: 0, tokensOut: 0 },
  );
  assert.deepEqual(
    readReply(
      openai,
      JSON.stringify({
        choices: [{ message: { content: "x" } }],
        usage: { prompt_tokens: -1, completion_tokens: 3e10 },
      }),
    ),
    { answer: "x", tokensIn: 0, tokensOut: 0 },
  );
  for (const body of [
    "not json",
    "{}",
    '{"choices": []}',
    '{"choices": [{"message": {"content": null}}]}',
    '{"choices": [{"message": {"content": 5}}]}',
  ])
    assert.equal(readReply(openai, body), null, body);
  const json = (answer?: string) => ({
    format: "json" as const,
    settings: { body: "{}", answer },
  });
  assert.deepEqual(readReply(json(), "Plain text answer"), {
    answer: "Plain text answer",
    tokensIn: 0,
    tokensOut: 0,
  });
  const data = JSON.stringify({
    reply: "Shipping",
    data: { items: [{ text: "Account" }], n: 5, ok: true, obj: { a: [1] } },
    list: [["x", "y"]],
  });
  assert.equal(readReply(json("reply"), data)!.answer, "Shipping");
  assert.equal(readReply(json("data.items[0].text"), data)!.answer, "Account");
  assert.equal(readReply(json("data.items.0.text"), data)!.answer, "Account");
  assert.equal(readReply(json("list[0][1]"), data)!.answer, "y");
  assert.equal(readReply(json("data.n"), data)!.answer, "5");
  assert.equal(readReply(json("data.ok"), data)!.answer, "true");
  assert.equal(readReply(json("data.obj"), data)!.answer, '{"a":[1]}');
  for (const path of [
    "missing",
    "data.items[3].text",
    "reply.length",
    "data.constructor",
    "__proto__",
    "data.items.x",
  ])
    assert.equal(readReply(json(path), data), null, path);
  assert.equal(readReply(json("reply"), "not json"), null);
  assert.equal(readReply(json("reply"), '{"reply": null}'), null);
});

// A local server stands in for a chatbot. Only these tests allow loopback.
async function server(t: TestContext, handler: http.RequestListener) {
  const s = http.createServer(handler);
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return "http://127.0.0.1:" + (s.address() as AddressInfo).port;
}
const loopback: HttpClient = {
  protocol: "http:",
  request: http.request as unknown as HttpClient["request"],
  allow: () => true,
  resolve: (() => {}) as unknown as HttpClient["resolve"],
  agent: false,
};
const send = (
  url: string,
  options: Partial<{ timeoutMs: number; maxBytes: number }> = {},
) =>
  post(
    url,
    { "content-type": "application/json", authorization: "Bearer k" },
    '{"m":"hi"}',
    { timeoutMs: 2000, client: loopback, ...options },
  );
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpFailure);
    return error.kind;
  }
  assert.fail("expected a failure");
}

test("the HTTP client caps reply size, time and encoding and never follows redirects", async (t) => {
  const seen: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const base = await server(t, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body });
      const path = req.url!;
      if (path === "/ok") res.end('{"reply":"hello"}');
      else if (path === "/gzip") {
        res.setHeader("content-encoding", "gzip");
        res.end(gzipSync("zipped answer"));
      } else if (path === "/br") {
        res.setHeader("content-encoding", "br");
        res.end(brotliCompressSync("brotli answer"));
      } else if (path === "/bomb") {
        res.setHeader("content-encoding", "gzip");
        res.end(gzipSync(Buffer.alloc(5_000_000, 97)));
      } else if (path === "/declared") {
        res.setHeader("content-length", "2000000");
        res.write("partial");
      } else if (path === "/stream") {
        for (let i = 0; i < 40; i++) res.write(Buffer.alloc(64 * 1024, 98));
        res.end();
      } else if (path === "/zstd") {
        res.setHeader("content-encoding", "zstd");
        res.end("x");
      } else if (path === "/redirect") {
        res.statusCode = 302;
        res.setHeader("location", "http://169.254.169.254/");
        res.end("moved");
      } else if (path === "/limited") {
        res.statusCode = 429;
        res.setHeader("retry-after", "17");
        res.end("secret details");
      } else if (path === "/cut") {
        res.setHeader("content-length", "100");
        res.write("only part");
        setTimeout(() => res.socket?.destroy(), 20);
      }
      // "/slow" never answers.
    });
  });
  const ok = await send(base + "/ok");
  assert.deepEqual(ok, {
    status: 200,
    retryAfter: null,
    body: '{"reply":"hello"}',
  });
  assert.equal(seen[0].body, '{"m":"hi"}');
  assert.equal(seen[0].headers.authorization, "Bearer k");
  assert.equal(seen[0].headers["content-length"], "10");
  assert.equal(seen[0].headers["user-agent"], "WorkBench-Evaluator/1.0");
  assert.equal((await send(base + "/gzip")).body, "zipped answer");
  assert.equal((await send(base + "/br")).body, "brotli answer");
  assert.equal(await failure(send(base + "/bomb")), "too_large");
  assert.equal(await failure(send(base + "/declared")), "too_large");
  assert.equal(await failure(send(base + "/stream")), "too_large");
  assert.equal(
    (await send(base + "/stream", { maxBytes: 3_000_000 })).body.length,
    40 * 64 * 1024,
  );
  assert.equal(await failure(send(base + "/zstd")), "unreadable");
  assert.equal(await failure(send(base + "/cut")), "network");
  // Error replies are returned without reading their body.
  assert.deepEqual(await send(base + "/redirect"), {
    status: 302,
    retryAfter: null,
    body: "",
  });
  assert.deepEqual(await send(base + "/limited"), {
    status: 429,
    retryAfter: "17",
    body: "",
  });
  const started = Date.now();
  assert.equal(
    await failure(send(base + "/slow", { timeoutMs: 300 })),
    "timeout",
  );
  assert.ok(Date.now() - started < 2000);
  // Nothing listens on a closed port.
  const closed = http.createServer();
  await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
  const port = (closed.address() as AddressInfo).port;
  await new Promise((done) => closed.close(done));
  assert.equal(
    await failure(send("http://127.0.0.1:" + port + "/")),
    "network",
  );
});

test("every request refuses private targets, including names that resolve inward", async () => {
  const body = { timeoutMs: 3000 };
  // The real client: literal addresses, other schemes and loopback names.
  for (const url of [
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://169.254.169.254/latest",
    "http://example.com/",
    "https://user:pw@example.com/",
    "not a url",
  ])
    assert.equal(await failure(post(url, {}, "{}", body)), "blocked", url);
  assert.equal(
    await failure(post("https://localhost:9/", {}, "{}", body)),
    "blocked",
  );
  // The lookup refuses a name if any of its addresses is private.
  const resolver = (addresses: { address: string; family: number }[]) =>
    ((_: string, _o: unknown, done: (e: Error | null, a: unknown) => void) =>
      done(null, addresses)) as unknown as HttpClient["resolve"];
  const check = (
    addresses: { address: string; family: number }[],
    all: boolean,
  ) =>
    new Promise<unknown>((resolve) =>
      guardedLookup(isPublicAddress, resolver(addresses))(
        "bot.example.com",
        { all },
        (error, address, family) =>
          resolve(error ? (error as HttpFailure).kind : { address, family }),
      ),
    );
  const mixed = [
    { address: "8.8.8.8", family: 4 },
    { address: "10.0.0.1", family: 4 },
  ];
  assert.equal(await check(mixed, true), "blocked");
  assert.equal(await check(mixed, false), "blocked");
  assert.equal(await check([], false), "blocked");
  const both = [
    { address: "8.8.8.8", family: 4 },
    { address: "2606:4700::1111", family: 6 },
  ];
  assert.deepEqual(await check(both, true), {
    address: both,
    family: undefined,
  });
  assert.deepEqual(await check(both, false), { address: "8.8.8.8", family: 4 });
  const failed = await new Promise<unknown>((resolve) =>
    guardedLookup(isPublicAddress, ((
      _: string,
      _o: unknown,
      done: (e: Error | null) => void,
    ) =>
      done(
        Object.assign(Error("x"), { code: "ENOTFOUND" }),
      )) as unknown as HttpClient["resolve"])("missing.example", {}, (error) =>
      resolve((error as NodeJS.ErrnoException).code),
    ),
  );
  assert.equal(failed, "ENOTFOUND");
});

test("worker status names keep chatbot jobs away from workers without connection support", () => {
  const run = {
    model: chatbotModel("4f9c1c55-1b8a-4d43-9f0e-5c3c7f2f0a11"),
    providerKeyId: null,
    status: "running",
    mode: "independent" as const,
  };
  assert.equal(queueStatus(run, "queued"), "chatbot:queued");
  assert.equal(queueStatus(run, "retrying"), "chatbot:retrying");
  assert.equal(queueStatus(run, "completed"), "completed");
  assert.equal(queueStatus(run, "failed"), "failed");
  assert.equal(
    queueStatus({ ...run, mode: "large" }, "running"),
    "chatbot:running",
  );
  for (const state of ["queued", "running", "retrying"]) {
    assert.ok(claimableStatuses.includes("chatbot:" + state));
    assert.equal(displayStatus("chatbot:" + state), state);
    assert.equal(statusMode("chatbot:" + state), "independent");
  }
  // Older states are unchanged.
  assert.equal(displayStatus("decision:large:running"), "running");
  assert.equal(statusMode("grouped:queued"), "grouped");
});

test("connections are private, encrypted, unique per owner and limited to 20", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn);
  const [row] = (
    await pg.query<{
      sealed: string;
      hint: string;
      settings: unknown;
      version: number;
    }>("select sealed, hint, settings, version from connections")
  ).rows;
  assert.ok(
    row.sealed &&
      !row.sealed.includes(groqKey) &&
      !Buffer.from(row.sealed, "base64").toString("latin1").includes(groqKey),
  );
  assert.equal(row.hint, "1234");
  assert.equal(row.version, 1);
  const [view] = await connectionList(conn, "a");
  assert.equal(view.id, id);
  assert.equal(view.hasKey, true);
  assert.equal(view.hint, "1234");
  assert.deepEqual(view.settings, groq.settings);
  assert.ok(!JSON.stringify(view).includes(groqKey) && !("sealed" in view));
  const target = await chatbotTarget(conn, "a", id);
  assert.ok(typeof target !== "string");
  assert.equal(target.key, groqKey);
  // Other owners can't see, use, change or delete it, but can reuse the name.
  assert.deepEqual(await connectionList(conn, "b"), []);
  assert.match(String(await chatbotTarget(conn, "b", id)), /deleted/);
  assert.equal(await connectionSnapshot(conn, "b", id), null);
  assert.match(
    String(await updateConnection(conn, "b", id, 1, groq)),
    /deleted/,
  );
  assert.equal(await deleteConnection(conn, "b", id), false);
  await connection(conn, "b");
  assert.deepEqual(await createConnection(conn, "a", groq), {
    problem:
      'You already have a connection named "Test bot". Choose another name.',
  });
  // A short key shows no hint, and a chatbot can need no key at all.
  const short = await connection(conn, "a", {
    ...groq,
    name: "Short",
    key: "abc",
  });
  const open = await connection(conn, "a", {
    ...groq,
    name: "Open",
    key: undefined,
  });
  const listed = await connectionList(conn, "a");
  assert.deepEqual(
    listed.map((c) => [c.name, c.hasKey, c.hint]),
    [
      ["Test bot", true, "1234"],
      ["Short", true, null],
      ["Open", false, null],
    ],
  );
  assert.equal(
    ((await chatbotTarget(conn, "a", short)) as ChatbotTarget).key,
    "abc",
  );
  assert.equal(
    ((await chatbotTarget(conn, "a", open)) as ChatbotTarget).key,
    null,
  );
  for (let i = 3; i < 20; i++)
    await connection(conn, "a", { ...groq, name: "Bot " + i });
  assert.deepEqual(
    await createConnection(conn, "a", { ...groq, name: "One too many" }),
    {
      problem: "You can save up to 20 connections. Delete one to add another.",
    },
  );
  assert.equal((await connectionList(conn, "a")).length, 20);
  assert.equal(await deleteConnection(conn, "a", open), true);
  assert.equal(await deleteConnection(conn, "a", open), false);
  await connection(conn, "a", { ...groq, name: "Now there is room" });
});

test("edits keep a key bound to its address and stop unfinished runs only when requests change", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn);
  const version = async () =>
    (await connectionSnapshot(conn, "a", id))!.version;
  // Renaming keeps the version, so running runs carry on.
  assert.equal(
    await updateConnection(conn, "a", id, 1, {
      ...groq,
      name: "Renamed",
      key: undefined,
    }),
    null,
  );
  assert.equal(await version(), 1);
  assert.equal(
    ((await chatbotTarget(conn, "a", id, 1)) as ChatbotTarget).key,
    groqKey,
  );
  // A stale tab can't overwrite newer settings.
  assert.equal(
    await updateConnection(conn, "a", id, 1, {
      ...groq,
      settings: { model: "other", system: "Answer with a label." },
      key: undefined,
    }),
    null,
  );
  assert.equal(await version(), 2);
  assert.equal(
    await updateConnection(conn, "a", id, 1, { ...groq, key: undefined }),
    "This connection changed in another tab. Refresh the page and try again.",
  );
  assert.match(
    String(await chatbotTarget(conn, "a", id, 1)),
    /changed after the run started/,
  );
  // Same settings in another key order are not a change.
  assert.equal(
    await updateConnection(conn, "a", id, 2, {
      ...groq,
      settings: { system: "Answer with a label.", model: "other" },
      key: undefined,
    }),
    null,
  );
  assert.equal(await version(), 2);
  // A new address needs the key again, so a saved key never moves.
  const moved = { ...groq, url: "https://bot.example.com/v1/chat/completions" };
  assert.equal(
    await updateConnection(conn, "a", id, 2, { ...moved, key: undefined }),
    "Enter the key again to use it with the new address, or remove the saved key.",
  );
  assert.equal(
    await updateConnection(conn, "a", id, 2, {
      ...moved,
      key: "new-key-for-bot-5678",
    }),
    null,
  );
  const target = (await chatbotTarget(conn, "a", id, 3)) as ChatbotTarget;
  assert.equal(target.key, "new-key-for-bot-5678");
  assert.equal(target.url, moved.url);
  // Removing the key, then moving without one, is allowed.
  assert.equal(
    await updateConnection(conn, "a", id, 3, { ...moved, key: null }),
    null,
  );
  assert.equal(
    await updateConnection(conn, "a", id, 4, { ...groq, key: undefined }),
    null,
  );
  assert.equal(
    ((await chatbotTarget(conn, "a", id, 5)) as ChatbotTarget).key,
    null,
  );
  for (const change of [
    { rpm: 10 },
    { timeoutMs: 5000 },
    { format: "json" as const, settings: { body: '{"m": "{{message}}"}' } },
    { key: "another-key-0000" },
  ]) {
    const before = await version();
    assert.equal(
      await updateConnection(conn, "a", id, before, {
        ...groq,
        key: undefined,
        ...change,
      }),
      null,
    );
    assert.equal(await version(), before + 1, JSON.stringify(change));
  }
  // Changing the address in the database makes the key unreadable.
  await pg.exec("update connections set url = 'https://attacker.example/'");
  assert.equal(
    await chatbotTarget(conn, "a", id),
    "The saved chatbot key could not be read. Enter the key again in Connections.",
  );
  // Without the encryption secret, keys can't be saved but keyless chatbots can.
  const secret = process.env.PROVIDER_KEY_ENCRYPTION_KEY;
  delete process.env.PROVIDER_KEY_ENCRYPTION_KEY;
  try {
    assert.match(
      JSON.stringify(
        await createConnection(conn, "a", { ...groq, name: "No secret" }),
      ),
      /Key storage is unavailable/,
    );
    assert.ok(
      "id" in
        (await createConnection(conn, "a", {
          ...groq,
          name: "No key",
          key: undefined,
        })),
    );
  } finally {
    process.env.PROVIDER_KEY_ENCRYPTION_KEY = secret;
  }
});

test("a chatbot run is admitted only with the owner's current connection version", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn);
  const counters = async () =>
    (
      await pg.query<{ n: number }>(
        "select count(*)::int as n from usage_limits",
      )
    ).rows[0].n;
  const changed =
    "That chatbot connection changed or was deleted. Refresh and choose it again.";
  const stale = await chatbotRun(conn, "r-stale", id);
  await updateConnection(conn, "a", id, 1, {
    ...groq,
    settings: { model: "other" },
    key: undefined,
  });
  assert.equal(await admitRun("a", stale, conn), changed);
  const bOwn = await connection(conn, "b");
  assert.equal(
    await admitRun("a", await chatbotRun(conn, "r-other", bOwn, {}, "b"), conn),
    changed,
  );
  assert.equal(await counters(), 0);
  assert.equal((await pg.query("select id from runs")).rows.length, 0);
  // The file-only demo has no connections.
  assert.equal(
    await submitRun("local", await chatbotRun(conn, "r-local", id), null),
    "Chatbot connections require a private account.",
  );
  const run = await chatbotRun(conn, "r-chat", id);
  assert.equal(await admitRun("a", run, conn), null);
  const [saved] = (
    await pg.query<{
      status: string;
      settings: unknown;
      provider_key_id: string | null;
    }>("select status, settings, provider_key_id from runs")
  ).rows;
  assert.equal(saved.status, "chatbot:queued");
  assert.equal(saved.provider_key_id, null);
  assert.deepEqual(saved.settings, {
    connection: { id, version: 2, name: "Test bot", rpm: 30, timeoutMs: 30000 },
  });
  // A retried form is the same run; a deleted connection refuses new runs.
  assert.equal(await admitRun("a", run, conn), null);
  assert.equal((await pg.query("select id from runs")).rows.length, 1);
  await deleteConnection(conn, "a", id);
  assert.equal(await admitRun("a", { ...run, id: "r-gone" }, conn), changed);
});

test("a chatbot run sends each row through the connection, grades the replies and keeps its pace", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn, "a", { ...groq, rpm: 12 });
  const run = await chatbotRun(conn, "r-chat", id);
  assert.equal(await admitRun("a", run, conn), null);
  // A workspace job a personal worker must leave alone.
  assert.equal(
    await admitRun(
      "a",
      {
        ...samples[0],
        id: "r-workspace",
        prompt: "{{input}}",
        providerKeyId: null,
        results: [],
      },
      conn,
    ),
    null,
  );
  const sent: Sent[] = [];
  t.mock.method(
    transport,
    "post",
    async (
      url: string,
      headers: Record<string, string>,
      body: string,
      options: { timeoutMs: number },
    ) => {
      sent.push({ url, headers, body, timeoutMs: options.timeoutMs });
      const ticket = JSON.parse(body).messages.at(-1).content;
      // Wrong on every fifth ticket.
      const index = demo.cases.findIndex((c) => c.input === ticket);
      return openaiReply(index % 5 === 0 ? "Unknown" : labels.get(ticket));
    },
  );
  const first = await claim(conn, 8, undefined, "personal");
  assert.ok(first);
  assert.equal(first.run.id, "r-chat");
  assert.equal(first.work.length, 8);
  assert.deepEqual(first.sizes, Array(8).fill(1));
  assert.equal(first.leaseSeconds, 90);
  assert.equal(first.pacingMs, 40000);
  assert.ok(await processJob(conn, first));
  await pg.exec("update runs set due = now() - interval '1 second'");
  // Only 4 of this minute's 12 messages remain.
  const second = await claim(conn, 8, undefined, "personal");
  assert.equal(second!.work.length, 4);
  assert.ok(await processJob(conn, second!));
  await pg.exec("update runs set due = now() - interval '1 second'");
  assert.equal(await claim(conn, 8, undefined, "personal"), null);
  const [minute] = (
    await pg.query<{ key: string; used: number }>(
      "select key, used from usage_limits where key like 'rpm:%'",
    )
  ).rows;
  assert.match(minute.key, new RegExp("^rpm:chatbot:" + id + ":\\d+$"));
  assert.equal(minute.used, 12);
  // Next minute.
  await pg.exec("delete from usage_limits where key like 'rpm:%'");
  await drain(conn, pg, "personal");
  assert.equal(sent.length, 20);
  assert.ok(
    sent.every(
      (s) =>
        s.url === groq.url &&
        s.headers.authorization === "Bearer " + groqKey &&
        s.timeoutMs === 30000,
    ),
  );
  assert.deepEqual(
    sent.map((s) => JSON.parse(s.body).messages.at(-1).content).sort(),
    demo.cases.map((c) => c.input).sort(),
  );
  assert.ok(
    sent.every(
      (s) => JSON.parse(s.body).messages[0].content === "Answer with a label.",
    ),
  );
  const saved = await savedRun(conn, "r-chat");
  assert.equal(saved.status, "completed");
  assert.equal(saved.mode, "independent");
  assert.deepEqual(saved.settings?.connection?.name, "Test bot");
  const s = stats(saved);
  assert.equal(s.completed, 20);
  assert.equal(s.passed, 16);
  assert.equal(s.errors, 0);
  assert.equal(s.tokens, 20 * 9);
  // The personal worker never touched the workspace job.
  const [workspaceJob] = (
    await pg.query<{ status: string }>(
      "select status from runs where id = 'r-workspace'",
    )
  ).rows;
  assert.equal(workspaceJob.status, "queued");
  // Other runs keep their shape in the history.
  const view = await workspace("a", { section: "runs", page: 1 }, conn);
  assert.equal(
    "settings" in view.runs.find((r) => r.id === "r-workspace")!,
    false,
  );
  assert.equal(
    view.runs.find((r) => r.id === "r-chat")!.settings?.connection?.id,
    id,
  );
});

test("chatbot problems stop, retry or mark one row, and an error reply is never saved", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn, "a", { ...groq, rpm: 600 });
  const reply: { current: () => HttpReply | Promise<HttpReply> } = {
    current: () => openaiReply("Billing"),
  };
  t.mock.method(transport, "post", async () => reply.current());
  const errors = async (runId: string) =>
    (
      await pg.query<{ error: string | null }>(
        "select error from results where run_id = $1",
        [runId],
      )
    ).rows.map((r) => r.error);
  const status = async (runId: string) =>
    (
      await pg.query<{ status: string }>(
        "select status from runs where id = $1",
        [runId],
      )
    ).rows[0].status;
  async function start(runId: string) {
    assert.equal(
      await admitRun("a", await chatbotRun(conn, runId, id), conn),
      null,
    );
    const job = await claim(conn, 4);
    assert.equal(job?.run.id, runId);
    return job!;
  }
  // A rejected key stops the run. Its reply could repeat the key.
  reply.current = () => ({
    status: 401,
    retryAfter: null,
    body: "invalid key " + groqKey,
  });
  assert.ok(await processJob(conn, await start("r-401")));
  assert.equal(await status("r-401"), "failed");
  assert.deepEqual(
    await errors("r-401"),
    Array(4).fill(
      "The chatbot rejected the key (HTTP 401). Check the key in Connections.",
    ),
  );
  // A rate limit pauses the connection and retries the same rows.
  reply.current = () => ({ status: 429, retryAfter: "40", body: "" });
  assert.ok(await processJob(conn, await start("r-429")));
  assert.equal(await status("r-429"), "chatbot:retrying");
  assert.deepEqual(await errors("r-429"), []);
  const [pause] = (
    await pg.query<{ key: string }>(
      "select key from usage_limits where key like '%resume%'",
    )
  ).rows;
  assert.equal(pause.key, "chatbot:resume:chatbot:" + id);
  await pg.exec("update runs set due = now() - interval '1 second'");
  assert.equal(await claim(conn, 4), null);
  await pg.exec(
    "delete from usage_limits where key like '%resume%'; update runs set status = 'failed' where id = 'r-429'",
  );
  // A refused message marks only its row; the run continues.
  reply.current = () => ({ status: 400, retryAfter: null, body: "" });
  assert.ok(await processJob(conn, await start("r-400")));
  assert.equal(await status("r-400"), "chatbot:running");
  assert.deepEqual(
    await errors("r-400"),
    Array(4).fill("The chatbot refused this message (HTTP 400)."),
  );
  await pg.exec("update runs set status = 'failed' where id = 'r-400'");
  // A server error or timeout is retried; an unreadable reply is saved as an error.
  reply.current = () => ({ status: 502, retryAfter: null, body: "" });
  assert.ok(await processJob(conn, await start("r-502")));
  assert.equal(await status("r-502"), "chatbot:retrying");
  await pg.exec("update runs set status = 'failed' where id = 'r-502'");
  reply.current = () => Promise.reject(new HttpFailure("timeout"));
  assert.ok(await processJob(conn, await start("r-slow")));
  assert.equal(await status("r-slow"), "chatbot:retrying");
  await pg.exec("update runs set status = 'failed' where id = 'r-slow'");
  reply.current = () => ({
    status: 200,
    retryAfter: null,
    body: "<html>not json</html>",
  });
  assert.ok(await processJob(conn, await start("r-html")));
  assert.deepEqual(
    await errors("r-html"),
    Array(4).fill(
      "The chatbot's reply has no answer at choices[0].message.content.",
    ),
  );
  await pg.exec("update runs set status = 'failed' where id = 'r-html'");
  reply.current = () => Promise.reject(new HttpFailure("blocked"));
  assert.ok(await processJob(conn, await start("r-blocked")));
  assert.equal(await status("r-blocked"), "failed");
  assert.deepEqual(
    await errors("r-blocked"),
    Array(4).fill(
      "This address points to a private network. Use a public HTTPS address.",
    ),
  );
  // Changing the connection stops unfinished runs before any message.
  reply.current = () => openaiReply("Billing");
  const job = await start("r-edited");
  await updateConnection(conn, "a", id, 1, {
    ...groq,
    rpm: 600,
    settings: { model: "other" },
    key: undefined,
  });
  const calls = (
    transport.post as unknown as { mock: { callCount(): number } }
  ).mock.callCount();
  assert.ok(await processJob(conn, job));
  assert.equal(
    (
      transport.post as unknown as { mock: { callCount(): number } }
    ).mock.callCount(),
    calls,
  );
  assert.equal(await status("r-edited"), "failed");
  assert.deepEqual(
    await errors("r-edited"),
    Array(4).fill(
      "This connection changed after the run started. Start a new run to use the new settings.",
    ),
  );
  // Deleting it stops runs too, and finished runs keep their name.
  const fresh = await chatbotRun(conn, "r-deleted", id);
  assert.equal(await admitRun("a", fresh, conn), null);
  const last = await claim(conn, 4);
  await deleteConnection(conn, "a", id);
  assert.ok(await processJob(conn, last!));
  assert.equal(await status("r-deleted"), "failed");
  assert.match((await errors("r-deleted"))[0]!, /was deleted/);
  assert.equal(
    (await savedRun(conn, "r-401")).settings?.connection?.name,
    "Test bot",
  );
  const all = (
    await pg.query<{ output: string; error: string | null }>(
      "select output, error from results",
    )
  ).rows;
  assert.ok(
    all.every(
      (r) => !String(r.error).includes(groqKey) && !r.output.includes(groqKey),
    ),
  );
});

test("multi-column rows fill the message, and any correct answer passes", async (t) => {
  const { conn, pg } = await database(t);
  const table = parseTable(
    "orders.csv",
    [
      "question,order,expected,expected_2",
      "Where is it?,A-1,On the way,Shipped",
      "Refund?,B-2,Yes,Approved",
    ].join("\n"),
  );
  assert.ok(
    await storeTable(
      "a",
      { id: "d-orders", name: "Orders", createdAt: "2026-12-22" },
      { columns: table.columns!, rows: table.rows },
      conn,
    ),
  );
  const id = await connection(conn, "a", {
    name: "Shop bot",
    format: "json",
    url: "https://bot.example.com/chat",
    settings: { body: '{"text": "{{message}}"}', answer: "reply.text" },
    rpm: 60,
    timeoutMs: 10000,
  });
  const messages: string[] = [];
  t.mock.method(
    transport,
    "post",
    async (_: string, headers: Record<string, string>, body: string) => {
      assert.equal(headers.authorization, undefined);
      const text: string = JSON.parse(body).text;
      messages.push(text);
      return {
        status: 200,
        retryAfter: null,
        body: JSON.stringify({
          reply: { text: text.includes("A-1") ? "shipped" : "No" },
        }),
      };
    },
  );
  const run = await chatbotRun(conn, "r-orders", id, {
    datasetId: "d-orders",
    prompt: "Order {{order}}: {{question}}",
    grader: "exact",
  });
  assert.equal(await admitRun("a", run, conn), null);
  await drain(conn, pg);
  assert.deepEqual(messages.sort(), [
    "Order A-1: Where is it?",
    "Order B-2: Refund?",
  ]);
  const saved = await savedRun(conn, "r-orders");
  assert.equal(saved.status, "completed");
  assert.equal(stats(saved).passed, 1);
  assert.equal(saved.results.find((r) => r.output === "shipped")?.passed, true);
  // A message must still use the dataset's columns.
  assert.equal(
    await admitRun("a", { ...run, id: "r-bad", prompt: "No columns" }, conn),
    "Include at least one of {{question}} or {{order}} in your prompt.",
  );
});

test("the Test button sends one message with the saved settings and is rate limited", async (t) => {
  const { conn } = await database(t);
  const id = await connection(conn);
  t.mock.method(
    transport,
    "post",
    async (_: string, headers: Record<string, string>, body: string) => {
      assert.equal(headers.authorization, "Bearer " + groqKey);
      return openaiReply(
        "Hello! I can help with orders. " +
          JSON.parse(body).messages.at(-1).content.length,
      );
    },
  );
  const target = (await chatbotTarget(conn, "a", id)) as ChatbotTarget;
  const reply = await probeChatbot(target, "Hi there");
  assert.ok("answer" in reply);
  assert.equal(reply.answer, "Hello! I can help with orders. 8");
  const broken = await probeChatbot(
    { ...target, format: "json", settings: { body: "{not json" } },
    "Hi",
  );
  assert.deepEqual(broken, {
    failure: {
      error:
        "This connection's request body is invalid. Fix it in Connections.",
    },
    latency: 0,
  });
  for (let i = 0; i < 10; i++) assert.equal(await testAllowed(conn, "a"), true);
  assert.equal(await testAllowed(conn, "a"), false);
  assert.equal(await testAllowed(conn, "b"), true);
});

test("a wait is described in plain words", () => {
  for (const [seconds, text] of [
    [0, "1 second"],
    [1, "1 second"],
    [45, "45 seconds"],
    [301, "about 5 minutes"],
    [3299, "about 55 minutes"],
    [3300, "about 1 hour"],
    [18_000, "about 5 hours"],
    [129_600, "about 36 hours"],
    [129_601, "about 2 days"],
    [30 * 86_400, "about 30 days"],
  ] as const)
    assert.equal(waitText(seconds), text, String(seconds));
});

test("a rate limit reply says how long the chatbot asked to wait", async (t) => {
  const reply: { current: () => HttpReply } = {
    current: () => ({ status: 429, retryAfter: "17", body: "" }),
  };
  t.mock.method(transport, "post", async () => reply.current());
  const target: ChatbotTarget = {
    format: "openai",
    url: groq.url,
    settings: { model: "openai/gpt-oss-20b" },
    key: groqKey,
    timeoutMs: 30000,
  };
  async function refusal() {
    const sent = await probeChatbot(target, "Hi");
    assert.ok("failure" in sent);
    return sent.failure;
  }
  // A short wait is retried. Its message is saved only if retries run out.
  assert.deepEqual(await refusal(), {
    error:
      "The chatbot's rate limit was reached (HTTP 429). Lower its messages per minute in Connections, or check whether its daily limit is used up.",
    retryAfterSeconds: 17,
  });
  // A used-up daily limit asks for hours: the run stops and says how long.
  reply.current = () => ({ status: 429, retryAfter: "18000", body: "" });
  assert.deepEqual(await refusal(), {
    error:
      "The chatbot's rate limit was reached (HTTP 429). It asked WorkBench to wait about 5 hours. Try again after that, or raise the chatbot's limit.",
    stopRun: true,
    retryAfterSeconds: 18000,
  });
  // An HTTP date works too.
  reply.current = () => ({
    status: 503,
    retryAfter: new Date(Date.now() + 2 * 3_600_000).toUTCString(),
    body: "",
  });
  const unavailable = await refusal();
  assert.equal(
    unavailable.error,
    "The chatbot is temporarily unavailable (HTTP 503). It asked WorkBench to wait about 2 hours. Try again after that.",
  );
  assert.equal(unavailable.stopRun, true);
  // The message keeps the chatbot's wait; the pause lasts at most a day.
  reply.current = () => ({
    status: 429,
    retryAfter: String(3 * 86_400),
    body: "",
  });
  const days = await refusal();
  assert.match(days.error!, / wait about 3 days\. /);
  assert.equal(days.retryAfterSeconds, 86_400);
  // Without the header: a short default wait, retried.
  reply.current = () => ({ status: 503, retryAfter: null, body: "" });
  assert.deepEqual(await refusal(), {
    error: "The chatbot is temporarily unavailable (HTTP 503).",
    retryAfterSeconds: 10,
  });
});

test("a chatbot that asks to wait for hours stops the run and refuses new runs until the connection changes", async (t) => {
  const { conn, pg } = await database(t);
  const id = await connection(conn, "a", { ...groq, rpm: 600 });
  const reply: { current: () => HttpReply } = {
    current: () => ({ status: 429, retryAfter: "18000", body: "" }),
  };
  t.mock.method(transport, "post", async () => reply.current());
  assert.equal(await pauseProblem(conn, id), null);
  assert.equal(
    await admitRun("a", await chatbotRun(conn, "r-daily", id), conn),
    null,
  );
  const job = await claim(conn, 4);
  assert.equal(job?.run.id, "r-daily");
  assert.ok(await processJob(conn, job!));
  // The run stops at once instead of retrying for hours.
  const stopped = await savedRun(conn, "r-daily");
  assert.equal(stopped.status, "failed");
  assert.deepEqual(
    stopped.results.map((r) => r.error),
    Array(4).fill(
      "The chatbot's rate limit was reached (HTTP 429). It asked WorkBench to wait about 5 hours. Try again after that, or raise the chatbot's limit.",
    ),
  );
  // The worker's pause and the launch check use the same key and clock.
  const [pause] = (
    await pg.query<{ key: string }>(
      "select key from usage_limits where key like '%resume%'",
    )
  ).rows;
  assert.equal(pause.key, chatbotPauseKey(id));
  assert.equal(
    await pauseProblem(conn, id),
    "This chatbot asked WorkBench to wait about 5 hours before sending more messages. Start the run after that, or edit the connection, for example to use another model or key.",
  );
  // A new name changes no request, so the pause stays.
  const renamed = { ...groq, rpm: 600, name: "Renamed bot", key: undefined };
  assert.equal(await updateConnection(conn, "a", id, 1, renamed), null);
  assert.match((await pauseProblem(conn, id))!, /about 5 hours/);
  // Another model is a new request: the pause ends, and a run starts at once.
  assert.equal(
    await updateConnection(conn, "a", id, 1, {
      ...renamed,
      settings: { ...groq.settings, model: "openai/gpt-oss-120b" },
    }),
    null,
  );
  assert.equal(await pauseProblem(conn, id), null);
  reply.current = () => openaiReply("Billing");
  assert.equal(
    await admitRun("a", await chatbotRun(conn, "r-next", id), conn),
    null,
  );
  assert.equal((await claim(conn, 4))?.run.id, "r-next");
  // A short pause from a per-minute limit never blocks a launch.
  await pg.exec(
    "update runs set status = 'failed', lease = null where id = 'r-next'; delete from usage_limits",
  );
  reply.current = () => ({ status: 429, retryAfter: "40", body: "" });
  assert.equal(
    await admitRun("a", await chatbotRun(conn, "r-minute", id), conn),
    null,
  );
  const minute = await claim(conn, 4);
  assert.equal(minute?.run.id, "r-minute");
  assert.ok(await processJob(conn, minute!));
  const [{ status }] = (
    await pg.query<{ status: string }>(
      "select status from runs where id = 'r-minute'",
    )
  ).rows;
  assert.equal(status, "chatbot:retrying");
  assert.equal(await pauseProblem(conn, id), null);
});

test("chatbot runs start with Contains, which passes answers given as sentences", async (t) => {
  const { conn, pg } = await database(t);
  assert.equal(CHATBOT_GRADER, "contains");
  assert.ok(CHATBOT_GRADER in graders);
  const id = await connection(conn, "a", { ...groq, rpm: 600 });
  // Right answers written as sentences with markdown, as chatbots often do.
  t.mock.method(
    transport,
    "post",
    async (_: string, _h: Record<string, string>, body: string) => {
      const ticket: string = JSON.parse(body).messages.at(-1).content;
      return openaiReply(`This ticket is about **${labels.get(ticket)}**.`);
    },
  );
  for (const [runId, grader] of [
    ["r-contains", CHATBOT_GRADER],
    ["r-exact", "exact"],
  ] as const) {
    assert.equal(
      await admitRun("a", await chatbotRun(conn, runId, id, { grader }), conn),
      null,
    );
    await drain(conn, pg);
  }
  const contains = stats(await savedRun(conn, "r-contains"));
  const exact = stats(await savedRun(conn, "r-exact"));
  assert.ok(contains.completed > 0);
  assert.equal(contains.errors, 0);
  assert.equal(contains.passed, contains.completed);
  assert.equal(exact.completed, contains.completed);
  assert.equal(exact.passed, 0);
});

test("prices are optional, never reach the chatbot and never stop a run", () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    const all = {
      id: "",
      version: "",
      name: "Test bot",
      format: "openai",
      url: "https://api.groq.com/openai/v1/chat/completions",
      model: "llama-3.1-8b-instant",
      rpm: "30",
      timeout: "30",
      ...fields,
    };
    for (const [k, v] of Object.entries(all)) data.set(k, v);
    return data;
  };
  const settings = (fields: Record<string, string>) => {
    const parsed = parseConnectionForm(form(fields));
    assert.equal(parsed.problem, undefined, JSON.stringify(fields));
    return parsed.input!.settings;
  };
  assert.deepEqual(settings({ priceIn: "0.05", priceOut: " 0.08 " }), {
    model: "llama-3.1-8b-instant",
    system: undefined,
    priceIn: 0.05,
    priceOut: 0.08,
  });
  // Blank prices aren't saved, so older connections keep their shape.
  assert.deepEqual(settings({ priceIn: "", priceOut: "  " }), {
    model: "llama-3.1-8b-instant",
    system: undefined,
  });
  assert.deepEqual(settings({ priceIn: "0", priceOut: "1000" }), {
    model: "llama-3.1-8b-instant",
    system: undefined,
    priceIn: 0,
    priceOut: 1000,
  });
  // The price boxes check the same spelling before sending, compiled the
  // way browsers compile a pattern attribute.
  const browser = new RegExp(`^(?:${PRICE_PATTERN})$`, "v");
  for (const [typed, price] of [
    ["2.500000", 2.5],
    [".05", 0.05],
    ["5.", 5],
    ["0005", 5],
    ["0.000001", 0.000001],
    ["999.999999", 999.999999],
    ["\u00a00.5\t", 0.5],
  ] as const) {
    assert.ok(browser.test(typed), typed);
    assert.equal(settings({ priceOut: typed }).priceOut, price, typed);
    // The edit form shows the saved price, and it can be saved again.
    assert.ok(browser.test(String(price)), String(price));
  }
  // Only the top price is left to the server.
  const tooHigh = ["1000.01", "1000.000001", "10000", "1".repeat(400)];
  const badSpelling = [
    "-1",
    "-0",
    "+1",
    "abc",
    "1e3",
    "5e-2",
    "0x10",
    "Infinity",
    "NaN",
    "1,5",
    "0,05",
    ".",
    "1..2",
    "1.2.3",
    "0.1234567",
    "0.0000005",
    "$1",
    "1 2",
    "\u0665",
    // A long input is still checked at once.
    "9".repeat(100_000) + "x",
  ];
  for (const bad of tooHigh) assert.ok(browser.test(bad), bad.slice(0, 20));
  for (const bad of badSpelling)
    assert.ok(!browser.test(bad), bad.slice(0, 20));
  for (const bad of [...tooHigh, ...badSpelling])
    for (const field of ["priceIn", "priceOut"])
      assert.equal(
        parseConnectionForm(form({ [field]: bad })).problem,
        "Enter each price in dollars per million tokens: a number from 0 to 1000 with up to 6 decimals, like 0.05.",
        field + "=" + bad.slice(0, 20),
      );
  // Custom JSON replies report no tokens, so their prices are ignored.
  assert.deepEqual(
    settings({
      format: "json",
      url: "https://bot.example.com/chat",
      body: '{"q": "{{message}}"}',
      priceIn: "abc",
      priceOut: "2",
    }),
    { body: '{"q": "{{message}}"}', header: undefined, answer: undefined },
  );
  // The control-character check reads text fields only.
  assert.match(
    parseConnectionForm(form({ system: "a\0b", priceIn: "1" })).problem!,
    /control characters/,
  );
  const { body } = chatbotRequest({
    format: "openai",
    settings: { model: "m", system: "Be brief.", priceIn: 1, priceOut: 2 },
    key: null,
    timeoutMs: 1000,
  });
  assert.deepEqual(JSON.parse(body("Where is my order?")), {
    model: "m",
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Where is my order?" },
    ],
  });
});

test("a chatbot run keeps the prices it started with and shows its cost", async (t) => {
  const { conn, pg } = await database(t);
  const priced = { ...groq.settings, priceIn: 2, priceOut: 6 };
  const id = await connection(conn, "a", {
    ...groq,
    rpm: 600,
    settings: priced,
  });
  const snapshot = (await connectionSnapshot(conn, "a", id))!;
  assert.deepEqual(snapshot, {
    id,
    version: 1,
    name: "Test bot",
    rpm: 600,
    timeoutMs: 30000,
    priceIn: 2,
    priceOut: 6,
  });
  const run = await chatbotRun(conn, "r-priced", id);
  assert.equal(await admitRun("a", run, conn), null);
  // A pause from the chatbot, as after a rate limit reply.
  await pg.exec(
    `insert into usage_limits(key, used) values ('${chatbotPauseKey(id)}', 1)`,
  );
  // New prices, or none, keep the version, the pause and the queued run.
  for (const settings of [
    { ...groq.settings, priceIn: 3, priceOut: 9 },
    { ...groq.settings },
    { ...groq.settings, priceOut: 1 },
  ]) {
    assert.equal(
      await updateConnection(conn, "a", id, 1, {
        ...groq,
        rpm: 600,
        settings,
        key: undefined,
      }),
      null,
    );
    assert.equal((await connectionSnapshot(conn, "a", id))!.version, 1);
  }
  assert.equal(
    (
      await pg.query("select key from usage_limits where key = $1", [
        chatbotPauseKey(id),
      ])
    ).rows.length,
    1,
  );
  // New runs get the new prices. Prices that were removed are left out.
  const latest = (await connectionSnapshot(conn, "a", id))!;
  assert.equal(latest.priceOut, 1);
  assert.equal("priceIn" in latest, false);
  await pg.exec(
    `delete from usage_limits where key = '${chatbotPauseKey(id)}'`,
  );
  t.mock.method(
    transport,
    "post",
    async (_: string, _h: Record<string, string>, body: string) =>
      openaiReply(labels.get(JSON.parse(body).messages.at(-1).content)),
  );
  await drain(conn, pg);
  const saved = await savedRun(conn, "r-priced");
  assert.equal(saved.status, "completed");
  assert.deepEqual(saved.settings?.connection, snapshot);
  const m = measures(saved)!;
  // 20 replies of 7 input and 2 output tokens, at the prices of the start.
  assert.deepEqual([m.tokensIn, m.tokensOut], [140, 40]);
  assert.equal(runCost(saved, m), (140 * 2 + 40 * 6) / 1e6);
  assert.equal(formatCost(runCost(saved, m)!), "$0.00052");
  assert.deepEqual(m.errors, []);
  assert.equal(typeof m.median, "number");
  // A change to the requests still makes a new version.
  assert.equal(
    await updateConnection(conn, "a", id, 1, {
      ...groq,
      rpm: 600,
      settings: { model: "other", priceOut: 1 },
      key: undefined,
    }),
    null,
  );
  assert.equal((await connectionSnapshot(conn, "a", id))!.version, 2);
});
