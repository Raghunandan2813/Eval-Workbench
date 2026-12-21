import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture } from "./database";
import { demo, samples } from "../src/lib/demo";
import { geminiModel, models } from "../src/lib/eval";
import { evaluate } from "../src/lib/runner";
import { providerKeys, results, runs, usage } from "../src/lib/db/schema";
import { progress, startRun, workspace } from "../src/lib/db/store";
import { claim, finish, step } from "../src/lib/db/queue";
import {
  keyOptions,
  personalKey,
  removeKey,
  saveKey,
} from "../src/lib/db/provider-keys";

const google = "fake-personal-gemini-value",
  groq = "gsk_fake-personal-groq-value";
const master = randomBytes(32).toString("base64");
process.env.GEMINI_API_KEY = "workspace-gemini";
process.env.GROQ_API_KEY = "workspace-groq";
process.env.MODEL_CALLS_PER_MINUTE = "8";
process.env.GEMINI_CALLS_PER_MINUTE = "2";
process.env.PROVIDER_KEY_ENCRYPTION_KEY = master;
async function database(t: TestContext) {
  const f = await fixture();
  t.after(() => f.pg.close());
  return f;
}
const run = (
  id: string,
  providerKeyId: string | null,
  model: string = geminiModel,
) => ({
  ...samples[0],
  prompt: "{{input}}",
  id,
  model,
  providerKeyId,
  results: [],
});

test("a Groq-only worker cannot see Gemini or personal jobs even during retries and lease recovery", async (t) => {
  const { pg, conn } = await database(t);
  await saveKey(conn, "a", "gemini", google, null);
  await saveKey(conn, "a", "groq", groq, null);
  const personal = (await keyOptions(conn, "a")).personal;
  const id = "r-gemini";
  const legacyJobs = async () =>
    (
      await pg.query(
        "select id from runs where status in ('queued','running','retrying') order by id",
      )
    ).rows;
  async function verify(status: string) {
    assert.deepEqual(await legacyJobs(), []);
    assert.equal((await progress("a", id, conn))?.status, status);
    const view = await workspace("a", { section: "runs", id, page: 1 }, conn);
    assert.equal(view.runs.find((r) => r.id === id)?.status, status);
  }
  assert.ok(await startRun("a", run(id, personal.gemini!.id), conn));
  await verify("queued");
  const job = await claim(conn);
  assert.ok(job);
  await verify("running");
  assert.ok(
    await finish(conn, job, {
      ...samples[0].results[0],
      runId: id,
      caseId: job.item.id,
      error: "Temporary error",
      transient: true,
      passed: false,
      output: "",
    }),
  );
  await verify("retrying");
  await pg.exec("update runs set due=now()-interval '1 second'");
  const next = await claim(conn);
  assert.ok(next);
  assert.equal(next.item.id, job.item.id);
  await pg.exec("update runs set due=now()-interval '1 second'");
  await verify("running");
  assert.ok(
    await startRun("a", run("r-own-groq", personal.groq!.id, models[0]), conn),
  );
  assert.ok(await startRun("a", run("r-shared-gemini", null), conn));
  assert.deepEqual(await legacyJobs(), []);
  assert.ok(await startRun("a", run("r-shared-groq", null, models[0]), conn));
  assert.deepEqual(await legacyJobs(), [{ id: "r-shared-groq" }]);
});

test("retired models fail once without calling a provider or holding a lease", async (t) => {
  const { conn, pg } = await database(t);
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json({}),
  );
  await saveKey(conn, "owner", "gemini", google, null);
  const id = (await keyOptions(conn, "owner")).personal.gemini!.id;
  assert.ok(await startRun("owner", run("personal", id), conn));
  assert.ok(await startRun("owner", run("workspace", null), conn));
  // Simulate a model removed between submission and the next deployment.
  await pg.exec("update runs set model='retired'");
  assert.ok(await step(conn));
  assert.ok(await step(conn));
  assert.equal(await step(conn), false);
  for (const row of await conn.select().from(runs)) {
    assert.equal(row.status, "failed");
    assert.equal(row.lease, null);
  }
  for (const row of await conn.select().from(results))
    assert.match(row.error!, /model is no longer available/);
  assert.equal(requests.mock.callCount(), 0);
});

test("malformed token counts cannot roll back a group of valid Gemini answers", async (t) => {
  const { conn } = await database(t);
  const counts = [
    {
      promptTokenCount: "invalid",
      candidatesTokenCount: 3,
      thoughtsTokenCount: -2,
    },
    {
      promptTokenCount: 1.5,
      candidatesTokenCount: 2147483647,
      thoughtsTokenCount: 10,
    },
  ];
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      candidates: [{ content: { parts: [{ text: "Billing" }] } }],
      usageMetadata: counts.shift(),
    }),
  );
  assert.ok(await startRun("owner", run("bad-count", null), conn));
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(await progress("owner", "bad-count", conn), {
    status: "running",
    count: 2,
  });
  const stored = await conn.select().from(results);
  assert.ok(
    stored.every(
      (r) => r.tokensIn === 0 && r.output === "Billing" && r.error === null,
    ),
  );
  assert.deepEqual(stored.map((r) => r.tokensOut).sort(), [0, 3]);
  assert.equal(requests.mock.callCount(), 2);
});

test("keys are encrypted and bound to owner, provider and version", async (t) => {
  const { conn } = await database(t);
  assert.equal(await saveKey(conn, "a", "gemini", groq, null), false);
  assert.equal(await saveKey(conn, "a", "gemini", google, null), true);
  const options = await keyOptions(conn, "a");
  const id = options.personal.gemini!.id;
  assert.deepEqual((await keyOptions(conn, "b")).personal, {});
  assert.ok(!JSON.stringify(options).includes(google));
  assert.ok(!JSON.stringify(options).includes("workspace-"));
  const [row] = await conn.select().from(providerKeys);
  assert.ok(!row.sealed.includes(google));
  assert.equal(await personalKey(conn, "a", "gemini", id), google);
  assert.equal(await personalKey(conn, "b", "gemini", id), null);
  assert.equal(await personalKey(conn, "a", "groq", id), null);
  assert.equal(await removeKey(conn, "b", "gemini", id), false);
  assert.equal(await saveKey(conn, "b", "gemini", google, id), false);
  assert.equal(await startRun("b", run("stolen", id), conn), false);
  assert.equal(
    await startRun("a", run("wrong-provider", id, models[0]), conn),
    false,
  );
  assert.deepEqual(await conn.select().from(usage), []);
  try {
    process.env.PROVIDER_KEY_ENCRYPTION_KEY =
      randomBytes(32).toString("base64");
    assert.equal(await personalKey(conn, "a", "gemini", id), null);
    process.env.PROVIDER_KEY_ENCRYPTION_KEY = "misconfigured";
    assert.equal((await keyOptions(conn, "a")).enabled, false);
    assert.equal(await saveKey(conn, "a", "groq", groq, null), false);
  } finally {
    process.env.PROVIDER_KEY_ENCRYPTION_KEY = master;
  }
  await conn.update(providerKeys).set({ owner: "b" });
  assert.equal(await personalKey(conn, "b", "gemini", id), null);
  await conn
    .update(providerKeys)
    .set({ owner: "a", sealed: row.sealed.slice(4) });
  assert.equal(await personalKey(conn, "a", "gemini", id), null);
});

test("queued work never falls back to workspace or replacement keys", async (t) => {
  const { conn } = await database(t);
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json({}),
  );
  await saveKey(conn, "a", "gemini", google, null);
  const id = (await keyOptions(conn, "a")).personal.gemini!.id;
  assert.ok(await startRun("a", run("rotated", id), conn));
  assert.ok(await saveKey(conn, "a", "gemini", google + "-new", id));
  assert.equal(await saveKey(conn, "a", "gemini", google, id), false);
  assert.equal(await removeKey(conn, "a", "gemini", id), false);
  assert.equal(await startRun("a", run("stale", id), conn), false);
  assert.ok(await step(conn));
  const nextId = (await keyOptions(conn, "a")).personal.gemini!.id;
  assert.ok(await startRun("a", run("deleted", nextId), conn));
  assert.ok(await removeKey(conn, "a", "gemini", nextId));
  assert.ok(await step(conn));
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(
    (await conn.select().from(runs)).map((r) => r.status),
    ["failed", "failed"],
  );
  for (const row of await conn.select().from(results))
    assert.match(row.error!, /no longer available/);
});

test("personal Gemini cooldown leaves other users and workspace available", async (t) => {
  const { conn, pg } = await database(t);
  const requests: {
    url: string;
    key: string | null;
    body: string;
    redirect?: string;
  }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("x-goog-api-key");
      requests.push({
        url: String(input),
        key,
        body: String(init?.body),
        redirect: init?.redirect,
      });
      if (key === google)
        return new Response(google, {
          status: 429,
          headers: { "retry-after": "60" },
        });
      return Response.json({
        candidates: [
          {
            content: {
              parts: [{ text: "hidden", thought: true }, { text: "Billing" }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 3,
          candidatesTokenCount: 2,
          thoughtsTokenCount: 1,
        },
      });
    },
  );
  for (const owner of ["a", "b"]) {
    await saveKey(
      conn,
      owner,
      "gemini",
      owner === "a" ? google : google + "-b",
      null,
    );
    const id = (await keyOptions(conn, owner)).personal.gemini!.id;
    assert.ok(await startRun(owner, run("run-" + owner, id), conn));
    assert.ok(await step(conn));
    if (owner === "a")
      await pg.exec("update runs set due=now()-interval '1 second'");
  }
  assert.ok(await startRun("c", run("workspace", null), conn));
  assert.ok(await step(conn));
  assert.deepEqual(
    requests.map((r) => r.key),
    [google, google + "-b", "workspace-gemini"],
  );
  for (const r of requests) {
    assert.equal(
      r.url,
      "https://generativelanguage.googleapis.com/v1beta/models/" +
        geminiModel +
        ":generateContent",
    );
    assert.equal(r.redirect, "error");
    assert.equal(
      JSON.parse(r.body).contents[0].parts[0].text,
      demo.cases[0].input,
    );
    assert.ok(!r.body.includes(google));
  }
  const rows = await conn.select().from(results);
  assert.equal(rows.length, 2);
  for (const row of rows)
    assert.deepEqual(
      [row.passed, row.output, row.tokensIn, row.tokensOut],
      [true, "Billing", 3, 3],
    );
  const counters = await conn.select().from(usage);
  assert.ok(counters.some((c) => c.key.startsWith("gemini:resume:user:a:")));
  assert.ok(!JSON.stringify(counters).includes(google));
});

test("Gemini errors explain known causes without returning Google's response text", async (t) => {
  const secret = "never-store-this-" + google;
  const errors: [number, unknown, RegExp][] = [
    [
      400,
      { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] },
      /rejected the API key/,
    ],
    [
      400,
      {
        status: "FAILED_PRECONDITION",
        message: "User location is not supported for the API use.",
      },
      /worker's location/,
    ],
    [400, { code: "failed_precondition" }, /project requirements/],
    [400, { code: "invalid_request" }, /request parameter/],
    [
      400,
      { message: "API key expired. Please renew the API key." },
      /rejected the API key/,
    ],
    [400, { message: "Your API key was reported as leaked." }, /leaked key/],
    [400, { details: [{ reason: "BILLING_DISABLED" }] }, /requires billing/],
    [
      403,
      { details: [{ reason: "API_KEY_HTTP_REFERRER_BLOCKED" }] },
      /restrictions/,
    ],
    [403, { details: [{ reason: "SERVICE_DISABLED" }] }, /API is disabled/],
    [400, { details: [{ reason: secret }] }, /could not be identified/],
    [400, null, /could not be identified/],
  ];
  const responses = errors.map(([status, error]) =>
    error
      ? Response.json(
          {
            error: {
              ...error,
              message:
                ((error as { message?: string }).message ?? "") + " " + secret,
            },
          },
          { status },
        )
      : new Response(secret, { status }),
  );
  const requests = t.mock.method(
    globalThis,
    "fetch",
    async () => responses.shift()!,
  );
  for (const [status, , expected] of errors) {
    const row = await evaluate(
      run("gemini", "saved"),
      demo.cases[0],
      20000,
      google,
    );
    assert.equal(row.stopRun, true);
    assert.match(row.error!, expected);
    assert.ok(row.error?.includes("HTTP " + status));
    assert.ok(!JSON.stringify(row).includes(google));
  }
  assert.equal(requests.mock.callCount(), errors.length);
});

test("Groq uses the selected personal key and errors do not echo credentials", async (t) => {
  const { conn } = await database(t);
  await saveKey(conn, "a", "groq", groq, null);
  const id = (await keyOptions(conn, "a")).personal.groq!.id;
  assert.ok(await startRun("a", run("groq", id, models[0]), conn));
  let auth: string | null = null,
    url = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization");
      url = String(input);
      return Response.json(
        {
          error: {
            message: groq + " " + google,
            type: "invalid_request_error",
          },
        },
        { status: 401 },
      );
    },
  );
  assert.ok(await step(conn));
  assert.equal(auth, "Bearer " + groq);
  assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
  const [row] = await conn.select().from(results);
  assert.equal(row.error, "Groq rejected the API key (HTTP 401).");
  const failure = await evaluate(
    run("gemini", id),
    demo.cases[0],
    20000,
    google,
  );
  assert.equal(failure.error, "Gemini rejected the API key (HTTP 401).");
  assert.ok(!JSON.stringify([row, failure]).includes(groq));
  assert.ok(!JSON.stringify([row, failure]).includes(google));
});
