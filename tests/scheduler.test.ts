import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./database";
import { demo, samples } from "../src/lib/demo";
import { decisionModel } from "../src/lib/eval";
import { admitRun, insertDataset, progress } from "../src/lib/db/store";
import { claim, readyRuns } from "../src/lib/db/queue";
import { runWorker } from "../src/lib/db/scheduler";

function dataset(id: string, n: number) {
  return {
    ...demo,
    id,
    cases: Array.from({ length: n }, (_, position) => ({
      ...demo.cases[0],
      datasetId: id,
      id: id + "-" + position,
      position,
    })),
  };
}
function run(id: string, datasetId: string) {
  return { ...samples[0], id, datasetId, results: [] };
}

test("short jobs get a bounded head start, busy owners wait and stale plans cannot claim", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "8";
  assert.ok(await insertDataset("a", dataset("bulk", 51), conn));
  assert.ok(await insertDataset("b", dataset("small", 50), conn));
  assert.equal(await admitRun("a", run("r-bulk", "bulk"), conn), null);
  assert.equal(await admitRun("b", run("r-small", "small"), conn), null);
  assert.equal(await admitRun("b", run("r-small-2", "small"), conn), null);
  await pg.exec("update runs set due=now() - interval '1 second'");
  const plan = await readyRuns(conn, 10, []);
  assert.deepEqual(
    plan.map((row) => row.id),
    ["r-small", "r-bulk"],
  );
  assert.deepEqual(
    (await readyRuns(conn, 10, ["b"])).map((row) => row.id),
    ["r-bulk"],
  );
  await pg.exec(
    "update runs set due=due - interval '6 seconds' where id='r-bulk'",
  );
  assert.equal((await readyRuns(conn, 1, []))[0].id, "r-bulk");
  assert.equal(await claim(conn, 2, { ...plan[0], owner: "wrong" }), null);
  const job = await claim(conn, 2, plan[0]);
  assert.ok(job);
  assert.equal(job.run.id, "r-small");
  assert.equal(await claim(conn, 2, plan[0]), null);
  await pg.exec("update usage_limits set used=8 where key like 'rpm:%'");
  assert.equal(await claim(conn, 2, plan[1]), null);
  assert.deepEqual(await readyRuns(conn, 10, []), []);
});

test("personal workers skip workspace jobs at both planning and claim time", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  assert.ok(await insertDataset("a", dataset("shared", 1), conn));
  assert.equal(await admitRun("a", run("workspace", "shared"), conn), null);
  assert.equal(await admitRun("a", run("personal", "shared"), conn), null);
  // A removed key still leaves its immutable version on the run.
  await pg.exec(`
    update runs set due=now() - interval '5 seconds' where id='workspace';
    update runs set provider_key_id='removed-key' where id='personal';
  `);
  const [workspace] = await readyRuns(conn, 2, []);
  assert.equal(workspace.id, "workspace");
  const [personal] = await readyRuns(conn, 2, [], "personal");
  assert.equal(personal.id, "personal");
  assert.equal(await claim(conn, 1, workspace, "personal"), null);
  assert.equal(
    (await claim(conn, 1, personal, "personal"))?.run.id,
    "personal",
  );
  assert.deepEqual(await readyRuns(conn, 2, [], "personal"), []);
  assert.equal((await claim(conn, 1, workspace))?.run.id, "workspace");
});

test("a slow call releases spare capacity, and shutdown drains only claimed work", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  process.env.MODEL_CALLS_PER_MINUTE = "30";
  for (const owner of ["a", "b"])
    assert.ok(await insertDataset(owner, dataset(owner, 1), conn));
  assert.equal(await admitRun("a", run("slow", "a"), conn), null);
  assert.equal(await admitRun("a", run("later", "a"), conn), null);
  await pg.exec(
    "update runs set due=due - interval '1 second' where id='slow'",
  );
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const worker = runWorker(conn, {
    width: 2,
    signal: controller.signal,
    listenUrl: "invalid",
    infer: async (r, item) => {
      calls.push(r.id);
      if (r.id === "slow") await gate.promise;
      return {
        ...samples[0].results[0],
        id: "result-" + r.id,
        runId: r.id,
        caseId: item.id,
      };
    },
  });
  async function until(check: () => Promise<boolean>) {
    const deadline = Date.now() + 5000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, "worker stalled");
      await wait(15);
    }
  }
  try {
    await until(async () => calls.length > 0);
    assert.equal(await admitRun("b", run("fast", "b"), conn), null);
    await until(
      async () => (await progress("b", "fast", conn))?.status === "completed",
    );
    assert.deepEqual(calls, ["slow", "fast"]);
    assert.equal((await progress("a", "slow", conn))?.status, "running");
  } finally {
    controller.abort();
    gate.resolve();
    await worker;
  }
  assert.equal((await progress("a", "slow", conn))?.status, "completed");
  assert.equal((await progress("a", "later", conn))?.status, "queued");
});

test("status lines report each database change once and never print secrets", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const lines: string[] = [];
  async function until(line: string) {
    const deadline = Date.now() + 8000;
    while (!lines.includes(line)) {
      assert.ok(Date.now() < deadline, "missing: " + line);
      await wait(15);
    }
  }
  const controller = new AbortController();
  const worker = runWorker(conn, {
    width: 1,
    signal: controller.signal,
    listenUrl: "postgres://fixture:do-not-print@127.0.0.1:6543/postgres",
    log: (line) => lines.push(line),
  });
  try {
    await until("Connected to the database. Waiting for runs.");
    // A missing table fails the scan the way a wrong database would.
    await pg.exec("alter table runs rename to runs_hidden");
    await until("Cannot read the run queue (42P01). Retrying every 5 seconds.");
    await pg.exec("alter table runs_hidden rename to runs");
    await until("Connected to the database again.");
  } finally {
    controller.abort();
    await worker;
  }
  assert.deepEqual(lines, [
    "Instant wake-up is off: WORKER_LISTEN_URL must use port 5432, not 6543.",
    "Connected to the database. Waiting for runs.",
    "Cannot read the run queue (42P01). Retrying every 5 seconds.",
    "Connected to the database again.",
  ]);
  assert.doesNotMatch(lines.join("\n"), /do-not-print|fixture|select/i);
});

test("admission rejects an incompatible final row before reserving any allowance", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const d = dataset("labels", 501);
  d.cases.forEach((c, i) => (c.expected = i === 500 ? "Other" : "Yes"));
  assert.ok(await insertDataset("a", d, conn));
  const r = {
    ...run("questions", d.id),
    model: decisionModel,
    prompt: JSON.stringify({ type: "noul", prompt: "{{input}}", context: "" }),
  };
  assert.match((await admitRun("a", r, conn))!, /Yes or No/);
  await pg.exec("update cases set expected=null where position=500");
  assert.match(
    (await admitRun("a", run("exact", d.id), conn))!,
    /Missing expected/,
  );
  assert.deepEqual(
    (
      await pg.query(
        "select * from usage_limits where key like 'cases:%' or key like 'run:%'",
      )
    ).rows,
    [],
  );
  assert.equal(
    await admitRun("a", { ...run("json", d.id), grader: "json_valid" }, conn),
    null,
  );
});
