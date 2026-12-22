// The overview, the Runs filter and a run's side panel, signed in, through
// the proxy and two web processes with the local database and the Auth
// stand-in. tests/dashboard.test.ts runs the same SQL on PGlite, which
// leaves out the typed parameters postgres.js sends in production; these
// pages send them. Then it times the pages for an account with 202 runs
// and 50,000 answered rows. Nothing leaves this computer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { address, withLocalStack } from "./local-stack.mjs";

const hex = (n) => n.toString(16).padStart(2, "0");
const id = (n) => `r-db5${hex(n)}000-0000-4000-8000-0000000000${hex(n)}`;
const R = (...ns) => ns.map(id);
const set = "d-stack";
const questions = [
  ["Where is my parcel?", "Shipping"],
  ["I was charged twice", "Billing"],
  ["Reset my password", "Account"],
  ["Refund my order", "Billing"],
];
// local-pg.mjs gives each account a dataset and two finished runs.
const fixtureRuns = ["r-d-1-2", "r-d-1-1"];
const BIG_ROWS = 5000;

async function get(path, user) {
  const res = await fetch(address + path, {
    redirect: "manual",
    headers: user ? { cookie: "ew-session=fixture-" + user } : {},
  });
  // React separates neighbouring pieces of text with empty comments.
  const html = (await res.text()).replaceAll("<!-- -->", "");
  return { status: res.status, html };
}
const runsUrl = (params) => "/runs?" + new URLSearchParams(params);
const unescape = (s) =>
  s
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
const all = (html, pattern) =>
  [...html.matchAll(pattern)].map((m) => unescape(m[1]));
// The runs a list shows: the account's own, then the samples.
const listed = (html) => all(html, /<a class="accent" href="\/runs\/([^"]+)"/g);
const own = (html) => listed(html).filter((r) => !r.startsWith("sample-"));
const samples = (html) => listed(html).filter((r) => r.startsWith("sample-"));
const tiles = (html) =>
  [
    ...html.matchAll(
      /<div class="stat-tile"><small>(.*?)<\/small><b>(.*?)<\/b><small>(.*?)<\/small><\/div>/g,
    ),
  ].map((m) => m.slice(1).map(unescape));
const bars = (html) => all(html, /aria-label="(Open [^"]*% passed[^"]*)"/g);
const latency = (html) =>
  all(html, /aria-label="([^"]* median latency over [^"]*)"/g);

// Runs like the browser tests' for user-1, plus every kind of status.
async function seed(sql) {
  const owner = "user-1";
  await sql`update datasets set created_at = now() - interval '10 days'
    where owner_id = ${owner}`;
  await sql`update runs set created_at = now() - interval '10 days'
    where owner_id = ${owner}`;
  await sql`insert into datasets (id, owner_id, name)
    values (${set}, ${owner}, 'Stack dashboard')`;
  await sql`insert into cases ${sql(
    questions.map(([input, expected], position) => ({
      id: set + "-" + position,
      dataset_id: set,
      input,
      expected,
      position,
    })),
  )}`;
  const bot = randomUUID();
  await sql`insert into connections
    (id, owner_id, name, format, url, settings, created_at) values
    (${randomUUID()}, ${owner}, 'Old bot', 'openai',
      'https://old.example.invalid/v1', '{}', now() - interval '2 days'),
    (${bot}, ${owner}, 'Support bot', 'openai',
      'https://bot.example.invalid/v1', '{}', now())`;
  const connection = {
    id: bot,
    version: 1,
    name: "Support bot",
    rpm: 30,
    timeoutMs: 30000,
  };
  const runs = [],
    results = [];
  function run(n, minutes, rows, o = {}) {
    const model = o.model ?? "openai/gpt-oss-20b";
    const settings = model.startsWith("chatbot:")
      ? { connection, ...(o.label ? { label: o.label } : {}) }
      : o.label
        ? { label: o.label }
        : null;
    runs.push({
      id: id(n),
      dataset_id: set,
      owner_id: owner,
      model,
      grader: o.grader ?? "contains",
      prompt: model.startsWith("uploaded:") ? "{}" : "{{input}}",
      status: o.status ?? "completed",
      settings,
      created_at: new Date(Date.now() - minutes * 60_000),
    });
    rows.forEach(([result, ms], k) =>
      results.push({
        id: id(n) + ":" + k,
        run_id: id(n),
        case_id: set + "-" + k,
        output:
          result === "pass"
            ? "That is a " + questions[k][1] + " question."
            : result === "fail"
              ? "I am not sure."
              : "",
        passed: result === "pass",
        error:
          result === "error"
            ? "The chatbot could not answer (HTTP 500)."
            : null,
        latency_ms: ms,
        tokens_in: 20,
        tokens_out: 5,
      }),
    );
  }
  const pass = (...ms) => ms.map((m) => ["pass", m]);
  const fail = (...ms) => ms.map((m) => ["fail", m]);
  // Newest first. Pass rates 100, 75, 50, 25, 50, 0, 100 and 75.
  run(1, 1, pass(100, 200, 300, 400), { label: "v8" });
  run(2, 2, [...pass(150, 250, 350), ...fail(450)], {
    model: "chatbot:" + bot,
    label: "v7 · shorter prompt",
  });
  run(3, 3, [...pass(0, 0), ...fail(0, 0)], {
    model: "uploaded:answer",
    grader: "exact",
  });
  run(4, 4, [...pass(500), ...fail(600, 700), ["error", 30000]], {
    model: "openai/gpt-oss-120b",
  });
  run(5, 5, [...pass(300, 400), ...fail(500, 600)]);
  run(6, 6, fail(1000, 1100, 1200, 1300), { label: "v3" });
  run(7, 7, pass(50, 60, 70, 80), { model: "chatbot:" + bot });
  run(8, 8, [...pass(800, 900, 1000), ...fail(1100)], {
    model: "openai/gpt-oss-120b",
  });
  // Not drawn: eight finished runs are newer.
  run(9, 9, pass(10, 10, 10, 10), { label: "too old" });
  run(10, 0.5, [["error", 120]], { status: "failed" });
  run(11, 0.2, [], { status: "v2:running" });
  // Characters that mean something to LIKE, SQL strings and JSON.
  run(12, 12, fail(100), {
    status: "grouped:failed",
    label: "it's 50%_off \\ ok",
  });
  run(13, 13, [], { model: "chatbot:" + bot, status: "chatbot:queued" });
  await sql`insert into runs ${sql(runs)}`;
  await sql`insert into results ${sql(results)}`;
  return bot;
}

// user-3: 10 finished runs that answered 5,000 rows each, the newest, and
// 190 older runs in every stored status.
async function seedBusy(sql) {
  await sql`update datasets set created_at = now() - interval '10 days'
    where owner_id = 'user-3'`;
  await sql`update runs set created_at = now() - interval '10 days'
    where owner_id = 'user-3'`;
  await sql`insert into datasets (id, owner_id, name)
    values ('d-big', 'user-3', 'Big set')`;
  await sql`insert into cases (id, dataset_id, input, expected, position)
    select 'd-big-' || c, 'd-big', 'Question ' || c, 'answer', c
    from generate_series(0, ${BIG_ROWS - 1}::int) c`;
  await sql`insert into runs
    (id, dataset_id, owner_id, model, grader, prompt, status, created_at)
    select 'r-big-' || lpad(i::text, 2, '0'), 'd-big', 'user-3',
      'openai/gpt-oss-120b', 'exact', '{{input}}', 'completed',
      now() - make_interval(secs => i)
    from generate_series(1, 10) i`;
  await sql`insert into results (id, run_id, case_id, output, passed, error,
      latency_ms, tokens_in, tokens_out)
    select id, run_id, case_id, 'answer', err is null and pass, err, ms, 20, 5
    from (
      select r.id || ':' || c.position as id, r.id as run_id, c.id as case_id,
        random() < 0.7 as pass,
        case when random() < 0.02 then 'HTTP 500' end as err,
        (50 + random() * 2000)::int as ms
      from runs r join cases c on c.dataset_id = r.dataset_id
      where r.dataset_id = 'd-big'
    ) x`;
  await sql`insert into runs
    (id, dataset_id, owner_id, model, grader, prompt, status, created_at)
    select 'r-old-' || lpad(i::text, 3, '0'), 'd-3', 'user-3',
      case when i % 7 = 5 then 'chatbot:' || gen_random_uuid()
        else (array['openai/gpt-oss-20b', 'openai/gpt-oss-120b'])[1 + i % 2]
      end,
      'exact', '{{input}}',
      (array['completed', 'failed', 'v2:running', 'grouped:failed',
        'large:completed', 'chatbot:queued',
        'decision:grouped:retrying'])[1 + i % 7],
      now() - interval '2 days' - make_interval(secs => i)
    from generate_series(0, 189) i`;
  await sql`analyze`;
}

async function timed(path, user, times = 20) {
  // Warm both web processes first.
  for (let i = 0; i < 4; i++) await get(path, user);
  const ms = [];
  for (let i = 0; i < times; i++) {
    const started = performance.now();
    assert.equal((await get(path, user)).status, 200, path);
    ms.push(performance.now() - started);
  }
  ms.sort((a, b) => a - b);
  return {
    p50: Math.round(ms[Math.floor(times / 2)]),
    p95: Math.round(ms[Math.ceil(times * 0.95) - 1]),
  };
}

await withLocalStack(3, async ({ sql }) => {
  const bot = await seed(sql);

  // The overview: the account's own numbers, the newest eight finished
  // runs oldest first, and the median latency of each model.
  const home = await get("/", 1);
  assert.equal(home.status, 200);
  assert.deepEqual(tiles(home.html), [
    ["Runs", "15", "11 completed, 2 failed, 2 in progress"],
    ["Datasets", "2", "Newest: Stack dashboard"],
    ["Chatbot connections", "2", "Newest: Support bot"],
    ["Average pass rate", "60%", "Last 5 finished runs"],
  ]);
  assert.deepEqual(bars(home.html), [
    "Open Run db50800: 75% passed, 3 of 4 rows, Stack dashboard, GPT-OSS 120B",
    "Open Run db50700: 100% passed, 4 of 4 rows, Stack dashboard, Chatbot · Support bot",
    "Open v3: 0% passed, 0 of 4 rows, Stack dashboard, GPT-OSS 20B",
    "Open Run db50500: 50% passed, 2 of 4 rows, Stack dashboard, GPT-OSS 20B",
    "Open Run db50400: 25% passed, 1 of 4 rows, Stack dashboard, GPT-OSS 120B",
    "Open Run db50300: 50% passed, 2 of 4 rows, Stack dashboard, Uploaded · answer",
    "Open v7 · shorter prompt: 75% passed, 3 of 4 rows, Stack dashboard, Chatbot · Support bot",
    "Open v8: 100% passed, 4 of 4 rows, Stack dashboard, GPT-OSS 20B",
  ]);
  assert.deepEqual(latency(home.html), [
    "GPT-OSS 120B: 750 ms median latency over 2 runs. Show this model’s runs.",
    "GPT-OSS 20B: 567 ms median latency over 3 runs. Show this model’s runs.",
    "Chatbot · Support bot: 155 ms median latency over 2 runs. Show this model’s runs.",
  ]);
  for (const model of [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "chatbot:" + bot,
  ])
    assert.ok(home.html.includes(`href="${runsUrl({ model })}"`), model);
  assert.deepEqual(own(home.html), R(11, 10, 1, 2, 3));

  // The Runs filter. Each case is the URL's parameters, then the account's
  // own runs it lists, newest first.
  const everything = R(11, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12);
  const filters = [
    [{ q: "support bot" }, R(2, 7, 13)],
    [{ q: "SUPPORT BOT" }, R(2, 7, 13)],
    [{ q: "chatbot · support" }, R(2, 7, 13)],
    [{ status: "failed" }, R(10, 12)],
    [{ status: "active" }, R(11, 13)],
    [
      { status: "completed" },
      [...R(1, 2, 3, 4, 5, 6, 7, 8, 9), ...fixtureRuns],
    ],
    [{ model: "openai/gpt-oss-120b" }, R(4, 8)],
    [{ model: "chatbot:" + bot }, R(2, 7, 13)],
    [{ model: "openai/gpt-oss-20b", status: "completed" }, R(1, 5, 6, 9)],
    [{ q: "gpt-oss 20b", status: "failed" }, R(10, 12)],
    [{ q: "Private set [1]" }, fixtureRuns],
    [{ q: "Run db50400" }, R(4)],
    [{ q: "uploaded · answer" }, R(3)],
    [{ q: "%" }, R(12)],
    [{ q: "_" }, R(12)],
    [{ q: "it's" }, R(12)],
    [{ q: "\\ ok" }, R(12)],
    [{ q: "\0v8\0" }, R(1)],
    [{ q: "Sample 2" }, []],
    [{ model: "does/not-exist" }, []],
    [{ q: "a".repeat(150) }, []],
    [{ q: "🤖" }, []],
    // Ignored: not a choice, repeated, or a model with a control character.
    [{ status: "bogus" }, everything],
    [{ model: "\u0001x" }, everything],
  ];
  for (const [params, expected] of filters) {
    const page = await get(runsUrl(params), 1);
    const label = JSON.stringify(params);
    assert.equal(page.status, 200, label);
    assert.deepEqual(own(page.html), expected, label);
    const none = !expected.length && !samples(page.html).length;
    assert.equal(page.html.includes("No runs match"), none, label);
  }
  for (const query of ["status=failed&status=completed", "q=v8&q=v3"])
    assert.deepEqual(own((await get("/runs?" + query, 1)).html), everything);
  assert.deepEqual(samples((await get(runsUrl({ q: "Sample 2" }), 1)).html), [
    "sample-2",
  ]);
  assert.equal(
    samples((await get(runsUrl({ status: "completed" }), 1)).html).length,
    3,
  );
  assert.deepEqual(
    samples((await get(runsUrl({ q: "support bot" }), 1)).html),
    [],
  );
  const chip = await get(runsUrl({ model: "openai/gpt-oss-120b" }), 1);
  assert.ok(chip.html.includes("Model: GPT-OSS 120B"));

  // Pages keep the filter.
  const first = await get(runsUrl({ q: "stack dashboard" }), 1);
  assert.deepEqual(own(first.html), everything);
  assert.ok(first.html.includes('href="/runs?q=stack+dashboard&amp;page=2"'));
  const second = await get(runsUrl({ q: "stack dashboard", page: 2 }), 1);
  assert.deepEqual(own(second.html), R(13));

  // A run page: a side panel for each row, with the reason for its grade.
  const detail = await get("/runs/" + id(4), 1);
  assert.equal(detail.status, 200);
  assert.deepEqual(all(detail.html, /<dialog id="(row-\d+)"/g), [
    "row-0",
    "row-1",
    "row-2",
    "row-3",
  ]);
  assert.equal(all(detail.html, /data-row="(row-\d+)"/g).length, 4);
  for (const why of [
    "Contains: the answer includes the expected answer.",
    "Contains: the answer doesn’t include the expected answer.",
    "The request failed, so this row counts as a request error, not as a wrong answer.",
  ])
    assert.ok(detail.html.includes(why), why);
  const graded = await get("/runs/" + id(3), 1);
  assert.ok(
    graded.html.includes(
      "Exact match: the answer isn’t the same as the expected answer.",
    ),
  );

  // Another account sees only its own runs, and nobody signed out sees any.
  const other = await get("/", 2);
  assert.deepEqual(tiles(other.html), [
    ["Runs", "2", "2 completed"],
    ["Datasets", "1", "Newest: Private set [2]"],
    ["Chatbot connections", "0", "None yet"],
    ["Average pass rate", "100%", "Last 2 finished runs"],
  ]);
  assert.equal(bars(other.html).length, 2);
  assert.deepEqual(latency(other.html), [
    "MOCK: 100 ms median latency over 2 runs. Show this model’s runs.",
  ]);
  const filtered = await get(runsUrl({ q: "support bot" }), 2);
  assert.deepEqual(own(filtered.html), []);
  for (const page of [
    other,
    filtered,
    await get("/runs", 2),
    await get("/", 0),
    await get(runsUrl({ q: "v8" }), 0),
  ])
    for (const secret of [
      ...R(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13),
      "Stack dashboard",
      "Support bot",
    ])
      assert.ok(!page.html.includes(secret), secret);
  assert.equal(tiles((await get("/", 0)).html).length, 0);
  assert.equal((await get("/runs/" + id(4), 2)).status, 404);

  // The busy account: the counts at scale, and the latency chart against
  // medians worked out here from the stored rows.
  await seedBusy(sql);
  const busy = await get("/", 3);
  assert.deepEqual(tiles(busy.html).slice(0, 2), [
    ["Runs", "202", "67 completed, 54 failed, 81 in progress"],
    ["Datasets", "2", "Newest: Big set"],
  ]);
  assert.equal(bars(busy.html).length, 8);
  const answered = await sql`select run_id, latency_ms from results
    where run_id between 'r-big-01' and 'r-big-08' and error is null`;
  const byRun = Map.groupBy(answered, (r) => r.run_id);
  assert.equal(byRun.size, 8);
  const medians = [...byRun.values()].map((rows) => {
    const sorted = rows.map((r) => r.latency_ms).sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length / 2) - 1];
  });
  const mean = Math.round(medians.reduce((s, m) => s + m, 0) / 8);
  assert.deepEqual(latency(busy.html), [
    `GPT-OSS 120B: ${mean.toLocaleString("en-US")} ms median latency over 8 runs. Show this model’s runs.`,
  ]);
  assert.equal(
    own((await get(runsUrl({ status: "failed" }), 3)).html).length,
    12,
  );

  const times = {};
  for (const [name, path, user] of [
    ["overview, 15 runs", "/", 1],
    ["overview, busy account", "/", 3],
    ["runs, busy account", "/runs", 3],
    ["runs filtered by text", runsUrl({ q: "gpt-oss" }), 3],
    ["runs filtered by status", runsUrl({ status: "failed" }), 3],
    ["runs filtered, no match", runsUrl({ q: "nothing like this" }), 3],
  ])
    times[name] = await timed(path, user);
  console.table(times);
  for (const [name, t] of Object.entries(times))
    assert.ok(t.p95 < 2000, name + " took " + t.p95 + " ms");
  console.log(
    "Overview, Runs filter and side panel verified on the local database.",
  );
});
