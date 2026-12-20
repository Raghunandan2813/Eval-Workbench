import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { demo, samples } from "../src/lib/demo";
import {
  decisionModel,
  geminiModel,
  modelRate,
  providerFor,
  stats,
} from "../src/lib/eval";
import {
  decisionForm,
  readDecision,
  decisionText,
  describeDecision,
  type Decision,
} from "../src/lib/decisions";
import { evaluateRequests, requestSizes } from "../src/lib/grouped";
import { evaluate } from "../src/lib/runner";
import { keyOptions, saveKey } from "../src/lib/db/provider-keys";
import { step } from "../src/lib/db/queue";
import {
  displayStatus,
  queueStatus,
  statusMode,
} from "../src/lib/db/queue-status";
import {
  insertDataset,
  progress,
  runInputs,
  startRun,
  workspace,
  providerRates,
} from "../src/lib/db/store";
import { usage } from "../src/lib/db/schema";
import { fixture } from "./database";

process.env.GEMINI_API_KEY = "test-workspace-gemini";
process.env.GEMINI_CALLS_PER_MINUTE = "2";
process.env.GEMINI_DECISION_CALLS_PER_MINUTE = "60";
process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const binary: Decision = {
  type: "noul",
  prompt: "{{input}}",
  context: "Follow the return policy.",
};
const options: Decision = {
  type: "choice",
  prompt: "Route this ticket. {{input}}",
  context: "",
  labels: ["Billing", "Shipping", "Account"],
};
const rubric: Decision = {
  type: "score",
  prompt: "Rate this reply. {{input}}",
  context: "Be helpful.",
  labels: ["Poor", "Partial", "Good"],
  minimum: 1.5,
};
const create = (d: Decision) => ({
  ...samples[0],
  id: "r-check",
  model: decisionModel,
  mode: "large" as const,
  prompt: JSON.stringify(d),
  grader: d.type === "score" ? "score" : "exact",
  results: [],
});

test("decision settings validate allowed labels, thresholds and the API's numeric answer ranges", () => {
  const form = new FormData();
  form.set("decisionType", "choice");
  form.set("criteria", "A\na");
  assert.equal(decisionForm(form, "{{input}}"), null);
  form.set("criteria", " Billing\r\nShipping\nAccount ");
  assert.deepEqual(decisionForm(form, options.prompt), options);
  form.set("decisionType", "score");
  form.set("minimum", "3");
  assert.equal(decisionForm(form, rubric.prompt), null);
  form.set("context", rubric.context);
  form.set("minimum", "1.5");
  form.set("criteria", rubric.labels.join("\n"));
  assert.deepEqual(decisionForm(form, rubric.prompt), rubric);
  assert.equal(readDecision("bad config"), null);
  assert.match(
    describeDecision(create(rubric).prompt),
    /Minimum passing score 1.5/,
  );
  assert.equal(
    decisionText(binary, { q0: { type: "noul", noul: 0.5 } }, 1),
    "Yes",
  );
  assert.equal(
    decisionText(binary, { q0: { type: "noul", noul: 1.1 } }, 1),
    "",
  );
  assert.equal(
    decisionText(options, { q0: { type: "choice", choice: "c3" } }, 1),
    "",
  );
  assert.equal(
    decisionText(rubric, { q0: { type: "score", score: 3 } }, 1),
    "",
  );
  assert.equal(
    decisionText(rubric, { q0: { type: "score", score: 0 } }, 1),
    "0",
  );
  assert.equal(providerFor(decisionModel), "gemini");
  assert.equal(modelRate(decisionModel, providerRates()), 60);
  assert.equal(modelRate(geminiModel, providerRates()), 2);
  for (const mode of ["independent", "grouped", "large"] as const) {
    for (const state of ["queued", "running", "retrying"] as const) {
      const raw = queueStatus({ ...create(binary), mode }, state);
      assert.ok(raw.startsWith("decision:"));
      assert.equal(statusMode(raw), mode);
      assert.equal(displayStatus(raw), state);
    }
  }
});

test("349 yes/no questions use one native request and keep expected answers, private IDs and keys out of the payload", async (t) => {
  const inputs = Array.from({ length: 349 }, (_, position) => ({
    ...demo.cases[0],
    id: "private-" + position,
    position,
    input: "Can I return item " + position + "?",
    expected: position % 2 === 0 ? "Yes" : "No",
  }));
  const run = create(binary);
  assert.deepEqual(requestSizes(run, inputs, 2), [349]);
  const requests: {
    url: string;
    body: string;
    key: string | null;
    redirect?: string;
  }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init?: RequestInit) => {
      requests.push({
        url: String(url),
        body: String(init?.body),
        key: new Headers(init?.headers).get("x-goog-api-key"),
        redirect: init?.redirect,
      });
      return Response.json({
        answers: Object.fromEntries(
          inputs
            .map((_, i) => ["q" + i, { type: "noul", noul: i % 2 ? 0.1 : 0.9 }])
            .reverse(),
        ),
        usage: { total_input_tokens: 7312, total_output_tokens: 0 },
      });
    },
  );
  const rows = await evaluateRequests(run, inputs, [349], evaluate);
  assert.equal(requests.length, 1);
  const { url, key, body, redirect } = requests[0];
  assert.equal(
    url,
    "https://generativelanguage.googleapis.com/v1beta/decisions",
  );
  assert.equal(key, process.env.GEMINI_API_KEY);
  assert.equal(redirect, "error");
  assert.doesNotMatch(
    body,
    /private-|expected|Yes|No|test-workspace|generateContent|generationConfig/,
  );
  const payload = JSON.parse(body);
  assert.equal(payload.model, decisionModel);
  assert.equal(payload.input, binary.context);
  assert.equal(Object.keys(payload.questions).length, 349);
  assert.deepEqual(payload.questions.q348, {
    type: "noul",
    instructions: inputs[348].input,
  });
  assert.ok(
    rows.every(
      (x, i) => x.passed && x.caseId === inputs[i].id && x.tokensOut === 0,
    ),
  );
  assert.equal(
    rows.reduce((n, row) => n + row.tokensIn, 0),
    7312,
  );
  const sizes = requestSizes(
    run,
    inputs.map((x) => ({ ...x, input: "界".repeat(4000) })),
    2,
  );
  assert.ok(sizes[0] > 0 && sizes[0] < 349);
});

test("personal choice run saves good answers, retries one malformed answer and keeps ownership and counters", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const secret = "personal-mock-google-key";
  assert.ok(await saveKey(conn, "a", "gemini", secret, null));
  const providerKeyId = (await keyOptions(conn, "a")).personal.gemini!.id;
  const run = { ...create(options), providerKeyId };
  assert.ok(await startRun("a", run, conn));
  const sent: string[] = [];
  const keys: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    keys.push(new Headers(init?.headers).get("x-goog-api-key"));
    const answers =
      sent.length === 1
        ? Object.fromEntries(
            demo.cases.map((c, i) => [
              "q" + i,
              {
                type: "choice",
                choice:
                  i === 7 ? "bad" : "c" + options.labels.indexOf(c.expected!),
              },
            ]),
          )
        : { q0: { type: "choice", choice: "c0" } };
    return Response.json({ answers });
  });
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(await progress("a", run.id, conn), {
    status: "retrying",
    count: 19,
  });
  assert.equal(await progress("b", run.id, conn), null);
  await pg.exec("update runs set due=now()-interval '1 second'");
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(keys, [secret, secret]);
  assert.ok(sent.every((x) => !x.includes(secret)));
  const question = JSON.parse(sent[1]).questions;
  assert.deepEqual(Object.keys(question), ["q0"]);
  assert.deepEqual(question.q0, {
    type: "choice",
    instructions: "Route this ticket. Refund my order",
    criteria: { c0: "Billing", c1: "Shipping", c2: "Account" },
  });
  const view = await workspace(
    "a",
    { section: "runs", id: run.id, page: 1 },
    conn,
  );
  assert.equal(stats(view.runs[0]).passed, 20);
  assert.equal(view.runs[0].mode, "large");
  const counters = await conn.select().from(usage);
  assert.equal(
    counters
      .filter((c) => c.key.startsWith("rpm:decision:user:a:"))
      .reduce((n, x) => n + x.used, 0),
    2,
  );
  assert.equal(counters.find((c) => c.key.startsWith("cases:"))?.used, 20);
});

test("rubric scores use their minimum in both modes and never send that threshold or a reference", async (t) => {
  const run = create(rubric);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return Response.json({
      answers: {
        q0: { type: "score", score: 1.5 },
        q1: { type: "score", score: 1.49 },
      },
    });
  });
  const items = demo.cases.slice(0, 2).map((c) => ({ ...c, expected: null }));
  const result = await evaluateRequests(run, items, [2], evaluate);
  assert.deepEqual(
    result.map((x) => [x.output, x.passed]),
    [
      ["1.5", true],
      ["1.49", false],
    ],
  );
  assert.ok((await evaluate({ ...run, mode: "independent" }, items[0])).passed);
  assert.deepEqual(JSON.parse(sent[0]).questions.q1.criteria, rubric.labels);
  assert.ok(sent.every((x) => !x.includes("minimum") && !x.includes("1.5")));
});

test("invalid fixed answers are detected across all pages without disclosing another owner's data", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const id = "validation";
  const cases = Array.from({ length: 51 }, (_, position) => ({
    ...demo.cases[0],
    datasetId: id,
    id: "item" + position,
    position,
    expected: position === 50 ? "Paris" : "YES",
  }));
  assert.ok(await insertDataset("a", { ...demo, id, cases }, conn));
  assert.equal(
    (await runInputs("a", id, conn, ["Yes", "No"])).incompatible,
    true,
  );
  assert.equal(
    (await runInputs("a", id, conn, ["yes", "Paris"])).incompatible,
    false,
  );
  assert.equal((await runInputs("b", id, conn, ["Yes", "No"])).total, 0);
});

test("Decision 2 rejects malformed settings before fetch and sanitizes safety and rate limit errors", async (t) => {
  const run = create(binary);
  let status = 400;
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { code: "safety", message: "private content from provider" } },
      { status, headers: { "retry-after": "12" } },
    ),
  );
  const bad = await evaluate({ ...run, prompt: "{{input}}" }, demo.cases[0]);
  assert.ok(bad.stopRun);
  assert.equal(calls.mock.callCount(), 0);
  const blocked = await evaluate(run, demo.cases[0]);
  assert.ok(blocked.stopRun);
  assert.match(blocked.error!, /safety/);
  assert.doesNotMatch(JSON.stringify(blocked), /private content/);
  status = 429;
  const throttled = await evaluate(run, demo.cases[0]);
  assert.equal(throttled.retryAfterSeconds, 12);
  assert.equal(calls.mock.callCount(), 2);
});
