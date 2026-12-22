import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import {
  cleanLabel,
  formatCost,
  measures,
  measuresFor,
  runCost,
  verdict,
  MAX_LABEL_LENGTH,
  type ChangeCounts,
} from "../src/lib/eval";
import { admitRun, workspace } from "../src/lib/db/store";
import { samples } from "../src/lib/demo";
import { BATCH_SIZE } from "../src/lib/limits";
import type { Measures, Run } from "../src/lib/db/schema";

process.env.DAILY_RUN_LIMIT = "50";

type Row = Run["results"][number];
let serial = 0;
const row = (latency: number, extra: Partial<Row> = {}): Row => ({
  id: "row-" + ++serial,
  runId: "r-test",
  caseId: "case-" + serial,
  output: "",
  passed: true,
  error: null,
  latency,
  tokensIn: 0,
  tokensOut: 0,
  ...extra,
});
const latencies = (...values: number[]) => values.map((v) => row(v));
const none: Measures = {
  median: null,
  p95: null,
  tokensIn: 0,
  tokensOut: 0,
  errors: [],
};

test("median and P95 latency count answered rows only", () => {
  assert.deepEqual(measuresFor([]), none);
  assert.deepEqual(measuresFor(latencies(250)), {
    ...none,
    median: 250,
    p95: 250,
  });
  // Like percentile_disc, the result is always one of the real values.
  assert.deepEqual(
    [
      measuresFor(latencies(900, 100)).median,
      measuresFor(latencies(900, 100)).p95,
    ],
    [100, 900],
  );
  const upTo = (n: number) =>
    measuresFor(latencies(...Array.from({ length: n }, (_, i) => n - i)));
  for (const [n, median, p95] of [
    [3, 2, 3],
    [20, 10, 19],
    [21, 11, 20],
    [100, 50, 95],
    [101, 51, 96],
  ])
    assert.deepEqual([upTo(n).median, upTo(n).p95], [median, p95], "n=" + n);
  // A timeout's long wait isn't an answer time.
  const timed = measuresFor([
    row(100),
    row(200),
    row(30_000, { error: "The chatbot did not reply within 30 seconds." }),
  ]);
  assert.deepEqual([timed.median, timed.p95], [100, 200]);
  assert.deepEqual(
    [
      measuresFor([row(5, { error: "x" })]).median,
      measuresFor([row(5, { error: "x" })]).p95,
    ],
    [null, null],
  );
  // Ties count, and the results keep their order.
  const rows = latencies(3, 1, 2, 2);
  assert.equal(measuresFor(rows).median, 2);
  assert.deepEqual(
    rows.map((r) => r.latency),
    [3, 1, 2, 2],
  );
  // Tokens add up over every row, as in the run totals.
  const tokens = measuresFor([
    row(10, { tokensIn: 7, tokensOut: 2 }),
    row(0, { tokensIn: 3, tokensOut: 0, error: "failed" }),
  ]);
  assert.deepEqual([tokens.tokensIn, tokens.tokensOut], [10, 2]);
});

test("the five most common errors come first, ties in code point order", () => {
  const errors = (message: string, count: number) =>
    Array.from({ length: count }, () => row(0, { error: message }));
  const found = measuresFor([
    ...errors("b", 1),
    ...errors("Timeout", 3),
    ...errors("a", 1),
    ...errors("HTTP 500", 2),
    ...errors("B", 1),
    ...errors("c", 1),
    row(40),
  ]).errors;
  assert.deepEqual(found, [
    { message: "Timeout", count: 3 },
    { message: "HTTP 500", count: 2 },
    { message: "B", count: 1 },
    { message: "a", count: 1 },
    { message: "b", count: 1 },
  ]);
  // Sample runs carry all their results, so their measures are worked out.
  assert.deepEqual(measures(samples[0]), measuresFor(samples[0].results));
  assert.deepEqual(measures({ ...samples[0], results: [] }), none);
  // A run from a list has totals but no measures: never guess from a page.
  assert.equal(
    measures({
      ...samples[0],
      results: [],
      totals: {
        completed: 1,
        passed: 1,
        answered: 1,
        totalLatency: 5,
        tokens: 0,
      },
    }),
    null,
  );
});

test("the database agrees with the page code on every percentile", async (t) => {
  const { pg } = await fixture();
  t.after(() => pg.close());
  // Spread-out values with repeats, so ties and odd sizes are covered.
  const value = (i: number) => (i * 7919) % 613;
  for (const n of [
    1, 2, 3, 4, 5, 6, 7, 19, 20, 21, 39, 40, 41, 99, 100, 101, 999, 1000,
  ]) {
    const {
      rows: [db],
    } = await pg.query<{ median: number; p95: number }>(
      `select percentile_disc(0.5) within group (order by (i * 7919) % 613) as median,
        percentile_disc(0.95) within group (order by (i * 7919) % 613) as p95
       from generate_series(1, ${n}) i`,
    );
    const page = measuresFor(
      Array.from({ length: n }, (_, k) => row(value(k + 1))),
    );
    assert.deepEqual([page.median, page.p95], [db.median, db.p95], "n=" + n);
  }
});

test("only the runs a page is about get response times and errors", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  // 150 rows: three pages of answers. A run page loads only one.
  await pg.exec(`
    insert into datasets(id, owner_id, name) values ('d-m', 'me', 'Measured');
    insert into cases(id, dataset_id, position, input, expected)
      select 'c-' || i, 'd-m', i, 'Question ' || i, 'yes' from generate_series(0, 149) i;
    insert into runs(id, dataset_id, owner_id, model, grader, prompt, status, created_at)
      select 'r-' || n, 'd-m', 'me', 'openai/gpt-oss-20b', 'exact', '{{input}}', 'completed',
        timestamp '2026-03-01' + n * interval '1 minute'
      from generate_series(1, 3) n;
    insert into results(id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
      select r.id || ':' || i, r.id, 'c-' || i, 'yes', i % 3 > 0,
        case when i % 10 = 0 then 'The chatbot did not reply within 30 seconds.'
          when i % 17 = 0 then 'The chatbot could not answer (HTTP 500).'
          when i % 29 = 0 then 'The chatbot''s reply could not be read.' end,
        (i * 7919 + ascii(right(r.id, 1)) * 13) % 2500, i % 50, i % 7
      from runs r cross join generate_series(0, 149) i;
  `);
  const everything = async (id: string) =>
    (
      await pg.query<Row>(
        `select id, run_id as "runId", case_id as "caseId", output, passed, error,
          latency_ms as latency, tokens_in as "tokensIn", tokens_out as "tokensOut"
         from results where run_id = $1`,
        [id],
      )
    ).rows;
  const open = (view: Omit<Parameters<typeof workspace>[1], "page">) =>
    workspace("me", { page: 1, ...view }, conn);
  const measured = (data: Awaited<ReturnType<typeof open>>) =>
    data.runs.filter((r) => "measures" in r).map((r) => r.id);

  const detail = await open({ section: "runs", id: "r-1" });
  const run = detail.runs.find((r) => r.id === "r-1")!;
  assert.equal(run.results.length, BATCH_SIZE);
  assert.ok(BATCH_SIZE < 150);
  const expected = measuresFor(await everything("r-1"));
  assert.deepEqual(run.measures, expected);
  assert.equal(expected.errors.length, 3);
  assert.equal(
    expected.errors.reduce((sum, e) => sum + e.count, 0),
    150 - run.totals!.answered,
  );
  // The newer runs, loaded to offer Compare, aren't measured.
  assert.deepEqual(measured(detail), ["r-1"]);

  const compared = await open({ section: "compare", a: "r-1", b: "r-3" });
  assert.deepEqual(measured(compared).sort(), ["r-1", "r-3"]);
  for (const id of ["r-1", "r-3"])
    assert.deepEqual(
      compared.runs.find((r) => r.id === id)!.measures,
      measuresFor(await everything(id)),
    );
  // Without a choice, Compare shows the two latest runs.
  assert.deepEqual(measured(await open({ section: "compare" })).sort(), [
    "r-2",
    "r-3",
  ]);
  // The overview and lists show averages, so they never sort every result.
  assert.deepEqual(measured(await open({ section: "" })), []);
  const list = await open({ section: "runs" });
  assert.deepEqual(measured(list), []);
  assert.equal(measures(list.runs.find((r) => r.id === "r-1")!), null);
  // Another account sees nothing.
  const hidden = await workspace(
    "other",
    { page: 1, section: "runs", id: "r-1" },
    conn,
  );
  assert.ok(!hidden.runs.some((r) => r.id === "r-1"));
});

test("version labels are optional, trimmed, on one line and up to 40 characters", () => {
  assert.equal(MAX_LABEL_LENGTH, 40);
  for (const empty of [null, undefined, "", "   "])
    assert.equal(cleanLabel(empty), "", String(empty));
  assert.equal(cleanLabel("  v2 · shorter prompt "), "v2 · shorter prompt");
  assert.equal(cleanLabel("é".repeat(40)), "é".repeat(40));
  assert.equal(cleanLabel("  " + "x".repeat(40) + "  "), "x".repeat(40));
  assert.equal(cleanLabel("x".repeat(41)), null);
  for (const bad of [
    "a\nb",
    "a\tb",
    "a\0b",
    "a\x7fb",
    "v2\u202eevil",
    "\u2066v2\u2069",
    "a\u200eb",
  ])
    assert.equal(cleanLabel(bad), null, JSON.stringify(bad));
  assert.equal(cleanLabel(new File(["v2"], "v2.txt")), null);
  assert.equal(cleanLabel(42), null);
});

test("a version label is saved with the run and is part of what makes it the same run", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const run: Run = {
    ...samples[0],
    id: "r-labeled",
    prompt: "{{input}}",
    providerKeyId: null,
    mode: "independent",
    settings: { label: "v2" },
    results: [],
  };
  assert.equal(await admitRun("a", run, conn), null);
  const stored = async (id: string) =>
    (
      await pg.query<{ settings: unknown }>(
        "select settings from runs where id = $1",
        [id],
      )
    ).rows[0].settings;
  assert.deepEqual(await stored(run.id), { label: "v2" });
  // Retrying the same form is the same run. Another label is not.
  assert.equal(await admitRun("a", run, conn), null);
  const unavailable = "This submission is unavailable. Open a new run form.";
  assert.equal(
    await admitRun("a", { ...run, settings: { label: "v3" } }, conn),
    unavailable,
  );
  assert.equal(
    await admitRun("a", { ...run, settings: undefined }, conn),
    unavailable,
  );
  assert.equal((await pg.query("select id from runs")).rows.length, 1);
  // A run without a label keeps the shape runs had before labels.
  const plain: Run = { ...run, id: "r-plain", settings: undefined };
  assert.equal(await admitRun("a", plain, conn), null);
  assert.equal(await stored(plain.id), null);
  const view = await workspace("a", { section: "runs", page: 1 }, conn);
  assert.deepEqual(view.runs.find((r) => r.id === run.id)!.settings, {
    label: "v2",
  });
  assert.equal("settings" in view.runs.find((r) => r.id === plain.id)!, false);
});

test("cost uses the prices saved with a chatbot run and needs token counts", () => {
  const m: Measures = { ...none, tokensIn: 1_000_000, tokensOut: 500_000 };
  const chat = (prices: { priceIn?: number; priceOut?: number }): Run => ({
    ...samples[0],
    settings: {
      connection: {
        id: "c",
        version: 1,
        name: "Bot",
        rpm: 30,
        timeoutMs: 30000,
        ...prices,
      },
    },
  });
  assert.equal(runCost(chat({ priceIn: 0.05, priceOut: 0.08 }), m), 0.09);
  assert.equal(runCost(chat({ priceIn: 2 }), m), 2);
  assert.equal(runCost(chat({ priceOut: 2 }), m), 1);
  assert.equal(runCost(chat({ priceIn: 0, priceOut: 0 }), m), 0);
  // No price, a model run, no token counts or no measures: no estimate.
  assert.equal(runCost(chat({}), m), null);
  assert.equal(runCost(samples[0], m), null);
  assert.equal(
    runCost(chat({ priceIn: 1 }), { ...m, tokensIn: 0, tokensOut: 0 }),
    null,
  );
  assert.equal(runCost(chat({ priceIn: 1 }), null), null);
  // A damaged price is never used.
  assert.equal(runCost(chat({ priceIn: NaN, priceOut: -1 }), m), null);
  assert.equal(runCost(chat({ priceIn: "5" as unknown as number }), m), null);
});

test("costs read as dollars and cents, or two digits below a cent", () => {
  for (const [usd, text] of [
    [0, "$0.00"],
    [0.0042, "$0.0042"],
    [0.00294, "$0.0029"],
    [0.001, "$0.001"],
    [0.0000001, "$0.0000001"],
    [0.01, "$0.01"],
    [0.999, "$1.00"],
    [1234.5, "$1,234.50"],
  ] as const)
    assert.equal(formatCost(usd), text, String(usd));
});

test("a comparison says in plain words whether anything broke", () => {
  const counts = (c: Partial<ChangeCounts>): ChangeCounts => ({
    Fixed: 0,
    Broken: 0,
    Unchanged: 0,
    Error: 0,
    ...c,
  });
  const say = (c: Partial<ChangeCounts>) => verdict(counts(c), "v1", "v2");
  assert.deepEqual(say({ Broken: 2, Fixed: 1, Unchanged: 7 }), {
    tone: "bad",
    title: "Regression",
    text: "2 answers that passed in v1 fail in v2. 1 answer was fixed.",
  });
  assert.equal(
    say({ Broken: 1 }).text,
    "1 answer that passed in v1 fails in v2.",
  );
  assert.equal(
    say({ Broken: 1, Fixed: 3, Error: 1 }).text,
    "1 answer that passed in v1 fails in v2. 3 answers were fixed. 1 row has a request error and is not counted.",
  );
  assert.equal(
    say({ Broken: 1234, Error: 2 }).text,
    "1,234 answers that passed in v1 fail in v2. 2 rows have request errors and are not counted.",
  );
  assert.deepEqual(say({ Error: 3, Unchanged: 5 }), {
    tone: "warn",
    title: "Check the errors",
    text: "No answer broke, but 3 rows have request errors and could not be compared.",
  });
  assert.equal(
    say({ Error: 1, Fixed: 2 }).text,
    "2 answers were fixed and none broke, but 1 row has a request error and could not be compared.",
  );
  assert.deepEqual(say({ Fixed: 1, Unchanged: 4 }), {
    tone: "good",
    title: "No regressions",
    text: "1 answer was fixed in v2, and none broke.",
  });
  assert.equal(
    say({ Fixed: 2 }).text,
    "2 answers were fixed in v2, and none broke.",
  );
  assert.deepEqual(say({ Unchanged: 20 }), {
    tone: "same",
    title: "No changes",
    text: "Every answer has the same result in both runs.",
  });
});
