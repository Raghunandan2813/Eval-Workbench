import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { fixture } from "./database";
import { deleteTest } from "../src/lib/db/ai-tests";
import { runChannel } from "../src/lib/db/queue-status";
import {
  claimReview,
  runReview,
  runReviews,
} from "../src/lib/db/review-worker";
import {
  getReview,
  MAX_OPEN_REVIEWS,
  reviewStamp,
  reviewTask,
} from "../src/lib/db/reviews";
import { workerWake } from "../src/lib/db/scheduler";
import { monthSpendUsd } from "../src/lib/db/spend";
import {
  deleteTask,
  getTask,
  hasReviews,
  saveTask,
  taskFile,
} from "../src/lib/db/tasks";
import { docx, pack, small } from "./retail-pack";
import {
  live,
  plainSpec,
  setup,
  spec,
  stored,
  text,
  type Saved,
} from "./review-setup";

// Nothing in a review may reach a model or any other host.
let calls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  calls++;
  throw Error("no network");
};
after(() => {
  globalThis.fetch = realFetch;
});
let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(() => t.pg.close());

test("a review whose worker is gone starts again, and late results are turned away", async () => {
  const task = await t.newTask("gus");
  await reviewTask(t.conn, "gus", task.id, task.changedAt, spec);
  const lost = (await claimReview(t.conn))!;
  // Nobody else gets it while its time isn't up.
  assert.equal(await claimReview(t.conn), null);
  const expire = () =>
    t.pg.query(
      "update task_reviews set due = now() - interval '1 second' where owner_id = 'gus'",
    );
  await expire();
  const next = (await claimReview(t.conn))!;
  assert.deepEqual([next.id, next.claims], [lost.id, 2]);
  assert.equal((await runReview(t.conn, lost, live)).status, undefined);
  assert.equal((await t.report("gus", task.id)).of("checking").length, 19);
  assert.equal((await runReview(t.conn, next, live)).status, "done");
  assert.equal((await t.report("gus", task.id)).of("checking").length, 0);

  // One that takes its worker down again and again ends as failed, and says so.
  const later = await t.edit("gus", task, {}, t.golden(t.wrong));
  await reviewTask(t.conn, "gus", task.id, later.changedAt, spec);
  for (let i = 0; i < 3; i++) {
    await claimReview(t.conn);
    await expire();
  }
  assert.deepEqual(
    (await t.work()).map((r) => r.status),
    ["failed"],
  );
  const seen = await t.report("gus", task.id);
  assert.equal(seen.rule("RI-03").execution, "failed");
  assert.equal(seen.rule("RI-03").conclusion, "untested");
  assert.match(seen.rule("RI-03").reason, /Review the task again/);
  // Asked again, only what is missing runs.
  assert.deepEqual(
    await reviewTask(t.conn, "gus", task.id, later.changedAt, spec),
    { number: 2 },
  );
  assert.deepEqual(
    (await t.work()).map((r) => [r.status, r.checks]),
    [["done", 13]],
  );
  assert.deepEqual((await t.report("gus", task.id)).of("fail"), ["RI-03"]);
});

test("a thread that runs out of time ends alone, and a stopped worker gives its review back", async () => {
  const task = await t.newTask("hal");
  await reviewTask(t.conn, "hal", task.id, task.changedAt, spec);
  const stop = new AbortController();
  const claim = (await claimReview(t.conn))!;
  setTimeout(() => stop.abort(), 20);
  assert.equal((await runReview(t.conn, claim, stop.signal)).status, "queued");
  // One millisecond isn't enough for anything.
  assert.deepEqual(
    (await t.work(1)).map((r) => r.status),
    ["failed"],
  );
  let seen = await t.report("hal", task.id);
  assert.deepEqual(seen.of("checking"), []);
  assert.equal(seen.of("untested").length, 6 + 19);
  await reviewTask(t.conn, "hal", task.id, task.changedAt, spec);
  assert.deepEqual(
    (await t.work()).map((r) => r.status),
    ["done"],
  );
  seen = await t.report("hal", task.id);
  assert.deepEqual(seen.of("review"), ["RI-12"]);
});

test("one broken file doesn't stop the checks of the others", async () => {
  const broken = await pack(small, {
    over: { screen: "just words", closing: Buffer.from("no workbook") },
  });
  const note = {
    name: "note.docx",
    golden: false,
    data: Buffer.from("PK\u0003\u0004 cut off"),
  };
  const task = await t.newTask("ida", [...broken, note]);
  await reviewTask(t.conn, "ida", task.id, task.changedAt, spec);
  assert.deepEqual(
    (await t.work()).map((r) => r.status),
    ["done"],
  );
  const seen = await t.report("ida", task.id);
  assert.deepEqual(seen.of("fail"), []);
  assert.ok(seen.of("untested").includes("F-01:closing count.xlsx"));
  assert.ok(seen.of("untested").includes("F-01:note.docx"));
  assert.ok(seen.of("pass").includes("F-01:opening count.csv"));
  assert.match(
    seen.rule("RI-02").reason,
    /needs “closing count.xlsx”, which couldn’t be opened/,
  );
});

test("a file that ends its thread is the one that is blamed, also when it opened before", async () => {
  // A small file with 100,000 paragraphs needs more memory than a thread has.
  const rules = await docx(Array(100_000).fill("x"));
  const task = await t.newTask("nia", await pack(small, { over: { rules } }));
  await reviewTask(t.conn, "nia", task.id, task.changedAt, spec);
  await t.work();
  let seen = await t.report("nia", task.id);
  assert.match(
    seen.rule("RI-02").reason,
    /needs “business rules.docx”, which couldn’t be opened/,
  );
  const [bad] = seen.findings.filter((f) => f.place === "business rules.docx");
  assert.match(bad.reason, /too much time or memory/);
  assert.equal(seen.of("pass").filter((f) => /^F-01/.test(f)).length, 6);
  // Next to it is a new file, and this time it's the only one in line.
  await t.pg.query(
    "update task_findings set execution = 'done', conclusion = 'pass' where owner_id = 'nia' and place = $1",
    [bad.place],
  );
  const later = await t.edit("nia", task, {}, t.golden(t.wrong));
  await reviewTask(t.conn, "nia", task.id, later.changedAt, spec);
  await t.work();
  seen = await t.report("nia", task.id);
  assert.equal(seen.of("pass").filter((f) => /^F-01/.test(f)).length, 7);
  assert.match(seen.rule("RI-02").reason, /needs “business rules.docx”/);
});

test("each account has its turn, and only a few reviews in line", async () => {
  const tasks = [];
  for (let i = 0; i <= MAX_OPEN_REVIEWS; i++)
    tasks.push(await t.newTask("jo", t.normal, { golden: "No. " + i }));
  const ask = (task: Saved) =>
    reviewTask(t.conn, "jo", task.id, task.changedAt, spec);
  for (const task of tasks.slice(0, -1))
    assert.deepEqual(await ask(task), { number: 1 });
  assert.match(
    JSON.stringify(await ask(tasks.at(-1)!)),
    /3 of your reviews aren’t finished/,
  );
  assert.equal(
    await t.count("task_revisions where owner_id = 'jo'"),
    MAX_OPEN_REVIEWS,
  );
  const other = await t.newTask("kim");
  await reviewTask(t.conn, "kim", other.id, other.changedAt, spec);
  // "jo" asked first, and the second turn is still "kim"'s.
  const turns = [await claimReview(t.conn), await claimReview(t.conn)];
  assert.equal(await claimReview(t.conn), null);
  const owners = await t.pg.query<{ owner_id: string }>(
    "select owner_id from task_reviews where status = 'running' order by asked_at",
  );
  assert.deepEqual(
    owners.rows.map((r) => r.owner_id),
    ["jo", "kim"],
  );
  for (const claim of turns) await runReview(t.conn, claim!, live);
  await t.pg.query("delete from task_reviews where status = 'queued'");
});

test("frozen files count toward the account's storage, and deleting a task deletes them", async () => {
  const big = (name: string, letter: string) => [
    // Only its size is large. The contents would take the test half a minute.
    { name, golden: true, data: Buffer.from(letter), size: 3_600_000 },
  ];
  // Four drafts, and one more copy of a file for its frozen version: 18 MB.
  const drafts = [];
  for (const letter of "abcd")
    drafts.push(await t.newTask("lea", big(letter + ".txt", letter)));
  const ask = (task: Saved) =>
    reviewTask(t.conn, "lea", task.id, task.changedAt, plainSpec);
  assert.deepEqual(await ask(drafts[0]), { number: 1 });
  assert.match(JSON.stringify(await ask(drafts[1])), /up to 20 MB together/);
  // Nothing of a refused review is left behind.
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 1);
  assert.equal(await t.count("task_revisions where owner_id = 'lea'"), 1);
  // A second version with the same file takes almost no room.
  const later = await t.edit("lea", drafts[0], { golden: "More." });
  assert.deepEqual(await ask({ ...drafts[0], ...later }), { number: 2 });
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 1);
  // Uploads see the frozen files too.
  const from = { id: "", seen: "", nonce: randomUUID() };
  const more = await saveTask(
    t.conn,
    "lea",
    from,
    text,
    false,
    stored(big("e.txt", "e")),
  );
  assert.match(JSON.stringify(more), /up to 20 MB together/);
  // Another task with the same file keeps it.
  assert.equal(await deleteTask(t.conn, "lea", drafts[3].id), true);
  const twin = await t.newTask("lea", big("same.txt", "a"));
  assert.deepEqual(await ask(twin), { number: 1 });
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 1);
  await t.work();
  assert.equal(await deleteTask(t.conn, "lea", drafts[0].id), true);
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 1);
  assert.equal(await deleteTask(t.conn, "lea", twin.id), true);
  for (const table of [
    "task_blobs",
    "task_revisions",
    "task_revision_files",
    "task_reviews",
    "task_findings",
  ])
    assert.equal(await t.count(`${table} where owner_id = 'lea'`), 0, table);
  // The version before only deletes the task. The README has the rest, and
  // leaves the files that another version still needs.
  const last = await t.newTask("lea", big("old.txt", "z"));
  for (const task of [last, drafts[1]])
    assert.deepEqual(await ask(task), { number: 1 });
  await t.work();
  await t.pg.query("delete from ai_tasks where id = $1", [last.id]);
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 2);
  const others = await t.count("task_blobs where owner_id <> 'lea'");
  await t.pg.query(
    /^delete from task_blobs[^;]+/m.exec(readFileSync("README.md", "utf8"))![0],
  );
  assert.equal(await t.count("task_blobs where owner_id = 'lea'"), 1);
  assert.equal(await t.count("task_blobs"), others + 1);
});

// It has looked once and sleeps before the review is there. Then the database's
// signal wakes it up, or it looks again by itself.
for (const [owner, how, pollMs] of [
  ["max", "at once", 60_000],
  ["mia", "without the signal", 50],
] as const)
  test(`the worker's own loop picks a review up ${how}, and logs nothing about it`, async () => {
    const task = await t.newTask(owner, t.normal, { title: "Secret title" });
    const stop = new AbortController();
    const lines: string[] = [];
    const { wake, sleep } = workerWake();
    const asleep = Promise.withResolvers<void>();
    const deaf = pollMs > 50 ? await t.pg.listen(runChannel, wake) : () => {};
    const loop = runReviews(t.conn, {
      signal: stop.signal,
      log: (l) => lines.push(l),
      pollMs,
      wake,
      sleep: (ms) => {
        asleep.resolve();
        return sleep(ms);
      },
    });
    await asleep.promise;
    await reviewTask(t.conn, owner, task.id, task.changedAt, spec);
    for (let i = 0; i < 200 && !lines.length; i++)
      await new Promise((r) => setTimeout(r, 50));
    stop.abort();
    await loop;
    await deaf();
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^Review task: 19 checks done in \d+ ms, after \d+ ms in line\.$/,
    );
  });

test("a review calls no model, adds no try and spends nothing", async () => {
  // The files are opened in threads, which `calls` doesn't see. Nothing in
  // their code can reach another host or program.
  const { metafile, outputFiles } = buildSync({
    entryPoints: ["src/lib/review-thread.ts"],
    ...{ bundle: true, platform: "node", write: false, metafile: true },
  });
  const uses = Object.values(metafile.inputs)
    .flatMap((file) => file.imports)
    .flatMap((i) => (i.external ? [i.path.replace("node:", "")] : []));
  const harmless =
    /^(buffer|events|fs|os|path|stream|url|util|worker_threads|zlib)$/;
  assert.ok(uses.includes("worker_threads"));
  assert.deepEqual(
    uses.filter((name) => !harmless.test(name)),
    [],
  );
  assert.doesNotMatch(outputFiles[0].text, /\b(fetch|WebSocket)\(/);
  assert.equal(calls, 0);
  assert.equal(await t.count("ai_tries"), 0);
  assert.equal(await t.count("usage_limits"), 0);
  assert.equal(await monthSpendUsd(t.conn, "ann"), 0);
});

test("without the database update, tasks work as before", async () => {
  const old = await fixture(false);
  const at = old.conn;
  assert.equal(await hasReviews(at), false);
  const from = { id: "", seen: "", nonce: randomUUID() };
  const made = await saveTask(at, "ann", from, text, false, stored(t.normal));
  assert.ok("id" in made);
  assert.equal((await getTask(at, "ann", made.id))!.files.length, 7);
  assert.ok(await taskFile(at, "ann", made.id, "handoff.xlsx"));
  assert.equal(await reviewStamp(at, "ann", made.id), "");
  // The page shows a note for this code.
  const code = (e: { code?: string; cause?: { code?: string } }) =>
    (e.code ?? e.cause?.code) === "42P01";
  await assert.rejects(getReview(at, "ann", made.id), code);
  // The worker says so once and leaves the other work alone.
  const stop = new AbortController();
  const lines: string[] = [];
  const loop = runReviews(at, {
    signal: stop.signal,
    log: (l) => lines.push(l),
    pollMs: 10,
    ...workerWake(),
  });
  await new Promise((r) => setTimeout(r, 200));
  stop.abort();
  await loop;
  assert.deepEqual(lines, [
    "Review task: cannot read its queue (42P01). Retrying every 30 seconds.",
  ]);
  assert.equal(await deleteTask(at, "ann", made.id), true);
  assert.equal(await deleteTest(at, "ann", made.id), false);
  await old.pg.close();
});
