import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import { CHART_RUNS, workspace } from "../src/lib/db/store";
import {
  claimableStatuses,
  completedStatuses,
  displayStatus,
} from "../src/lib/db/queue-status";
import {
  MAX_FILTER_TEXT,
  filterParams,
  readFilter,
  runMatches,
  shownStatus,
  type RunFilter,
} from "../src/lib/run-filter";
import { demo, samples } from "../src/lib/demo";
import { measuresFor } from "../src/lib/eval";
import { rowReason } from "../src/lib/why";
import { sql } from "drizzle-orm";

const bot = "chatbot:0f8e2d4c-1a2b-4c3d-8e9f-0123456789ab";

test("SQL shows the same status as displayStatus for every stored status", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const stored = [
    ...claimableStatuses,
    ...completedStatuses,
    "failed",
    "grouped:failed",
    "large:failed",
    "v2:failed",
    "decision:large:failed",
  ];
  const { rows } = (await conn.execute(
    sql`select s, ${shownStatus(sql`s`)} as shown from unnest(${sql.raw(
      "array[" + stored.map((s) => `'${s}'`).join(",") + "]",
    )}) s`,
  )) as unknown as { rows: { s: string; shown: string }[] };
  assert.equal(rows.length, stored.length);
  for (const { s, shown } of rows) assert.equal(shown, displayStatus(s), s);
});

test("the Runs filter finds the same runs in SQL as in memory", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  await pg.exec(`
    insert into datasets(id, owner_id, name) values
      ('d-bill', 'me', 'Billing tickets'), ('d-wx', 'me', 'Weather QA 100%'),
      ('d-theirs', 'other', 'Billing tickets');
    insert into datasets(id, owner_id, name) values ('support', 'demo', 'Support ticket routing');
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, settings, created_at) values
      ('r-aaaa1111-0000', 'd-bill', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}', 'completed', '{"label":"v2 · shorter prompt"}', '2026-05-01T10:00Z'),
      ('r-bbbb2222-0000', 'd-bill', 'me', 'openai/gpt-oss-120b', 'exact', '{{input}}', 'grouped:completed', null, '2026-05-01T10:01Z'),
      ('r-cccc3333-0000', 'd-wx', 'me', 'gemini-3.5-flash-lite', 'contains', '{{input}}', 'large:failed', null, '2026-05-01T10:02Z'),
      ('r-dddd4444-0000', 'd-wx', 'me', 'gemini-decision-2', 'exact', '{}', 'decision:grouped:queued', '{"label":"baseline"}', '2026-05-01T10:03Z'),
      ('r-eeee5555-0000', 'd-bill', 'me', '${bot}', 'contains', '{{input}}', 'chatbot:retrying', '{"connection":{"id":"x","version":1,"name":"Support bot","rpm":30,"timeoutMs":30000}}', '2026-05-01T10:04Z'),
      ('r-ffff6666-0000', 'd-wx', 'me', 'uploaded:answer_col', 'regex', '{}', 'completed', null, '2026-05-01T10:05Z'),
      ('r-gggg7777-0000', 'support', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}', 'v2:running', null, '2026-05-01T10:06Z'),
      ('r-hhhh8888-0000', 'd-bill', 'me', 'llama-3.1-8b-instant', 'exact', '{{input}}', 'failed', null, '2026-05-01T10:07Z'),
      ('r-jjjj0000-0000', 'd-wx', 'me', 'claude-haiku-5-5', 'exact', '{{input}}', 'ai:running', '{"price":{"input":0.1,"output":0.5}}', '2026-05-01T10:09Z'),
      ('r-iiii9999-0000', 'd-theirs', 'other', 'openai/gpt-oss-20b', 'exact', '{{input}}', 'completed', '{"label":"v2 · shorter prompt"}', '2026-05-01T10:08Z');
  `);
  const all = await workspace("me", { section: "runs", page: 1 }, conn);
  const mine = all.runs.filter((r) => r.id.startsWith("r-"));
  assert.equal(mine.length, 9);
  const named = (id: string) =>
    all.ds.find((d) => d.id === id)?.name ?? (id === demo.id ? demo.name : "");
  const cases: RunFilter[] = [
    { status: "completed" },
    { status: "active" },
    { status: "failed" },
    { model: "openai/gpt-oss-20b" },
    { model: bot },
    { model: "nothing" },
    ...[
      "GPT-OSS 20B",
      "gpt",
      "120b",
      "support bot",
      "Chatbot · Support",
      "deleted connection",
      "billing",
      "Weather QA 100%",
      "100%",
      "%",
      "_",
      "answer_col",
      "Uploaded · answer",
      "gemini decision",
      "flash-lite",
      "Support ticket",
      "v2 ·",
      "SHORTER",
      "baseline",
      "Run aaaa111",
      "bbbb222",
      "r-cccc",
      "llama",
      "claude haiku 5.5",
      "haiku-5",
      "zzz",
      "tickets\nWeather",
    ].map((text) => ({ text })),
    { status: "completed", text: "billing" },
    { status: "failed", model: "llama-3.1-8b-instant" },
    { status: "active", text: "support" },
  ];
  for (const filter of cases) {
    const view = await workspace(
      "me",
      { section: "runs", page: 1, filter },
      conn,
    );
    const label = JSON.stringify(filter);
    const found = view.runs.filter((r) => r.id.startsWith("r-"));
    assert.deepEqual(
      found.map((r) => r.id),
      mine
        .filter((r) => runMatches(r, named(r.datasetId), filter))
        .map((r) => r.id),
      label,
    );
    assert.ok(!found.some((r) => r.id === "r-iiii9999-0000"), label);
    // The samples follow the same rules.
    assert.deepEqual(
      view.runs.filter((r) => r.id.startsWith("sample")),
      samples.filter((r) => runMatches(r, demo.name, filter)),
      label,
    );
  }
  // Spot checks, so the shared rules themselves are right.
  const ids = async (filter: RunFilter) =>
    (await workspace("me", { section: "runs", page: 1, filter }, conn)).runs
      .map((r) => r.id)
      .filter((id) => id.startsWith("r-"))
      .map((id) => id.slice(2, 6));
  assert.deepEqual(await ids({ status: "completed" }), [
    "ffff",
    "bbbb",
    "aaaa",
  ]);
  assert.deepEqual(await ids({ status: "active" }), [
    "jjjj",
    "gggg",
    "eeee",
    "dddd",
  ]);
  assert.deepEqual(await ids({ status: "failed" }), ["hhhh", "cccc"]);
  assert.deepEqual(await ids({ text: "GPT-OSS 20B" }), ["gggg", "aaaa"]);
  assert.deepEqual(await ids({ text: "chatbot · support" }), ["eeee"]);
  assert.deepEqual(await ids({ text: "Support ticket" }), ["gggg"]);
  assert.deepEqual(await ids({ text: "Claude Haiku 5.5" }), ["jjjj"]);
  assert.deepEqual(await ids({ text: "%" }), ["jjjj", "ffff", "dddd", "cccc"]);
  assert.deepEqual(await ids({ text: "_" }), ["ffff"]);
  assert.deepEqual(await ids({ text: "run aaaa111" }), ["aaaa"]);
  assert.deepEqual(await ids({ text: "zzz" }), []);
  assert.deepEqual(
    (
      await workspace(
        "me",
        { section: "runs", page: 1, filter: { text: "zzz" } },
        conn,
      )
    ).runs,
    [],
  );
  // Another account's runs never match, whatever the filter.
  const theirs = await workspace(
    "other",
    { section: "runs", page: 1, filter: { text: "billing" } },
    conn,
  );
  assert.deepEqual(
    theirs.runs.filter((r) => r.id.startsWith("r-")).map((r) => r.id),
    ["r-iiii9999-0000"],
  );
  // Other pages ignore a filter.
  for (const view of [
    { section: "" },
    { section: "compare" },
    { section: "runs", id: "r-aaaa1111-0000" },
  ])
    assert.deepEqual(
      await workspace(
        "me",
        { page: 1, ...view, filter: { text: "zzz" } },
        conn,
      ),
      await workspace("me", { page: 1, ...view }, conn),
      view.section,
    );
});

test("a filtered list pages through matches only", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  await pg.exec(`
    insert into datasets(id, owner_id, name) values ('d-p', 'me', 'Paged');
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      select 'r-' || lpad(n::text, 3, '0'), 'd-p', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}',
        case when n % 2 = 0 then 'completed' else 'failed' end,
        timestamp '2026-02-01' + n * interval '1 minute'
      from generate_series(1, 40) n;
  `);
  const page = (n: number) =>
    workspace(
      "me",
      { section: "runs", page: n, filter: { status: "failed" } },
      conn,
    );
  const first = await page(1);
  assert.equal(first.more, true);
  const own = (v: Awaited<ReturnType<typeof page>>) =>
    v.runs.filter((r) => r.id.startsWith("r-")).map((r) => r.id);
  assert.deepEqual(own(first).slice(0, 2), ["r-039", "r-037"]);
  assert.equal(own(first).length, 12);
  const second = await page(2);
  assert.equal(second.more, false);
  assert.deepEqual(own(second), [
    "r-015",
    "r-013",
    "r-011",
    "r-009",
    "r-007",
    "r-005",
    "r-003",
    "r-001",
  ]);
  // Failed runs only, so no sample is listed.
  assert.ok(!first.runs.some((r) => r.id.startsWith("sample")));
});

test("filter parameters are read safely", () => {
  assert.deepEqual(readFilter({}), {});
  assert.deepEqual(readFilter({ q: "  gpt   oss \t 20b " }), {
    text: "gpt oss 20b",
  });
  assert.deepEqual(readFilter({ q: "a\0b\x7fc" }), { text: "a b c" });
  assert.deepEqual(readFilter({ q: "   " }), {});
  assert.deepEqual(readFilter({ q: ["a", "b"] }), {});
  const long = readFilter({ q: "😀".repeat(MAX_FILTER_TEXT + 5) }).text!;
  assert.equal(Array.from(long).length, MAX_FILTER_TEXT);
  assert.ok(long.isWellFormed());
  for (const status of ["completed", "active", "failed"] as const)
    assert.deepEqual(readFilter({ status }), { status });
  for (const status of ["", "all", "__proto__", "constructor", "running"])
    assert.deepEqual(readFilter({ status }), {}, status);
  assert.deepEqual(readFilter({ model: bot }), { model: bot });
  assert.deepEqual(readFilter({ model: "a\0b" }), {});
  assert.deepEqual(readFilter({ model: "x".repeat(301) }), {});
  assert.deepEqual(
    filterParams(
      readFilter({ q: "v2", status: "failed", model: bot, page: "3" }),
    ),
    { q: "v2", status: "failed", model: bot },
  );
});

test("the overview counts the account's runs and loads its latest finished runs with medians", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  await pg.exec(`
    insert into datasets(id, owner_id, name, created_at) values
      ('d-1', 'me', 'First', '2026-04-01'), ('d-2', 'me', 'Second', '2026-04-02'),
      ('d-other', 'other', 'Theirs', '2026-04-03');
    insert into cases(id, dataset_id, position, input, expected)
      select 'c-' || i, 'd-1', i, 'Question ' || i, 'yes' from generate_series(0, 3) i;
    insert into connections(id, owner_id, name, format, url, settings, created_at) values
      ('k-1', 'me', 'Old bot', 'openai', 'https://a.invalid', '{}', '2026-04-01'),
      ('k-2', 'me', 'New bot', 'openai', 'https://b.invalid', '{}', '2026-04-05'),
      ('k-3', 'other', 'Their bot', 'openai', 'https://c.invalid', '{}', '2026-04-06');
    -- Ten finished runs, then two failed and five still going: the newest
    -- runs on the page are unfinished, and the chart still gets eight.
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      select 'r-done-' || lpad(n::text, 2, '0'), 'd-1', 'me',
        case when n % 2 = 0 then 'openai/gpt-oss-20b' else 'openai/gpt-oss-120b' end,
        'exact', '{{input}}', case when n % 3 = 0 then 'grouped:completed' else 'completed' end,
        timestamp '2026-04-10' + n * interval '1 minute'
      from generate_series(1, 10) n;
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      select 'r-fail-' || n, 'd-1', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}',
        case when n = 1 then 'failed' else 'large:failed' end,
        timestamp '2026-04-11' + n * interval '1 minute'
      from generate_series(1, 2) n;
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      select 'r-busy-' || n, 'd-2', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}',
        'chatbot:running', timestamp '2026-04-12' + n * interval '1 minute'
      from generate_series(1, 5) n;
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      values ('r-theirs', 'd-other', 'other', 'openai/gpt-oss-20b', 'exact', '{{input}}', 'completed', '2026-04-13');
    insert into results(id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
      select r.id || ':' || i, r.id, 'c-' || i, 'yes', i <> 1,
        case when i = 3 then 'HTTP 500' end,
        (i + 1) * 100 + length(r.id), 3, 1
      from runs r cross join generate_series(0, 3) i where r.id like 'r-done-%';
  `);
  const home = await workspace("me", { section: "", page: 1 }, conn);
  assert.deepEqual(home.overview, {
    runs: 17,
    completed: 10,
    failed: 2,
    datasets: 2,
    connections: 2,
    connection: "New bot",
  });
  const own = home.runs.filter((r) => r.id.startsWith("r-"));
  // The five recent runs come first, as before, then the chart's runs.
  assert.deepEqual(
    own.slice(0, 5).map((r) => r.id),
    ["r-busy-5", "r-busy-4", "r-busy-3", "r-busy-2", "r-busy-1"],
  );
  const finished = own.filter((r) => r.status === "completed");
  assert.equal(CHART_RUNS, 8);
  assert.deepEqual(
    finished.map((r) => r.id),
    Array.from(
      { length: 8 },
      (_, i) => "r-done-" + String(10 - i).padStart(2, "0"),
    ),
  );
  for (const r of finished) {
    // Latencies of the answered rows; row 3 is an error.
    const latencies = [0, 1, 2].map((i) => (i + 1) * 100 + r.id.length);
    const rows = latencies.map((latency) => ({
      latency,
      error: null,
    })) as never[];
    assert.equal(r.totals?.median, measuresFor(rows).median, r.id);
    assert.equal(r.totals?.answered, 3);
    // Lists show averages: no run gets the run page's measures.
    assert.equal("measures" in r, false);
  }
  // Every run in the list has its dataset, which pages look up.
  for (const r of home.runs)
    assert.ok(
      home.ds.some((d) => d.id === r.datasetId),
      r.id,
    );
  // A run with no answered row has no median.
  assert.equal(own.find((r) => r.id === "r-busy-1")!.totals!.median, null);
  // Other pages keep the totals they had.
  const detail = await workspace(
    "me",
    { section: "runs", id: "r-done-10", page: 1 },
    conn,
  );
  assert.equal(
    "median" in detail.runs.find((r) => r.id === "r-done-10")!.totals!,
    false,
  );
  assert.equal(detail.overview, null);
  assert.equal(
    (await workspace("me", { section: "runs", page: 1 }, conn)).overview,
    null,
  );
  // Each account counts only its own.
  const theirs = await workspace("other", { section: "", page: 1 }, conn);
  assert.deepEqual(theirs.overview, {
    runs: 1,
    completed: 1,
    failed: 0,
    datasets: 1,
    connections: 1,
    connection: "Their bot",
  });
  const empty = await workspace("nobody", { section: "", page: 1 }, conn);
  assert.deepEqual(empty.overview, {
    runs: 0,
    completed: 0,
    failed: 0,
    datasets: 0,
    connections: 0,
    connection: null,
  });
  assert.deepEqual(
    empty.runs.map((r) => r.id),
    samples.map((r) => r.id),
  );
});

test("the side panel says why a row passed or failed", () => {
  const run = (
    grader: string,
    model = "openai/gpt-oss-20b",
    prompt = "{{input}}",
  ) => ({
    grader,
    model,
    prompt,
  });
  assert.match(
    rowReason(run("exact"), "Passed", 1),
    /^Exact match: .* the same as the expected answer/,
  );
  assert.match(
    rowReason(run("exact"), "Failed", 3),
    /isn’t the same as any of the 3 correct answers/,
  );
  assert.match(
    rowReason(run("contains"), "Passed", 2),
    /includes one of the 2 correct answers/,
  );
  assert.match(rowReason(run("contains"), "Failed", 0), /no correct answer/);
  assert.match(rowReason(run("json_valid"), "Failed", 0), /isn’t valid JSON/);
  assert.match(
    rowReason(run("number", "uploaded:out", '{"tolerance":0.5}'), "Passed", 1),
    /within ±0.5 of the number in the expected answer/,
  );
  assert.match(
    rowReason(run("number", "uploaded:out", "{}"), "Failed", 1),
    /±0 /,
  );
  assert.match(
    rowReason(run("number", "uploaded:out", "not json"), "Failed", 1),
    /±0 /,
  );
  assert.match(
    rowReason(run("fuzzy", "uploaded:out", '{"threshold":0.9}'), "Failed", 1),
    /less than 90% similar/,
  );
  assert.match(
    rowReason(run("fuzzy", "uploaded:out", "{}"), "Passed", 1),
    /at least 80%/,
  );
  assert.match(
    rowReason(run("regex", "uploaded:out", "{}"), "Passed", 2),
    /one of the 2 patterns/,
  );
  const score = JSON.stringify({
    prompt: "Rate it",
    context: "",
    type: "score",
    labels: ["Bad", "OK", "Good"],
    minimum: 1,
  });
  assert.match(
    rowReason(run("score", "gemini-decision-2", score), "Passed", 0),
    /passing score of 1\./,
  );
  assert.match(
    rowReason(run("score", "gemini-decision-2", "{}"), "Failed", 0),
    /below the passing score, or/,
  );
  assert.match(
    rowReason(run("exact"), "Error", 1),
    /request error, not as a wrong answer/,
  );
  assert.match(rowReason(run("exact"), "Pending", 1), /hasn’t been answered/);
  assert.match(rowReason(run("exact"), "Skipped", 1), /stopped/);
  assert.equal(rowReason(run("mystery"), "Passed", 1), "The answer passed.");
});
