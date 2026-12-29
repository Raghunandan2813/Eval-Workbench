import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { runReview, claimReview } from "../src/lib/db/review-worker";
import {
  acceptFinding,
  getReview,
  reviewStamp,
  reviewStampOf,
  reviewTask,
} from "../src/lib/db/reviews";
import { deleteTask, getTask, taskFile } from "../src/lib/db/tasks";
import { conclude, stateOf } from "../src/lib/review";
import { live, setup, spec, text } from "./review-setup";

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(() => t.pg.close());

test("a review freezes the task, runs its checks and shows progress", async () => {
  const task = await t.newTask("ann");
  assert.equal(await reviewStamp(t.conn, "ann", task.id), "");
  assert.deepEqual(
    await reviewTask(t.conn, "ann", task.id, task.changedAt, spec),
    { number: 1 },
  );
  let seen = await t.report("ann", task.id);
  assert.equal(seen.status, "queued");
  // The checks of the texts are there at once, the others are outstanding.
  assert.equal(seen.of("checking").length, 7 + 12);
  assert.ok(seen.of("pass").includes("T-01"));
  assert.equal(
    conclude(seen.findings.filter((f) => f.part === "answer")),
    "checking",
  );
  const waiting = reviewStampOf(seen);
  assert.equal(waiting, await reviewStamp(t.conn, "ann", task.id));
  const [{ status, checks }] = await t.work();
  assert.deepEqual([status, checks], ["done", 19]);
  seen = await t.report("ann", task.id);
  assert.equal(seen.status, "done");
  assert.notEqual(reviewStampOf(seen), waiting);
  assert.equal(reviewStampOf(seen), await reviewStamp(t.conn, "ann", task.id));
  assert.deepEqual(seen.of("checking"), []);
  assert.deepEqual(seen.of("fail"), []);
  assert.deepEqual(seen.of("review"), ["RI-12"]);
  assert.deepEqual(seen.of("untested"), [
    "D-01",
    "E-01",
    "P-01",
    "Q-01",
    "RI-11",
    "S-01",
    "U-01",
  ]);
  assert.match(
    seen.rule("RI-09").reason,
    /14 records, 2 transfers, 19 units moved, 8 open records/,
  );
  // Required evidence is missing, so neither the task nor its answer is ready.
  for (const part of ["ready", "answer", "similar", "hard"])
    assert.equal(
      conclude(seen.findings.filter((f) => f.part === part)),
      "untested",
      part,
    );
});

test("the same content is one version, whatever is clicked", async () => {
  const task = await t.newTask("bob");
  const click = () => reviewTask(t.conn, "bob", task.id, task.changedAt, spec);
  assert.deepEqual(
    await Promise.all([click(), click(), click()]),
    Array(3).fill({ number: 1 }),
  );
  const mine = "where owner_id = 'bob'";
  assert.equal(await t.count("task_revisions " + mine), 1);
  assert.equal(await t.count("task_reviews " + mine), 1);
  await t.work();
  // Asked again when it's done: the same report, and nothing runs.
  assert.deepEqual(await click(), { number: 1 });
  assert.equal(await claimReview(t.conn), null);

  // Another prompt is another version. Nothing about its files has changed, so
  // their results are there without opening them again.
  const later = await t.edit("bob", task, {
    prompt: text.prompt + " Keep it short.",
  });
  assert.deepEqual(
    await reviewTask(t.conn, "bob", task.id, later.changedAt, spec),
    { number: 2 },
  );
  assert.equal(await claimReview(t.conn), null);
  let seen = await t.report("bob", task.id);
  assert.deepEqual(
    [seen.number, seen.status, seen.versions.length],
    [2, "done", 2],
  );
  assert.equal(seen.rule("RI-03").conclusion, "pass");
  assert.equal(await t.count("task_blobs " + mine), 7);

  // A new golden workbook: only that file and the rules that use it run.
  const fixed = await t.edit("bob", later, {}, t.golden(t.wrong));
  assert.deepEqual(
    await reviewTask(t.conn, "bob", task.id, fixed.changedAt, spec),
    { number: 3 },
  );
  assert.equal((await t.work())[0].checks, 1 + 12);
  seen = await t.report("bob", task.id);
  assert.deepEqual(seen.of("fail"), ["RI-03"]);
  assert.match(
    seen.rule("RI-03").examples[0].join(),
    /handoff.xlsx.*closing 12 for K-102 at SH-2,13/,
  );
  assert.equal(await t.count("task_blobs " + mine), 8);
  // The first version still has its own text, file and result.
  const first = await t.report("bob", task.id, 1);
  assert.equal(first.prompt, text.prompt);
  assert.equal(first.rule("RI-03").conclusion, "pass");
  const file = (v?: number) =>
    taskFile(t.conn, "bob", task.id, "handoff.xlsx", v);
  assert.ok(t.golden(t.normal)[0].data.equals((await file(1))!));
  assert.ok(t.golden(t.wrong)[0].data.equals((await file(3))!));
  assert.ok(t.golden(t.wrong)[0].data.equals((await file())!));
  // Back to the first text: its version is the current one again.
  const back = await t.edit("bob", fixed, {}, t.golden(t.normal));
  assert.deepEqual(
    await reviewTask(t.conn, "bob", task.id, back.changedAt, spec),
    { number: 1 },
  );
  assert.equal((await t.report("bob", task.id)).number, 1);
  assert.equal(await getReview(t.conn, "bob", task.id, 9), null);
});

test("an edit during a review leaves the report with its own version", async () => {
  const task = await t.newTask("cat");
  await reviewTask(t.conn, "cat", task.id, task.changedAt, spec);
  const claim = (await claimReview(t.conn))!;
  const later = await t.edit(
    "cat",
    task,
    { golden: "Another answer." },
    t.golden(t.wrong),
  );
  await runReview(t.conn, claim, live);
  const seen = await t.report("cat", task.id);
  assert.equal(seen.golden, text.golden);
  assert.equal(seen.rule("RI-03").conclusion, "pass");
  // The page compares these two to say that the task was changed since.
  assert.notEqual(
    seen.seen,
    (await getTask(t.conn, "cat", task.id))!.changedAt,
  );
  // A tab with the text before the edit can't start a review of the new one.
  const stale = await reviewTask(t.conn, "cat", task.id, task.changedAt, spec);
  assert.match(
    (stale as { problem: string }).problem,
    /changed in another tab/,
  );
  assert.equal(await t.count("task_revisions where owner_id = 'cat'"), 1);
  assert.deepEqual(
    await reviewTask(t.conn, "cat", task.id, later.changedAt, spec),
    { number: 2 },
  );
  await t.work();
});

test("nobody else can read, start or answer a review", async () => {
  const task = await t.newTask("dan");
  await reviewTask(t.conn, "dan", task.id, task.changedAt, spec);
  await t.work();
  const { reviewId } = await t.report("dan", task.id);
  assert.match(
    JSON.stringify(
      await reviewTask(t.conn, "eve", task.id, task.changedAt, spec),
    ),
    /deleted/,
  );
  assert.equal(await getReview(t.conn, "eve", task.id), null);
  assert.equal(await getReview(t.conn, "eve", task.id, 1), null);
  assert.equal(await reviewStamp(t.conn, "eve", task.id), "");
  assert.equal(await taskFile(t.conn, "eve", task.id, "handoff.xlsx", 1), null);
  const at = { review: reviewId, rule: "RI-12", place: "" };
  assert.equal(await acceptFinding(t.conn, "eve", at, "mine now"), false);
  assert.equal(await deleteTask(t.conn, "eve", task.id), false);
  // Results of one account are never used for another, and a file that both
  // have is stored for each.
  const same = await t.newTask("eve");
  await reviewTask(t.conn, "eve", same.id, same.changedAt, spec);
  assert.equal((await t.work())[0].checks, 19);
  assert.equal(await t.count("task_blobs where owner_id = 'eve'"), 7);
  // The database itself refuses a link to another account's version or file.
  const steal = `insert into task_revision_files select revision_id, 'eve', 'x' || name, golden, hash from task_revision_files where owner_id = 'dan' limit 1`;
  await assert.rejects(t.pg.query(steal), /foreign key/);
  for (const table of [
    "task_blobs",
    "task_revisions",
    "task_revision_files",
    "task_reviews",
    "task_findings",
  ]) {
    const { rows } = await t.pg.query<{ on: boolean }>(
      `select relrowsecurity as on from pg_class where relname = '${table}'`,
    );
    assert.deepEqual(rows, [{ on: true }], table);
  }
});

test("only an open question can be accepted, with a reason, and it stays what it is", async () => {
  const task = await t.newTask("fay", t.wrong);
  await reviewTask(t.conn, "fay", task.id, task.changedAt, {
    ...spec,
    proof: [],
  });
  await t.work();
  const seen = await t.report("fay", task.id);
  const at = (rule: string) => ({ review: seen.reviewId, rule, place: "" });
  const yes = "I went through the lines with a colleague.";
  // Pass, fail, untested, and one that isn't there.
  for (const rule of ["T-01", "RI-03", "RI-11", "P-01", "X-99"])
    assert.equal(
      await acceptFinding(t.conn, "fay", at(rule), yes),
      false,
      rule,
    );
  const before = seen.rule("R-02");
  assert.equal(await acceptFinding(t.conn, "fay", at("R-02"), yes), true);
  assert.equal(await acceptFinding(t.conn, "fay", at("R-02"), "again"), false);
  const now = (await t.report("fay", task.id)).rule("R-02");
  assert.ok(now.acceptedAt);
  assert.deepEqual(now, {
    ...before,
    acceptedAt: now.acceptedAt,
    acceptedNote: yes,
  });
  assert.equal(stateOf(now), "accepted");
  // Past the app, the database still refuses.
  const set = (rule: string, change: string) =>
    t.pg.query(
      `update task_findings set ${change} where review_id = '${seen.reviewId}' and rule = '${rule}'`,
    );
  const accept = "accepted_at = now(), accepted_note =";
  for (const [rule, change] of [
    ["RI-12", accept + " ''"],
    ["RI-03", accept + " 'fine'"],
    ["RI-11", accept + " 'fine'"],
    ["RI-12", "severity = 'critical', " + accept + " 'fine'"],
    ["RI-11", "conclusion = 'pass'"],
    ["RI-12", "conclusion = 'maybe'"],
  ])
    await assert.rejects(set(rule, change), /task_finding_/, rule + change);
  // The reason belongs to one version. Changed content asks again.
  const later = await t.edit("fay", task, { golden: "New." });
  await reviewTask(t.conn, "fay", task.id, later.changedAt, {
    ...spec,
    proof: [],
  });
  assert.equal(
    stateOf((await t.report("fay", task.id)).rule("R-02")),
    "review",
  );
});
