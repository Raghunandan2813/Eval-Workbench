// One real form upload, one queued run and 10,000 simulated answers.
// Uses only the disposable loopback stack, never a hosted API or real account.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import { address, withLocalStack } from "./local-stack.mjs";
import { step } from "../src/lib/db/queue.ts";
import { runInputs, workspace } from "../src/lib/db/store.ts";
import { decisionModel, geminiModel, stats } from "../src/lib/eval.ts";
const large = process.argv.includes("--large");
const grouped = large || process.argv.includes("--grouped");
const mode = large ? "large" : grouped ? "grouped" : "independent";

async function get(path, user = 1, status = 200) {
  const res = await fetch(address + path, {
    redirect: "error",
    headers: { cookie: "ew-session=fixture-" + user },
  });
  assert.equal(res.status, status, path);
  return res.text();
}
async function submit(path, field, fields, operation, expectError = false) {
  const html = await get(path);
  const form = html
    .match(/<form\b[\s\S]*?<\/form>/g)
    ?.find(
      (f) =>
        f.includes('name="' + field + '"') &&
        (!operation ||
          (f.includes('value="groq"') &&
            f.includes('value="' + operation + '"'))),
    );
  assert.ok(form, "Missing form " + path);
  const body = new FormData();
  for (const tag of form.match(/<input [^>]*type="hidden"[^>]*>/g) ?? []) {
    const name = tag.match(/ name="([^"]+)"/)[1];
    const value = tag.match(/ value="([^"]*)"/)?.[1] ?? "";
    body.append(
      name,
      value
        .replaceAll("&quot;", '"')
        .replaceAll("&#x27;", "'")
        .replaceAll("&amp;", "&"),
    );
  }
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  const response = await fetch(address + path, {
    method: "POST",
    headers: { cookie: "ew-session=fixture-1", origin: address },
    redirect: "manual",
    body,
  });
  if (operation || expectError) {
    assert.equal(response.status, 200);
    const html = await response.text();
    if (fields.apiKey) assert.ok(!html.includes(fields.apiKey));
    return html;
  }
  assert.equal(
    response.status,
    303,
    "Expected a successful submission of " + path,
  );
  return response.headers.get("location");
}

async function testDecisions(conn, sql) {
  const csv =
    "input,expected\r\n" +
    Array.from(
      { length: 10000 },
      (_, i) => "Is " + i + " even?," + (i % 2 === 0 ? "Yes" : "No") + "\r\n",
    ).join("");
  const path = await submit("/datasets/new", "file", {
    name: "Decision test",
    file: new File([csv], "decisions.csv", { type: "text/csv" }),
  });
  const datasetId = path.split("/").pop();
  const create = "/runs/new?dataset=" + datasetId;
  const fields = {
    datasetId,
    model: decisionModel,
    prompt: "{{input}}",
    credential: "workspace",
    grader: "exact",
    mode: "large",
    decisionType: "noul",
  };
  const invalid = await submit(
    create,
    "prompt",
    { ...fields, decisionType: "choice", criteria: "A\nB" },
    undefined,
    true,
  );
  assert.match(invalid, /Every expected answer must match/);
  assert.equal(
    (
      await sql`select * from usage_limits where key like 'run:%' or key like 'cases:%'`
    ).length,
    0,
  );
  const runPath = await submit(create, "prompt", fields);
  assert.match(runPath, /^\/runs\/r-/);
  const id = runPath.split("/").pop();
  const progressPath = "/api" + runPath + "/progress";
  await get(progressPath, 2, 404);
  assert.deepEqual(JSON.parse(await get(progressPath)), {
    status: "queued",
    count: 0,
  });
  process.env.GEMINI_API_KEY = "simulated-only";
  process.env.GEMINI_DECISION_CALLS_PER_MINUTE = "60000";
  let calls = 0;
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(
        String(url),
        "https://generativelanguage.googleapis.com/v1beta/decisions",
      );
      const payload = JSON.parse(init.body);
      assert.equal(payload.model, decisionModel);
      const questions = Object.entries(payload.questions);
      assert.equal(questions.length, 1000);
      const answers = Object.fromEntries(
        questions
          .map(([key, q], i) => {
            assert.equal(q.type, "noul");
            assert.equal(q.instructions, "Is " + (1000 * calls + i) + " even?");
            return [key, { type: "noul", noul: i % 2 === 0 ? 0.97 : 0.01 }];
          })
          .reverse(),
      );
      calls++;
      return Response.json({
        answers,
        usage: { total_input_tokens: 12345, total_output_tokens: 0 },
      });
    };
    for (let n = 1; n <= 10; n++) {
      assert.ok(await step(conn, undefined, 2));
      assert.equal(calls, n);
    }
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(JSON.parse(await get(progressPath)), {
    status: "completed",
    count: 10000,
  });
  const view = await workspace(
    "user-1",
    { section: "runs", id, page: 200 },
    conn,
  );
  const run = view.runs.find((r) => r.id === id);
  assert.equal(stats(run).passed, 10000);
  assert.equal(stats(run).tokens, 123450);
  const html = await get(runPath + "?page=200");
  assert.ok(
    html.includes("Gemini Decision 2") &&
      html.includes("Is 9999 even?") &&
      html.includes("Options · Yes / No"),
  );
  const [rpm] =
    await sql`select sum(used)::int as used from usage_limits where key like 'rpm:decision:%'`;
  assert.equal(rpm.used, 10);
  console.log(
    "Verified incompatible rows consume no run, then 10 simulated Decision 2 calls produced 10,000 matching results.",
  );
}

await withLocalStack(
  2,
  async ({ sql }) => {
    const conn = drizzle(sql);
    const apiKey = "gsk_" + randomBytes(20).toString("hex");
    await submit("/keys", "apiKey", { apiKey }, "save");
    const keyPage = await get("/keys");
    assert.ok(keyPage.includes("Saved on") && !keyPage.includes(apiKey));
    assert.ok(!(await get("/keys", 2)).includes("Saved on"));
    const newRun = await get("/runs/new");
    // React can separate adjacent text nodes with hydration comments.
    const labels = [...newRun.matchAll(/<option\b[^>]*>(.*?)<\/option>/gs)].map(
      ([, label]) => label.replace(/<!--.*?-->/gs, ""),
    );
    assert.ok(labels.includes("My Groq key"), "Missing personal Groq option");
    assert.ok(
      labels.includes("Google · Gemini Decision 2"),
      "Missing Decision 2 option",
    );
    assert.ok(
      labels.includes("Google · Gemini 3.5 Flash-Lite"),
      "Missing Gemini model",
    );
    assert.ok(!newRun.includes(apiKey));
    await submit("/keys", "operation", {}, "remove");
    assert.ok(!(await get("/keys")).includes("Saved on"));
    console.log("Verified private API key forms, model picker and removal.");
    if (process.argv.includes("--decisions")) return testDecisions(conn, sql);
    const csv =
      "input,expected\r\n" +
      Array.from(
        { length: 10000 },
        (_, i) =>
          "Item-" +
          String(i + 1).padStart(5, "0") +
          " " +
          "Example ".repeat(24) +
          "Which item is this?," +
          (i + 1) +
          "\r\n",
      ).join("");
    const file = new File([csv], "large.csv", { type: "text/csv" });
    assert.ok(file.size > 2 * 1024 * 1024);
    const path = await submit("/datasets/new", "file", {
      name: "Full size",
      file,
    });
    assert.match(path, /^\/datasets\/d-/);
    const id = path.split("/").pop();
    const first = await get(path),
      last = await get(path + "?page=200");
    assert.ok(
      first.includes("10,000") &&
        first.includes("Item-00050") &&
        !first.includes("Item-00051"),
    );
    assert.ok(last.includes("Item-10000") && !last.includes("Item-09950"));
    assert.ok(!(await get(path, 2, 404)).includes("Item-00001"));
    assert.equal((await runInputs("user-2", id, conn)).total, 0);
    const create = "/runs/new?dataset=" + id;
    const page = await get(create);
    assert.ok(page.includes("10,000") && page.includes("200 result pages"));
    assert.ok(
      page.includes("Evaluation mode") &&
        page.includes('value="grouped"') &&
        page.includes('value="large"'),
    );
    assert.ok(
      page.includes("Your runs") && page.includes("Shared workspace cases"),
    );
    const runPath = await submit(create, "prompt", {
      datasetId: id,
      prompt: "{{input}}",
      model: large ? geminiModel : "openai/gpt-oss-20b",
      credential: "workspace",
      mode,
      grader: "exact",
    });
    assert.match(runPath, /^\/runs\/r-/);
    const runId = runPath.split("/").pop();
    const progress = async () =>
      JSON.parse(await get("/api" + runPath + "/progress"));
    assert.deepEqual(await progress(), { status: "queued", count: 0 });
    await get("/api" + runPath + "/progress", 2, 404);
    const [budget] =
      await sql`select used from usage_limits where key like 'cases:%'`;
    assert.equal(budget.used, 10000);
    const blocked = await get(create);
    assert.match(blocked, /workspace has 0 left today/);
    assert.match(blocked, /<button[^>]*disabled[^>]*>[\s\S]*?Start run/);
    console.log(
      "Uploaded",
      file.size,
      "bytes, validated first/last pages and queued all 10,000 cases once.",
    );

    // Accelerate only this mock worker, leaving the web settings unchanged.
    process.env.MODEL_CALLS_PER_MINUTE = "60000";
    process.env.GEMINI_CALLS_PER_MINUTE = "60000";
    let n = 0,
      calls = 0,
      idle = 0;
    const fake = async (run, c) => {
      assert.equal(run.id, runId);
      assert.equal(c.position, n);
      calls++;
      let output;
      let count = 1;
      if (grouped) {
        assert.equal(c.expected, null);
        const data = JSON.parse(c.input.slice(c.input.indexOf("\n") + 1));
        count = data.items.length;
        assert.equal(count, large ? 500 : 20);
        const answers = data.items.map(({ id, input }) => {
          const index = Number(input.match(/^Item-(\d+)/)[1]);
          assert.equal(index, ++n);
          return {
            id,
            answer: index === 10000 ? "Output-10000" : String(index),
          };
        });
        output = JSON.stringify({ answers: answers.reverse() });
      } else {
        assert.equal(c.expected, String(++n));
        output = "Output-" + n;
      }
      return {
        id: "answer-" + n,
        runId,
        caseId: c.id,
        output,
        passed: n !== 10000,
        error: null,
        latency: 100,
        tokensIn: 3 * count,
        tokensOut: count,
      };
    };
    while (n < 10000) {
      if (!(await step(conn, fake, 10))) {
        assert.ok(++idle < 100, "Worker stopped making progress");
        await wait(2);
        continue;
      }
      idle = 0;
      if (n === (large ? 500 : grouped ? 80 : 50)) {
        const [marker] =
          await sql`select used from usage_limits where key=${"batch:" + runId}`;
        assert.equal(marker.used, large ? 500 : 50);
        assert.deepEqual(await progress(), { status: "running", count: n });
        const active = await get(runPath + (large ? "?page=11" : "?page=2"));
        assert.ok(
          active.includes(large ? "Item-00501" : "Item-00051") &&
            active.includes("Pending"),
        );
        assert.ok(active.includes("left at this pace"));
      }
      if (n % 1000 === 0) console.log("Worker saved", n, "results");
    }
    assert.deepEqual(await progress(), { status: "completed", count: 10000 });
    assert.equal(calls, large ? 20 : grouped ? 500 : 10000);
    const [rpm] =
      await sql`select sum(used)::int as used from usage_limits where key like 'rpm:%'`;
    assert.equal(rpm.used, calls);
    console.log(
      "Verified",
      calls,
      "simulated requests for 10,000 distinct answers.",
    );
    assert.equal(
      (await sql`select * from usage_limits where key like 'batch:%'`).length,
      0,
    );
    const result = await get(runPath + "?page=200");
    assert.ok(
      result.includes("Output-10000") && !result.includes("Output-9950"),
    );
    const view = await workspace(
      "user-1",
      { section: "runs", id: runId, page: 200 },
      conn,
    );
    const run = view.runs.find((r) => r.id === runId);
    assert.equal(run.mode, mode);
    assert.equal(run.results.length, 50);
    assert.equal(stats(run).passed, 9999);
    assert.equal(stats(run).tokens, 40000);
    // Response times and errors cover all 10,000 answers, not one page.
    assert.equal(run.measures.median, 100);
    assert.equal(run.measures.p95, 100);
    assert.equal(run.measures.tokensIn + run.measures.tokensOut, 40000);
    assert.deepEqual(run.measures.errors, []);
    // Build a deterministic second run to verify comparison counts across pages.
    await sql`insert into runs(id,dataset_id,owner_id,model,grader,prompt,status)
    select 'r-other',dataset_id,owner_id,model,grader,prompt,status from runs where id=${runId}`;
    await sql`insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out)
    select 'other-'||id,'r-other',case_id,output,
      case_id<>(select id from cases where dataset_id=${id} and position=0),latency_ms,tokens_in,tokens_out
    from results where run_id=${runId}`;
    const started = performance.now();
    const comparison = await workspace(
      "user-1",
      { section: "compare", a: runId, b: "r-other", page: 200 },
      conn,
    );
    console.log(
      "Compared two 10,000-answer runs in",
      Math.round(performance.now() - started),
      "ms",
    );
    assert.equal(comparison.runs.filter((r) => r.measures).length, 2);
    assert.deepEqual(comparison.changes, {
      Fixed: 1,
      Broken: 1,
      Unchanged: 9998,
      Error: 0,
    });
    const html = await get("/compare?a=" + runId + "&b=r-other&page=200");
    assert.ok(html.includes("9,998") && html.includes("Output-10000"));
    console.log(
      "Verified 200 result pages, 10,000 unique results, live progress, totals and comparisons.",
    );
  },
  { allowQueue: true, keySecret: randomBytes(32).toString("base64") },
);
