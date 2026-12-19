// One real form upload, one queued run and 10,000 simulated answers.
// Uses only the disposable loopback stack, never a hosted API or real account.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import { address, withLocalStack } from "./local-stack.mjs";
import { step } from "../src/lib/db/queue.ts";
import { runInputs, workspace } from "../src/lib/db/store.ts";
import { stats } from "../src/lib/eval.ts";

async function get(path, user = 1, status = 200) {
  const res = await fetch(address + path, {
    redirect: "error",
    headers: { cookie: "ew-session=fixture-" + user },
  });
  assert.equal(res.status, status, path);
  return res.text();
}
async function submit(path, field, fields) {
  const html = await get(path);
  const form = html
    .match(/<form\b[\s\S]*?<\/form>/g)
    ?.find((f) => f.includes('name="' + field + '"'));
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
  assert.equal(
    response.status,
    303,
    "Expected a successful submission of " + path,
  );
  return response.headers.get("location");
}

await withLocalStack(
  2,
  async ({ sql }) => {
    const conn = drizzle(sql);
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
    assert.ok(page.includes("10,000") && page.includes("200 batches"));
    const runPath = await submit(create, "prompt", {
      datasetId: id,
      prompt: "{{input}}",
      model: "openai/gpt-oss-20b",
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
    console.log(
      "Uploaded",
      file.size,
      "bytes, validated first/last pages and queued all 10,000 cases once.",
    );

    // Accelerate only this mock worker, leaving the web settings unchanged.
    process.env.MODEL_CALLS_PER_MINUTE = "60000";
    let n = 0,
      idle = 0;
    const fake = async (run, c) => {
      assert.equal(run.id, runId);
      assert.equal(c.position, n);
      assert.equal(c.expected, String(++n));
      return {
        id: "answer-" + n,
        runId,
        caseId: c.id,
        output: "Output-" + n,
        passed: n !== 10000,
        error: null,
        latency: 100,
        tokensIn: 3,
        tokensOut: 1,
      };
    };
    while (n < 10000) {
      if (!(await step(conn, fake))) {
        assert.ok(++idle < 100, "Worker stopped making progress");
        await wait(2);
        continue;
      }
      idle = 0;
      if (n === 50) {
        const [marker] =
          await sql`select used from usage_limits where key=${"batch:" + runId}`;
        assert.equal(marker.used, 50);
        assert.deepEqual(await progress(), { status: "running", count: 50 });
        const active = await get(runPath + "?page=2");
        assert.ok(active.includes("Item-00051") && active.includes("Pending"));
      }
      if (n % 1000 === 0) console.log("Worker saved", n, "results");
    }
    assert.deepEqual(await progress(), { status: "completed", count: 10000 });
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
    assert.equal(run.results.length, 50);
    assert.equal(stats(run).passed, 9999);
    assert.equal(stats(run).tokens, 40000);
    // Build a deterministic second run to verify comparison counts across pages.
    await sql`insert into runs(id,dataset_id,owner_id,model,grader,prompt,status)
    select 'r-other',dataset_id,owner_id,model,grader,prompt,status from runs where id=${runId}`;
    await sql`insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out)
    select 'other-'||id,'r-other',case_id,output,id<>'answer-1',latency_ms,tokens_in,tokens_out
    from results where run_id=${runId}`;
    const comparison = await workspace(
      "user-1",
      { section: "compare", a: runId, b: "r-other", page: 200 },
      conn,
    );
    assert.deepEqual(comparison.changes, {
      Fixed: 1,
      Broken: 1,
      Unchanged: 9998,
      Error: 0,
    });
    const html = await get("/compare?a=" + runId + "&b=r-other&page=200");
    assert.ok(html.includes("9,998") && html.includes("Output-10000"));
    console.log(
      "Verified 200 batches, 10,000 unique results, live progress, totals and comparisons.",
    );
  },
  { allowQueue: true },
);
