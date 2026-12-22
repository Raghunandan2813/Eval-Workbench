import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./database";
import { createAuthFixture } from "./auth-fixture.mjs";
import {
  checkOutcome,
  parseMinRate,
  passRate,
  workflowMinutes,
  workflowScript,
  workflowYaml,
  API_RPM,
  MAX_TOKENS,
  RUN_ID,
  TOKEN_PATTERN,
  type RunReport,
} from "../src/lib/ci";
import {
  createToken,
  deleteToken,
  listTokens,
  sweepApiCounters,
  tokenCaller,
} from "../src/lib/db/tokens";
import { ciChoices, datasetColumns, runReport } from "../src/lib/db/ci";
import { startChatbotRun } from "../src/lib/chatbot-runs";
import { CONNECTION_GONE, DATASET_GONE, startFailure } from "../src/lib/api";
import { ownerAccess } from "../src/lib/owner-access";
import {
  chatbotPauseKey,
  connectionSnapshot,
  createConnection,
} from "../src/lib/db/connections";
import {
  chatbotModel,
  compare,
  countChanges,
  totalsFor,
} from "../src/lib/eval";
import { placeholderNames, rowSlots } from "../src/lib/prompt";
import { submissionId } from "../src/lib/submission";
import { runProblem } from "../src/lib/quota";
import { demo } from "../src/lib/demo";
import type { Run } from "../src/lib/db/schema";

async function database(t: TestContext) {
  const f = await fixture();
  t.after(() => f.pg.close());
  return f;
}
type Conn = Awaited<ReturnType<typeof fixture>>["conn"];
type PG = Awaited<ReturnType<typeof fixture>>["pg"];

// A dataset with one row per answer. Null means no expected answer.
async function dataset(
  pg: PG,
  id: string,
  owner: string,
  answers: (string | null)[],
  columns: unknown = null,
) {
  await pg.query(
    "insert into datasets(id, owner_id, name, columns) values ($1, $2, $3, $4)",
    [id, owner, "Set " + id, columns === null ? null : JSON.stringify(columns)],
  );
  for (const [i, expected] of answers.entries())
    await pg.query(
      "insert into cases(id, dataset_id, input, expected, position) values ($1, $2, $3, $4, $5)",
      [id + ":" + i, id, "Question " + i, expected, i],
    );
}

async function connection(conn: Conn, owner: string, name = "Test bot") {
  const made = await createConnection(conn, owner, {
    name,
    format: "openai",
    url: "https://chatbot.example/v1/chat/completions",
    settings: { model: "test-model" },
    rpm: 30,
    timeoutMs: 30000,
  });
  assert.ok("id" in made, JSON.stringify(made));
  return made.id;
}

test("tokens are shown once, stored as a hash, named uniquely and limited per account", async (t) => {
  const { conn, pg } = await database(t);
  const made = await createToken(conn, "a", "GitHub Actions");
  assert.ok("token" in made);
  assert.match(made.token, TOKEN_PATTERN);
  const [row] = (
    await pg.query<{ token_hash: string; hint: string }>(
      "select token_hash, hint from api_tokens",
    )
  ).rows;
  assert.equal(
    row.token_hash,
    createHash("sha256").update(made.token).digest("hex"),
  );
  assert.equal(row.hint, made.token.slice(-4));
  // The token itself is kept nowhere.
  const stored = JSON.stringify(
    (await pg.query("select * from api_tokens")).rows,
  );
  assert.ok(!stored.includes(made.token));
  assert.ok(!stored.includes(made.token.slice(4, 40)));

  const other = await createToken(conn, "a", "Nightly");
  assert.ok("token" in other && other.token !== made.token);
  assert.deepEqual(await createToken(conn, "a", "GitHub Actions"), {
    problem:
      'You already have a token named "GitHub Actions". Choose another name.',
  });
  // Names are unique per account only.
  assert.ok("token" in (await createToken(conn, "b", "GitHub Actions")));
  // Requests at the same moment can't pass the limit.
  const burst = await Promise.all(
    Array.from({ length: 12 }, (_, i) => createToken(conn, "a", "Token " + i)),
  );
  assert.equal(burst.filter((x) => "token" in x).length, MAX_TOKENS - 2);
  for (const refused of burst.filter((x) => "problem" in x))
    assert.deepEqual(refused, {
      problem: "You can have up to 10 tokens. Delete one to make another.",
    });

  const list = await listTokens(conn, "a");
  assert.equal(list.length, MAX_TOKENS);
  assert.deepEqual(Object.keys(list[0]).sort(), [
    "createdAt",
    "hint",
    "id",
    "lastUsedAt",
    "name",
  ]);
  assert.equal(list[0].name, "GitHub Actions");
  assert.equal(list[0].hint, made.token.slice(-4));
  assert.match(list[0].createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d/);
  assert.equal(list[0].lastUsedAt, null);
  // Only the owner deletes a token, once.
  assert.equal(await deleteToken(conn, "b", list[0].id), false);
  assert.equal(await deleteToken(conn, "a", list[0].id), true);
  assert.equal(await deleteToken(conn, "a", list[0].id), false);
  assert.equal((await listTokens(conn, "a")).length, MAX_TOKENS - 1);
  assert.equal((await listTokens(conn, "b")).length, 1);
  assert.equal(await tokenCaller(conn, made.token), null);
  // A free place can be used again.
  assert.ok("token" in (await createToken(conn, "a", "GitHub Actions")));
});

test("a token finds its owner, notes its use at most once a minute and shares the account's allowance", async (t) => {
  const { conn, pg } = await database(t);
  const first = await createToken(conn, "a", "One");
  const second = await createToken(conn, "a", "Two");
  const theirs = await createToken(conn, "b", "Theirs");
  assert.ok("token" in first && "token" in second && "token" in theirs);
  const now = Date.UTC(2026, 11, 22, 15, 0, 10);
  for (const bad of [
    "",
    "wbk_",
    "Bearer " + first.token,
    first.token + "x",
    first.token.slice(0, -1),
    first.token.toUpperCase(),
    "wbk_" + "A".repeat(43),
  ])
    assert.equal(await tokenCaller(conn, bad, now), null, bad);
  assert.deepEqual(await tokenCaller(conn, first.token, now), {
    owner: "a",
    allowed: true,
    retryAfter: 50,
  });

  const age = async (name: string) =>
    (
      await pg.query<{ age: number | null }>(
        "select extract(epoch from now() - last_used_at)::float8 as age from api_tokens where name = $1",
        [name],
      )
    ).rows[0].age;
  assert.ok((await age("One"))! < 5);
  assert.equal(await age("Two"), null);
  // Within a minute the row isn't written again.
  await pg.exec(
    "update api_tokens set last_used_at = now() - interval '30 seconds' where name = 'One'",
  );
  await tokenCaller(conn, first.token, now);
  assert.ok(Math.abs((await age("One"))! - 30) < 5);
  await pg.exec(
    "update api_tokens set last_used_at = now() - interval '2 minutes' where name = 'One'",
  );
  await tokenCaller(conn, first.token, now);
  assert.ok((await age("One"))! < 5);

  // A new minute: both of a's tokens share API_RPM requests.
  const minute = now + 60_000;
  let allowed = 0;
  for (let i = 0; i < API_RPM + 5; i++) {
    const seen = await tokenCaller(
      conn,
      i % 2 ? first.token : second.token,
      minute,
    );
    assert.equal(seen?.owner, "a");
    assert.equal(seen?.retryAfter, 50);
    if (seen?.allowed) allowed++;
  }
  assert.equal(allowed, API_RPM);
  // Another account has its own allowance.
  assert.equal((await tokenCaller(conn, theirs.token, minute))?.allowed, true);
  // The next minute starts again.
  assert.equal(
    (await tokenCaller(conn, first.token, minute + 60_000))?.allowed,
    true,
  );

  // Ended minutes are removed. Other counters stay, even odd api: keys.
  await pg.exec(`insert into usage_limits(key, used) values
    ('auth:signin-account:1:x', 1), ('run:a:2026-12-22', 1),
    ('export:a:1', 1), ('api:abc:x', 1), ('api:', 1)`);
  await sweepApiCounters(conn, minute + 60_000);
  const keys = (
    await pg.query<{ key: string }>("select key from usage_limits")
  ).rows
    .map((r) => r.key)
    .sort();
  const end = (Math.floor((minute + 60_000) / 60_000) + 1) * 60;
  assert.deepEqual(keys, [
    "api:",
    `api:${end}:a`,
    "api:abc:x",
    "auth:signin-account:1:x",
    "export:a:1",
    "run:a:2026-12-22",
  ]);
});

const base: RunReport = {
  id: "r-11111111-2222-4333-8444-555555555555",
  label: "v2",
  status: "completed",
  datasetId: "d-1",
  datasetName: "Support FAQ",
  total: 200,
  completed: 200,
  answered: 200,
  passed: 180,
  topError: null,
};
const report = (extra: Partial<RunReport> = {}): RunReport => ({
  ...base,
  ...extra,
});
const counts = { Fixed: 3, Broken: 0, Unchanged: 190, Error: 7, lost: 0 };
const earlier = (extra: Partial<NonNullable<RunReport["baseline"]>> = {}) => ({
  id: "r-99999999-2222-4333-8444-555555555555",
  label: "v1",
  datasetId: "d-1",
  completed: true,
  changes: counts,
  ...extra,
});

test("a check passes only a finished run at or above the minimum with no lost answers", () => {
  // Still going: the progress, and nothing decided.
  assert.deepEqual(
    checkOutcome(report({ status: "queued", completed: 0 }), 8000, null),
    {
      state: "pending",
      lines: ["Queued: 0 of 200 rows done."],
    },
  );
  assert.deepEqual(
    checkOutcome(
      report({ status: "running", completed: 1, total: 1 }),
      null,
      null,
    ).lines,
    ["Running: 1 of 1 row done."],
  );
  assert.equal(
    checkOutcome(
      report({ status: "retrying", completed: 1500, total: 2000 }),
      null,
      null,
    ).lines[0],
    "Retrying: 1,500 of 2,000 rows done.",
  );
  assert.deepEqual(checkOutcome(report(), 8000, null), {
    state: "passed",
    lines: [
      "Passed: v2 on Support FAQ",
      "Pass rate 90% (180 of 200 rows), minimum 80%.",
    ],
  });
  // Exactly the minimum passes; just under fails, in whole numbers.
  assert.equal(
    checkOutcome(report({ passed: 160 }), 8000, null).state,
    "passed",
  );
  assert.deepEqual(checkOutcome(report({ passed: 159 }), 8000, null), {
    state: "failed",
    lines: [
      "Failed: v2 on Support FAQ",
      "Pass rate 79.5% (159 of 200 rows) is below the minimum of 80%.",
    ],
  });
  // 2 of 3 is 66.666…%: below 66.67%, and never shown as 66.7%.
  assert.deepEqual(
    checkOutcome(report({ completed: 3, answered: 3, passed: 2 }), 6667, null)
      .lines[1],
    "Pass rate 66.6% (2 of 3 rows) is below the minimum of 66.67%.",
  );
  assert.equal(
    checkOutcome(report({ completed: 3, answered: 3, passed: 2 }), 6666, null)
      .state,
    "passed",
  );
  // No minimum: any finished run passes.
  assert.deepEqual(checkOutcome(report({ passed: 0 }), null, null).lines, [
    "Passed: v2 on Support FAQ",
    "Pass rate 0% (0 of 200 rows).",
  ]);
  assert.equal(checkOutcome(report(), 0, null).state, "passed");
  assert.equal(
    checkOutcome(report({ passed: 199 }), 10000, null).state,
    "failed",
  );
  assert.equal(
    checkOutcome(report({ passed: 200 }), 10000, null).state,
    "passed",
  );
  // Request errors count against the rate, and are named.
  assert.deepEqual(
    checkOutcome(
      report({ answered: 190, passed: 170, label: null }),
      8000,
      null,
    ),
    {
      state: "passed",
      lines: [
        "Passed: Run 1111111 on Support FAQ",
        "Pass rate 85% (170 of 200 rows), minimum 80%.",
        "10 rows had request errors, which count as failures.",
      ],
    },
  );
  assert.deepEqual(
    checkOutcome(report({ completed: 0, answered: 0, passed: 0 }), null, null),
    {
      state: "failed",
      lines: ["Failed: v2 on Support FAQ", "The run has no results."],
    },
  );
  assert.deepEqual(
    checkOutcome(
      report({ status: "failed", topError: "HTTP 500" }),
      8000,
      null,
    ),
    {
      state: "failed",
      lines: ["Failed: v2 on Support FAQ", "The run stopped: HTTP 500"],
    },
  );
  assert.deepEqual(
    checkOutcome(report({ status: "failed" }), null, null).lines[1],
    "The run stopped.",
  );
});

test("a baseline must be another finished run of the same dataset, and nothing that passed in it may fail", () => {
  const id = earlier().id;
  const invalid = (r: RunReport) => checkOutcome(r, 8000, id);
  // Checked first, even while the run is still going.
  assert.deepEqual(invalid(report({ status: "running", baseline: null })), {
    state: "invalid",
    lines: ["Baseline run not found."],
  });
  assert.equal(
    invalid(report({ baseline: earlier({ id: base.id }) })).lines[0],
    "Choose a baseline other than the run being checked.",
  );
  assert.equal(
    invalid(report({ baseline: earlier({ datasetId: "d-2" }) })).lines[0],
    "The baseline run uses a different dataset.",
  );
  assert.equal(
    invalid(report({ baseline: earlier({ completed: false, changes: null }) }))
      .lines[0],
    "The baseline run isn't complete. Choose a completed run.",
  );
  assert.equal(
    checkOutcome(
      report({ status: "running", baseline: earlier({ changes: null }) }),
      8000,
      id,
    ).state,
    "pending",
  );
  assert.deepEqual(checkOutcome(report({ baseline: earlier() }), 8000, id), {
    state: "passed",
    lines: [
      "Passed: v2 on Support FAQ",
      "Pass rate 90% (180 of 200 rows), minimum 80%.",
      "No answer that passed in v1 fails now. 3 fixed.",
    ],
  });
  const changes = counts;
  assert.deepEqual(
    checkOutcome(
      report({ baseline: earlier({ changes: { ...changes, Broken: 1 } }) }),
      8000,
      id,
    ).lines,
    [
      "Failed: v2 on Support FAQ",
      "1 answer that passed in v1 fails in this run.",
      "Pass rate 90% (180 of 200 rows), minimum 80%.",
    ],
  );
  // Both reasons, and an answer lost to a request error counts too.
  assert.deepEqual(
    checkOutcome(
      report({
        passed: 100,
        baseline: earlier({
          label: null,
          changes: { ...changes, Broken: 1200, lost: 1 },
        }),
      }),
      8000,
      id,
    ),
    {
      state: "failed",
      lines: [
        "Failed: v2 on Support FAQ",
        "Pass rate 50% (100 of 200 rows) is below the minimum of 80%.",
        "1,200 answers that passed in Run 9999999 fail in this run.",
        "1 answer that passed in Run 9999999 got a request error in this run.",
      ],
    },
  );
  assert.equal(
    checkOutcome(
      report({ baseline: earlier({ changes: { ...changes, lost: 2 } }) }),
      null,
      id,
    ).lines[1],
    "2 answers that passed in v1 got request errors in this run.",
  );
});

test("settings in a check address are read strictly", () => {
  for (const [value, expected] of [
    [null, null],
    ["", null],
    ["0", 0],
    ["80", 8000],
    ["80.5", 8050],
    ["82.35", 8235],
    ["100", 10000],
    ["100.0", 10000],
    ["100.01", undefined],
    ["101", undefined],
    ["-1", undefined],
    [" 80", undefined],
    ["80%", undefined],
    ["1e2", undefined],
    ["80.123", undefined],
    ["abc", undefined],
    ["1000", undefined],
  ] as const)
    assert.equal(parseMinRate(value), expected, String(value));
  assert.equal(passRate(0, 0), null);
  assert.equal(passRate(1, 3), 33.3);
  assert.equal(passRate(2, 3), 66.6);
  assert.equal(passRate(200, 200), 100);
  assert.ok(RUN_ID.test(base.id));
  assert.ok(!RUN_ID.test("r-1"));
  assert.ok(!RUN_ID.test(base.id + "0"));
  assert.ok(!RUN_ID.test("sample-1"));
});

// A small seeded generator, so a failure can be replayed.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

test("check counts are the same as Compare's for any mix of answers, errors and missing rows", async (t) => {
  const { conn, pg } = await database(t);
  const rows = 40;
  await dataset(pg, "d-p", "a", Array(rows).fill("yes"));
  const next = random(7);
  for (let round = 0; round < 30; round++) {
    const make = (id: string, keep: number, status = "completed"): Run => ({
      id,
      datasetId: "d-p",
      model: "mock",
      grader: "exact",
      prompt: "{{input}}",
      status,
      createdAt: new Date().toISOString(),
      results: Array.from({ length: rows }, (_, i) => i)
        .filter(() => next() < keep)
        .map((i) => {
          const error = next() < 0.15 ? "HTTP 500" : null;
          return {
            id: id + "-" + i,
            runId: id,
            caseId: "d-p:" + i,
            output: "out",
            // Independent of the error, so rows that say both are covered.
            passed: next() < 0.6,
            error,
            latency: 10,
            tokensIn: 1,
            tokensOut: 1,
          };
        }),
    });
    const a = make(`r-a${round}`, 0.95);
    const b = make(`r-b${round}`, round % 3 ? 1 : 0.8);
    for (const r of [a, b]) {
      await pg.query(
        "insert into runs(id, dataset_id, owner_id, model, grader, prompt, status) values ($1, 'd-p', 'a', 'mock', 'exact', '{{input}}', $2)",
        [r.id, round % 5 === 4 ? "grouped:completed" : "completed"],
      );
      await pg.query(
        `insert into results(id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
        select x.id, x."runId", x."caseId", x.output, x.passed, x.error, 10, 1, 1
        from json_to_recordset($1::json) as x(id text, "runId" text, "caseId" text, output text, passed boolean, error text)`,
        [JSON.stringify(r.results)],
      );
    }
    const counts = countChanges(compare(a, b));
    const after = new Map(b.results.map((y) => [y.caseId, y]));
    const lost = a.results.filter((x) => {
      const y = after.get(x.caseId);
      return x.passed && !x.error && (!y || !!y.error);
    }).length;
    const seen = await runReport(conn, "a", b.id, a.id);
    assert.deepEqual(
      seen?.baseline?.changes,
      { ...counts, lost },
      "round " + round,
    );
    const totals = totalsFor(b.results);
    assert.equal(seen?.completed, totals.completed);
    assert.equal(seen?.answered, totals.answered);
    assert.equal(seen?.passed, totals.passed);
    assert.equal(seen?.total, rows);
    assert.equal(seen?.status, "completed");
  }
  // Nothing is compared until both runs are complete.
  await pg.exec(
    "update runs set status = 'chatbot:running' where id = 'r-b0'; update runs set status = 'chatbot:queued' where id = 'r-a1'",
  );
  const running = await runReport(conn, "a", "r-b0", "r-a0");
  assert.equal(running?.status, "running");
  assert.equal(running?.baseline?.changes, null);
  assert.equal(running?.baseline?.completed, true);
  const unfinished = await runReport(conn, "a", "r-b1", "r-a1");
  assert.equal(unfinished?.baseline?.completed, false);
  assert.equal(unfinished?.baseline?.changes, null);
  // Private: another account sees neither run.
  assert.equal(await runReport(conn, "b", "r-b2", "r-a2"), null);
  assert.equal(
    (await runReport(conn, "a", "r-b2", "r-missing"))?.baseline,
    null,
  );
  // Without a baseline the report has no baseline field.
  assert.ok(!("baseline" in (await runReport(conn, "a", "r-b2"))!));
  // A failed run names its most common error. Round 4 kept every row.
  await pg.exec(
    "update runs set status = 'failed' where id = 'r-b4'; update results set error = 'Timed out' where run_id = 'r-b4' and split_part(case_id, ':', 2)::int < 30",
  );
  const failed = await runReport(conn, "a", "r-b4");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.topError, "Timed out");
  assert.equal((await runReport(conn, "a", "r-b5"))?.topError, null);
});

test("CI starts a chatbot run like the run form, with the same ID, checks and allowances", async (t) => {
  const { conn, pg } = await database(t);
  await dataset(pg, "d-s", "a", ["Paris", "Rome", "Oslo"]);
  await dataset(pg, "d-open", "a", ["Paris", null, "Oslo"]);
  await dataset(pg, "d-theirs", "b", ["x"]);
  const bot = await connection(conn, "a");
  const theirs = await connection(conn, "b");
  const member = { role: "member" as const };
  const data = {
    datasetId: "d-s",
    model: chatbotModel(bot),
    prompt: "{{input}}",
    grader: "contains",
  };
  const started = await startChatbotRun(
    conn,
    "a",
    member,
    "key-1",
    data,
    "abc1234",
  );
  assert.ok("id" in started, JSON.stringify(started));
  assert.equal(started.replayed, false);
  assert.match(started.id, RUN_ID);
  // The same ID the run form has always made for these values.
  const snapshot = await connectionSnapshot(conn, "a", bot);
  assert.equal(
    started.id,
    submissionId("r", "a", "key-1", {
      ...data,
      mode: "independent",
      providerKeyId: null,
      settings: { connection: snapshot, label: "abc1234" },
    }),
  );
  const saved = (
    await pg.query<{
      status: string;
      settings: Run["settings"];
      owner_id: string;
    }>("select status, settings, owner_id from runs")
  ).rows;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "chatbot:queued");
  assert.equal(saved[0].owner_id, "a");
  assert.equal(saved[0].settings?.label, "abc1234");
  assert.equal(saved[0].settings?.connection?.version, 1);
  // A retry with the same key is the same run.
  assert.deepEqual(
    await startChatbotRun(conn, "a", member, "key-1", data, "abc1234"),
    { id: started.id, replayed: true },
  );
  assert.equal((await pg.query("select id from runs")).rows.length, 1);
  const unlabelled = await startChatbotRun(
    conn,
    "a",
    member,
    "key-2",
    data,
    "",
  );
  assert.ok("id" in unlabelled && unlabelled.id !== started.id);
  assert.equal(
    (
      await pg.query<{ settings: Run["settings"] }>(
        "select settings from runs where id = $1",
        ["id" in unlabelled ? unlabelled.id : ""],
      )
    ).rows[0].settings?.label,
    undefined,
  );

  const refused = async (
    extra: Partial<typeof data>,
    access: Parameters<typeof startChatbotRun>[2] = member,
    owner = "a",
  ) => {
    const result = await startChatbotRun(
      conn,
      owner,
      access,
      randomUUID(),
      { ...data, ...extra },
      "",
    );
    assert.ok("problem" in result, JSON.stringify(result));
    return { ...startFailure(result), kind: result.kind };
  };
  assert.deepEqual(await refused({ model: chatbotModel(randomUUID()) }), {
    status: 404,
    message: CONNECTION_GONE,
    kind: "missing",
  });
  assert.equal((await refused({ model: chatbotModel(theirs) })).status, 404);
  assert.deepEqual(await refused({}, { role: "viewer" }), {
    status: 403,
    message: "This account cannot start runs.",
    kind: "rejected",
  });
  assert.deepEqual(await refused({ datasetId: "d-theirs" }), {
    status: 404,
    message: DATASET_GONE,
    kind: "rejected",
  });
  assert.deepEqual(await refused({ datasetId: "d-missing" }), {
    status: 404,
    message: DATASET_GONE,
    kind: "rejected",
  });
  assert.deepEqual(await refused({ prompt: "Hello" }), {
    status: 400,
    message: "Include exactly one {{input}} in your prompt.",
    kind: "rejected",
  });
  assert.deepEqual(await refused({ datasetId: "d-open", grader: "exact" }), {
    status: 400,
    message:
      "Missing expected answers. Choose Valid JSON or upload expected answers.",
    kind: "rejected",
  });
  // Any answer is fine for Valid JSON.
  assert.ok(
    "id" in
      (await startChatbotRun(
        conn,
        "a",
        member,
        randomUUID(),
        { ...data, datasetId: "d-open", grader: "json_valid" },
        "",
      )),
  );
  // The demo dataset works too.
  assert.ok(
    "id" in
      (await startChatbotRun(
        conn,
        "a",
        member,
        randomUUID(),
        { ...data, datasetId: demo.id },
        "",
      )),
  );

  // The daily allowances apply, as in the app.
  await dataset(pg, "d-c", "c", ["x", "y", "z"]);
  const own = await connection(conn, "c");
  const once = { role: "member" as const, runs: 1 };
  const cData = { ...data, datasetId: "d-c", model: chatbotModel(own) };
  assert.ok(
    "id" in (await startChatbotRun(conn, "c", once, randomUUID(), cData, "")),
  );
  assert.deepEqual(await refused(cData, once, "c"), {
    status: 429,
    message: runProblem(0),
    kind: "rejected",
  });
  const cases = process.env.GLOBAL_DAILY_CASE_LIMIT;
  process.env.GLOBAL_DAILY_CASE_LIMIT = "2";
  try {
    const tooBig = await refused({});
    assert.equal(tooBig.status, 429);
    assert.match(tooBig.message, /^This run needs 3 cases\./);
  } finally {
    if (cases === undefined) delete process.env.GLOBAL_DAILY_CASE_LIMIT;
    else process.env.GLOBAL_DAILY_CASE_LIMIT = cases;
  }

  // A chatbot that asked for a long pause refuses new runs.
  const clock = Math.floor(
    (Date.now() - Date.parse("2025-01-01T00:00:00Z")) / 1000,
  );
  await pg.query("insert into usage_limits(key, used) values ($1, $2)", [
    chatbotPauseKey(bot),
    clock + 3600,
  ]);
  const paused = await refused({});
  assert.equal(paused.status, 409);
  assert.equal(paused.kind, "paused");
  assert.match(paused.message, /^This chatbot asked WorkBench to wait/);

  // A database that can't answer gives a retryable reply.
  const down = {
    select: () => {
      throw Error("down");
    },
  } as unknown as Conn;
  const failed = await startChatbotRun(down, "a", member, "key-9", data, "");
  assert.ok("problem" in failed);
  assert.deepEqual(startFailure(failed), {
    status: 503,
    message: "Could not confirm the run. Retry with the same Idempotency-Key.",
    headers: { "Retry-After": "5" },
  });
  for (const [problem, status] of [
    [
      "That chatbot connection changed or was deleted. Refresh and choose it again.",
      409,
    ],
    ["This submission is unavailable. Open a new run form.", 409],
  ] as const)
    assert.equal(startFailure({ problem, kind: "rejected" }).status, status);
});

test("the workflow builder offers the owner's datasets and finished runs, and the default message fits the columns", async (t) => {
  const { conn, pg } = await database(t);
  const columns = {
    inputs: ["Question", "Con{text}"],
    answers: ["expected"],
    outputs: [],
  };
  await dataset(pg, "d-plain", "a", ["x", "y"]);
  await dataset(pg, "d-multi", "a", ["x"], columns);
  await dataset(pg, "d-theirs", "b", ["x"]);
  assert.equal(await datasetColumns(conn, "a", "d-plain"), null);
  assert.deepEqual(await datasetColumns(conn, "a", "d-multi"), columns);
  assert.equal(await datasetColumns(conn, "a", "d-theirs"), undefined);
  assert.equal(await datasetColumns(conn, "a", "d-missing"), undefined);
  assert.equal(await datasetColumns(conn, "a", demo.id), null);
  assert.equal(rowSlots([], []), "{{input}}");
  assert.equal(
    rowSlots(["Question"], placeholderNames(["Question"])),
    "{{question}}",
  );
  assert.equal(
    rowSlots(columns.inputs, placeholderNames(columns.inputs)),
    "Question: {{question}}\nContext: {{con_text}}",
  );

  await pg.exec(`insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, settings, created_at) values
    ('r-1', 'd-plain', 'a', 'chatbot:x', 'contains', '{{input}}', 'completed', '{"label": "v1", "connection": {"id": "x", "version": 1, "name": "Bot", "rpm": 30, "timeoutMs": 30000}}', now() - interval '2 minutes'),
    ('r-2', 'd-plain', 'a', 'mock', 'exact', '{{input}}', 'grouped:completed', null, now() - interval '1 minute'),
    ('r-3', 'd-plain', 'a', 'chatbot:x', 'contains', '{{input}}', 'chatbot:running', null, now()),
    ('r-4', 'd-plain', 'a', 'chatbot:x', 'contains', '{{input}}', 'failed', null, now()),
    ('r-5', 'd-theirs', 'b', 'mock', 'exact', '{{input}}', 'completed', null, now())`);
  const choices = await ciChoices(conn, "a");
  assert.deepEqual(choices.datasets.map((d) => [d.id, d.count]).sort(), [
    ["d-multi", 1],
    ["d-plain", 2],
  ]);
  assert.deepEqual(
    choices.runs.map((r) => [r.id, r.label, r.connection, r.model]),
    [
      ["r-2", null, null, "mock"],
      ["r-1", "v1", "Bot", "chatbot:x"],
    ],
  );
  assert.deepEqual(await ciChoices(conn, "nobody"), { datasets: [], runs: [] });
});

test("a token's owner is read with the secret key, kept for a minute, and never guessed", async (t) => {
  const auth = createAuthFixture(5);
  const server = http.createServer((req, res) =>
    auth.handle(req, res).catch(() => res.writeHead(500).end()),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SECRET_KEY,
  };
  t.after(() => {
    server.close();
    for (const [name, value] of [
      ["SUPABASE_URL", env.url],
      ["SUPABASE_SECRET_KEY", env.key],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  // Far from the real clock, so no earlier answer is reused.
  const start = Date.now() + 365 * 24 * 3600_000;

  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  assert.equal(await ownerAccess("user-1", start), "unavailable");
  process.env.SUPABASE_URL = url;
  process.env.SUPABASE_SECRET_KEY = "sb_secret_fixture";
  // A failed check isn't kept.
  assert.deepEqual(await ownerAccess("user-1", start), {
    access: { role: "member" },
  });
  auth.find("user-2@example.invalid").workbench = { role: "viewer", runs: 0 };
  auth.find("user-3@example.invalid").workbench = { role: "boss" };
  auth.find("user-4@example.invalid").bannedUntil = "2999-01-01T00:00:00Z";
  auth.find("user-5@example.invalid").bannedUntil = "2000-01-01T00:00:00Z";
  assert.deepEqual(await ownerAccess("user-2", start), {
    access: { role: "viewer", runs: 0 },
  });
  assert.deepEqual(await ownerAccess("user-3", start), {
    access: { role: "disabled" },
  });
  assert.deepEqual(await ownerAccess("user-4", start), {
    access: { role: "disabled" },
  });
  assert.deepEqual(await ownerAccess("user-5", start), {
    access: { role: "member" },
  });
  assert.equal(await ownerAccess("user-99", start), "missing");
  assert.equal(await ownerAccess("../settings", start), "missing");
  // An account that never confirmed its email.
  const signup = await fetch(
    url + "/auth/v1/signup?redirect_to=http://127.0.0.1/auth/callback",
    {
      method: "POST",
      body: JSON.stringify({
        email: "new-1@example.invalid",
        password: "fixture-only-new",
      }),
    },
  );
  const { id: fresh } = (await signup.json()) as { id: string };
  assert.equal(await ownerAccess(fresh, start), "missing");

  // Kept for a minute, then read again.
  const reads = auth.stats.adminReads;
  auth.find("user-1@example.invalid").workbench = { role: "disabled" };
  assert.deepEqual(await ownerAccess("user-1", start + 30_000), {
    access: { role: "member" },
  });
  assert.equal(auth.stats.adminReads, reads);
  assert.deepEqual(await ownerAccess("user-1", start + 61_000), {
    access: { role: "disabled" },
  });
  assert.equal(auth.stats.adminReads, reads + 1);
  // Requests at the same moment share one read.
  const together = await Promise.all(
    Array.from({ length: 5 }, () => ownerAccess("user-2", start + 200_000)),
  );
  assert.equal(new Set(together).size, 1);
  assert.equal(auth.stats.adminReads, reads + 2);

  // A wrong key or an unreachable service is never read as "no access".
  process.env.SUPABASE_SECRET_KEY = "not-a-secret-key";
  assert.equal(await ownerAccess("user-1", start + 400_000), "unavailable");
  process.env.SUPABASE_SECRET_KEY = "sb_secret_fixture";
  process.env.SUPABASE_URL = "http://127.0.0.1:1";
  assert.equal(await ownerAccess("user-1", start + 400_000), "unavailable");
  process.env.SUPABASE_URL = url;
  assert.deepEqual(await ownerAccess("user-1", start + 400_000), {
    access: { role: "disabled" },
  });
});

test("the workflow script stops with its reason in the log, on the summary page and as an annotation", (t) => {
  const bash = [
    process.env.BASH_BIN,
    "C:/Program Files/Git/bin/bash.exe",
    "/usr/bin/bash",
    "/bin/bash",
  ].find((path) => path && existsSync(path));
  if (!bash) return t.skip("bash not found");
  // The script up to the end of stop(), then one call to it.
  const end = workflowScript.indexOf("}", workflowScript.indexOf("stop() {"));
  const dir = mkdtempSync(join(tmpdir(), "workbench-stop-"));
  const stop = (call: string) => {
    const summary = join(dir, "summary.md");
    rmSync(summary, { force: true });
    const run = spawnSync(
      bash,
      ["-c", [...workflowScript.slice(0, end + 1), call].join("\n")],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          WORKBENCH_URL: "https://workbench.example",
          WORKBENCH_TOKEN: "",
          GITHUB_STEP_SUMMARY: summary,
        },
      },
    );
    assert.equal(run.status, 1, run.stderr);
    return { log: run.stdout, summary: readFileSync(summary, "utf8") };
  };
  try {
    // A failed check: the log and the summary keep the text as it is. The
    // annotation is one line: GitHub reads %0A as a new line and %25 as a
    // percent sign.
    const reason = [
      "Failed: abc1234 on Set [1]",
      "Pass rate 50% (1 of 2 rows) is below the minimum of 80%.",
      "https://workbench.example/runs/r-1?a=1&b=2",
    ].join("\n");
    writeFileSync(join(dir, "reason.txt"), reason + "\n");
    const failed = stop('stop "$(cat reason.txt)"');
    assert.equal(
      failed.log,
      reason +
        "\n::error title=WorkBench::Failed: abc1234 on Set [1]%0APass rate 50%25 (1 of 2 rows) is below the minimum of 80%25.%0Ahttps://workbench.example/runs/r-1?a=1&b=2\n",
    );
    assert.equal(failed.summary, reason + "\n");
    // A carriage return never reaches the annotation.
    const windows = stop("stop $'one\\r\\ntwo'");
    assert.equal(
      windows.log,
      "one\r\ntwo\n::error title=WorkBench::one%0Atwo\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the workflow file has the choices as quoted values, the token only as a secret, and a safe script", () => {
  const yaml = workflowYaml({
    site: "https://workbench.example",
    dataset: "d-11111111-2222-4333-8444-555555555555",
    connection: "0f8fad5b-d9cb-469f-a165-70867728950e",
    minRate: "80",
    baseline: "",
    minutes: workflowMinutes(1000, 30),
  });
  const lines = yaml.split("\n");
  assert.equal(lines.at(-1), "");
  assert.ok(!yaml.includes("\t"));
  assert.ok(!yaml.includes("wbk_"));
  for (const line of [
    "on:",
    "  pull_request:",
    "    timeout-minutes: 60",
    '          WORKBENCH_URL: "https://workbench.example"',
    "          WORKBENCH_TOKEN: ${{ secrets.WORKBENCH_TOKEN }}",
    '          DATASET: "d-11111111-2222-4333-8444-555555555555"',
    '          CONNECTION: "0f8fad5b-d9cb-469f-a165-70867728950e"',
    '          MIN_PASS_RATE: "80"',
    '          BASELINE: ""',
    "        run: |",
  ])
    assert.ok(lines.includes(line), line);
  // Every script line is inside the run block, unchanged.
  const script = lines.slice(lines.indexOf("        run: |") + 1, -1);
  assert.deepEqual(
    script.map((line) => line.slice(10)),
    workflowScript,
  );
  assert.ok(script.every((line) => line.startsWith("          ")));
  const text = workflowScript.join("\n");
  assert.ok(
    text.includes('-H "Idempotency-Key: $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"'),
  );
  assert.ok(text.includes('"${LABEL:0:7}"'));
  assert.ok(text.includes("  sleep 20"));
  // Every way the job fails goes through stop(), which shows the reason on
  // the summary page and as an annotation, not only in the log.
  assert.equal(text.match(/exit 1/g)?.length, 1);
  assert.ok(text.includes('    422) stop "$(cat check.txt)" ;;'));
  assert.ok(text.includes('  echo "::error title=WorkBench::$note"'));
  // A quote in a value can't end the YAML string.
  assert.ok(
    workflowYaml({
      site: 'https://x.example/"\nevil: 1',
      dataset: "d",
      connection: "c",
      minRate: "",
      baseline: "",
      minutes: 15,
    }).includes('WORKBENCH_URL: "https://x.example/\\"\\nevil: 1"'),
  );
  assert.equal(workflowMinutes(100, 30), 15);
  assert.equal(workflowMinutes(1000, 30), 60);
  assert.equal(workflowMinutes(10000, 30), 360);
  assert.equal(workflowMinutes(1000, 600), 15);
  assert.equal(workflowMinutes(0, 0), 15);
});
