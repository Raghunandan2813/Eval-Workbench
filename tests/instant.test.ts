import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { fixture } from "./database";
import { samples } from "../src/lib/demo";
import { uploadedPrefix } from "../src/lib/eval";
import { gradeRows } from "../src/lib/graders";
import { runProblem } from "../src/lib/quota";
import { parseTable } from "../src/lib/table";
import { claim, readyRuns } from "../src/lib/db/queue";
import {
  csvCell,
  csvLine,
  EXPORT_PAGE,
  exportCells,
  exportStream,
  type ExportInfo,
  type ExportRow,
} from "../src/lib/export";
import {
  dailyQuota,
  exportAllowed,
  exportPage,
  exportRun,
  progress,
  replayed,
  saveInstantRuns,
  storeTable,
  storeUpload,
  submitRun,
  tableRows,
  workspace,
} from "../src/lib/db/store";

process.env.DAILY_RUN_LIMIT = "10";
process.env.DAILY_UPLOAD_LIMIT = "20";

const createdAt = "2026-03-01T10:00:00.000Z";
const day = createdAt.slice(0, 10);
const columns = {
  inputs: ["question", "context"],
  answers: ["expected", "expected_2"],
  outputs: ["output_v1", "output_v2"],
};
// The uploaded output cells of public/sample-outputs.csv.
const outputs = [
  ["Paris", "4", "Saturn", "Shakespeare", "100 degrees"],
  ["paris", "5", "Jupiter", "Christopher Marlowe", "212"],
];
const runId = (n: number) =>
  `r-${String(n).repeat(8)}-0000-4000-8000-000000000000`;

// The sample file linked from the upload form.
function sampleTable() {
  const table = parseTable(
    "sample-outputs.csv",
    readFileSync("public/sample-outputs.csv", "utf8"),
  );
  assert.deepEqual(table.columns, columns);
  return { columns, rows: table.rows };
}
async function setup() {
  const { pg, conn } = await fixture();
  const table = sampleTable();
  const info = { id: "d-multi", name: "Sample", createdAt };
  assert.equal(await storeTable("a", info, table, conn), true);
  return { pg, conn, table, info };
}
async function count(pg: PGlite, from: string) {
  return (
    await pg.query<{ n: number }>(`select count(*)::int as n from ${from}`)
  ).rows[0].n;
}
async function counters(pg: PGlite) {
  return (
    await pg.query<{ key: string; used: number }>(
      "select key, used from usage_limits order by key",
    )
  ).rows;
}
async function download(
  run: ExportInfo,
  page: (from: number) => Promise<ExportRow[]>,
) {
  const bytes = await new Response(exportStream(run, page)).arrayBuffer();
  // Keep the byte order mark so the test can see it.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

test("a multi-column upload saves its rows and cells together, once, for its owner", async (t) => {
  const { pg, conn, table, info } = await setup();
  t.after(() => pg.close());
  assert.deepEqual(
    (await pg.query("select columns, pending_cases from datasets")).rows,
    [{ columns, pending_cases: null }],
  );
  assert.deepEqual(
    (
      await pg.query(
        "select id, position, input, expected from cases order by position",
      )
    ).rows,
    [
      ["What is the capital of France?", "Paris"],
      ["What is 2 + 2?", "4"],
      ["Which planet is the largest?", "Jupiter"],
      ["Who wrote Hamlet?", "William Shakespeare"],
      ["What is the boiling point of water in Celsius?", "100"],
    ].map(([input, expected], position) => ({
      id: "d-multi:" + position,
      position,
      input,
      expected,
    })),
  );
  assert.deepEqual(
    (await pg.query("select case_id, data from case_extras order by case_id"))
      .rows,
    [
      { inputs: ["Geography"], answers: ["Paris", null] },
      { inputs: ["Math"], answers: ["4", "four"] },
      { inputs: ["Astronomy"], answers: ["Jupiter", null] },
      {
        inputs: ["Literature"],
        answers: ["William Shakespeare", "Shakespeare"],
      },
      { inputs: ["Science"], answers: ["100", null] },
    ].map((cells, position) => ({
      case_id: "d-multi:" + position,
      data: { ...cells, outputs: outputs.map((column) => column[position]) },
    })),
  );

  // A retry saves nothing new. Another account can't take the same ID,
  // and its failed attempt uses none of its allowance.
  assert.equal(await storeTable("a", info, table, conn), true);
  assert.equal(await storeTable("b", info, table, conn), false);
  assert.deepEqual(await counters(pg), [{ key: "upload:a:" + day, used: 1 }]);
  assert.equal(await count(pg, "cases"), 5);
  assert.equal(await count(pg, "case_extras"), 5);

  // Both upload kinds share one daily allowance. A refusal saves nothing.
  const two = { role: "member" as const, uploads: 2 };
  assert.equal(
    await storeUpload(
      "c",
      { ...info, id: "d-c1" },
      [{ input: "Hi", expected: null }],
      conn,
      two,
    ),
    true,
  );
  assert.equal(
    await storeTable("c", { ...info, id: "d-c2" }, table, conn, two),
    true,
  );
  assert.equal(
    await storeTable("c", { ...info, id: "d-c3" }, table, conn, two),
    false,
  );
  assert.equal(
    await storeTable("c", { ...info, id: "d-c4" }, table, conn, {
      role: "viewer",
    }),
    false,
  );
  assert.equal(
    await storeTable("c", { ...info, id: "d-c5" }, table, conn, {
      role: "member",
      uploads: 0,
    }),
    false,
  );
  assert.equal(
    await storeTable("c", { ...info, id: "d-c6" }, { columns, rows: [] }, conn),
    false,
  );
  assert.deepEqual(
    (
      await pg.query<{ id: string }>("select id from datasets order by id")
    ).rows.map((r) => r.id),
    ["d-c1", "d-c2", "d-multi"],
  );
  assert.equal(await count(pg, "case_extras"), 10);

  // Older datasets keep exactly their previous shape on every page.
  assert.equal(
    await storeUpload(
      "a",
      { ...info, id: "d-old", name: "Old" },
      [{ input: "Hi", expected: "Hello" }],
      conn,
    ),
    true,
  );
  const open = (owner: string, id: string) =>
    workspace(owner, { section: "datasets", id, page: 1 }, conn);
  const [old] = (await open("a", "d-old")).ds;
  assert.equal("columns" in old, false);
  assert.equal("extra" in old.cases[0], false);
  const [multi] = (await open("a", "d-multi")).ds;
  assert.deepEqual(multi.columns, columns);
  assert.deepEqual(
    multi.cases.map((c) => c.extra),
    table.rows.map((r) => r.extra),
  );
  assert.deepEqual((await open("b", "d-multi")).ds, []);
  const home = await workspace("a", { section: "", page: 1 }, conn);
  assert.equal("columns" in home.ds.find((d) => d.id === "d-old")!, false);
  assert.deepEqual(home.ds.find((d) => d.id === "d-multi")!.columns, columns);
});

test("grading reads every row of the owner's dataset, in order", async (t) => {
  const { pg, conn, table, info } = await setup();
  t.after(() => pg.close());
  await storeUpload(
    "a",
    { ...info, id: "d-old" },
    [{ input: "Hi", expected: "Hello" }],
    conn,
  );
  const read = await tableRows("a", "d-multi", conn);
  assert.deepEqual(read?.columns, columns);
  assert.deepEqual(
    read?.rows.map(({ position, input, expected, extra }) => ({
      position,
      input,
      expected,
      extra,
    })),
    table.rows.map((r, position) => ({
      position,
      input: r.input,
      expected: r.expected,
      extra: r.extra ?? null,
    })),
  );
  assert.equal(await tableRows("b", "d-multi", conn), null);
  assert.equal(await tableRows("a", "d-old", conn), null);
  assert.equal(await tableRows("a", "d-missing", conn), null);
  // Grades are saved by position, so a gap must never shift them.
  await pg.exec("update cases set position = 9 where id = 'd-multi:4'");
  await assert.rejects(tableRows("a", "d-multi", conn), /out of order/);
});

test("graded output columns become completed runs that the worker never claims", async (t) => {
  const { pg, conn, table } = await setup();
  t.after(() => pg.close());
  const graded = (await tableRows("a", "d-multi", conn))!;
  const passes = await gradeRows(graded.rows, [0, 1], { grader: "exact" });
  // "paris" matches "Paris". "Shakespeare" matches the second answer.
  assert.deepEqual(passes, ["11010", "10100"]);
  const plan = (
    picks: number[],
    ids: string[],
    { prompt = "{}", total = 5, datasetId = "d-multi" } = {},
  ) => ({
    datasetId,
    createdAt,
    total,
    runs: picks.map((column, k) => ({
      id: ids[k],
      model: uploadedPrefix + columns.outputs[column],
      grader: "exact",
      prompt,
      column,
      passes: passes[column].slice(0, total),
    })),
  });
  const first = plan([0, 1], [runId(1), runId(2)]);
  assert.equal(await saveInstantRuns("a", first, conn), null);
  assert.deepEqual(
    (
      await pg.query(
        "select id, dataset_id, owner_id, model, grader, prompt, status, lease from runs order by id",
      )
    ).rows,
    [0, 1].map((k) => ({
      id: runId(k + 1),
      dataset_id: "d-multi",
      owner_id: "a",
      model: "uploaded:" + columns.outputs[k],
      grader: "exact",
      prompt: "{}",
      status: "completed",
      lease: null,
    })),
  );
  assert.deepEqual(
    (await pg.query("select * from results order by run_id, case_id")).rows,
    [0, 1].flatMap((k) =>
      outputs[k].map((output, position) => ({
        id: runId(k + 1) + ":" + position,
        run_id: runId(k + 1),
        case_id: "d-multi:" + position,
        output,
        passed: passes[k][position] === "1",
        error: null,
        latency_ms: 0,
        tokens_in: 0,
        tokens_out: 0,
      })),
    ),
  );
  // Each column is one run. No model calls, so no shared case allowance.
  assert.deepEqual(await counters(pg), [
    { key: "run:a:" + day, used: 2 },
    { key: "upload:a:" + day, used: 1 },
  ]);
  assert.equal(
    (await dailyQuota("a", { role: "member" }, conn, day)).runs.remaining,
    8,
  );
  assert.deepEqual(await progress("a", runId(1), conn), {
    status: "completed",
    count: 5,
  });

  // Retries replay. Nothing else may reuse, change or steal the runs.
  assert.equal(await saveInstantRuns("a", first, conn), replayed);
  const changed = "This submission is unavailable. Open the dataset again.";
  assert.equal(
    await saveInstantRuns(
      "a",
      plan([0], [runId(1)], { prompt: '{"x":1}' }),
      conn,
    ),
    changed,
  );
  assert.equal(await saveInstantRuns("b", first, conn), changed);
  const gone = "This dataset is unavailable.";
  assert.equal(await saveInstantRuns("b", plan([0], [runId(3)]), conn), gone);
  assert.equal(
    await saveInstantRuns("a", plan([0], [runId(3)], { total: 4 }), conn),
    gone,
  );
  assert.equal(
    await saveInstantRuns(
      "a",
      plan([0], [runId(3)], { datasetId: "d-none" }),
      conn,
    ),
    gone,
  );
  assert.equal(
    await saveInstantRuns("a", plan([0], [runId(3)]), conn, { role: "viewer" }),
    "This account cannot start runs.",
  );
  await assert.rejects(
    saveInstantRuns("a", { ...plan([0], [runId(3)]), total: 6 }, conn),
    /Invalid grading plan/,
  );
  await assert.rejects(
    saveInstantRuns("a", plan([], []), conn),
    /Invalid grading plan/,
  );
  assert.equal(await count(pg, "runs"), 2);
  assert.equal(await count(pg, "results"), 10);

  // The allowance is checked atomically and the message is exact.
  const three = { role: "member" as const, runs: 3 };
  assert.equal(
    await saveInstantRuns("a", plan([0, 1], [runId(5), runId(6)]), conn, three),
    "Grading 2 output columns needs 2 runs. You have 1 left today.",
  );
  assert.equal(
    await saveInstantRuns("a", plan([0], [runId(5)]), conn, three),
    null,
  );
  assert.equal(
    await saveInstantRuns("a", plan([1], [runId(6)]), conn, three),
    runProblem(0),
  );
  // The day's first reservation can't exceed the allowance either.
  assert.equal(
    await storeTable("e", { id: "d-e", name: "E", createdAt }, table, conn),
    true,
  );
  assert.equal(
    await saveInstantRuns(
      "e",
      plan([0, 1], [runId(7), runId(8)], { datasetId: "d-e" }),
      conn,
      {
        role: "member",
        runs: 1,
      },
    ),
    "Grading 2 output columns needs 2 runs. You have 1 left today.",
  );
  assert.equal(await count(pg, "usage_limits where key like 'run:e:%'"), 0);

  // The worker never picks up graded runs, but model runs on the same
  // dataset still work and read only the input and answer columns.
  await pg.exec("update runs set due = now() - interval '1 second'");
  assert.deepEqual(await readyRuns(conn, 10, []), []);
  assert.equal(await claim(conn, 1), null);
  const model = {
    ...samples[0],
    id: runId(9),
    datasetId: "d-multi",
    createdAt,
    results: [],
  };
  assert.equal(await submitRun("a", model, conn), null);
  await pg.exec("update runs set due = now() - interval '1 second'");
  assert.deepEqual(
    (await readyRuns(conn, 10, [])).map((r) => r.id),
    [runId(9)],
  );
  const job = await claim(conn, 1);
  assert.equal(job?.run.id, runId(9));
  const item = job!.work[0].item;
  assert.deepEqual(Object.keys(item).sort(), [
    "datasetId",
    "expected",
    "extra",
    "id",
    "input",
    "position",
  ]);
  // Uploaded outputs are never loaded for a model run.
  assert.deepEqual(Object.keys(item.extra!).sort(), ["answers", "inputs"]);

  // Run and comparison pages show the graded outputs and the columns.
  const detail = await workspace(
    "a",
    { section: "runs", id: runId(1), page: 1 },
    conn,
  );
  const run = detail.runs.find((r) => r.id === runId(1))!;
  assert.equal(run.prompt, "{}");
  assert.deepEqual(run.totals, {
    completed: 5,
    answered: 5,
    passed: 3,
    totalLatency: 0,
    tokens: 0,
  });
  assert.deepEqual(
    run.results.map((r) => r.output).sort(),
    [...outputs[0]].sort(),
  );
  const set = detail.ds.find((d) => d.id === "d-multi")!;
  assert.deepEqual(set.columns, columns);
  assert.deepEqual(
    set.cases.map((c) => c.extra),
    table.rows.map((r) => r.extra),
  );
  const compare = await workspace(
    "a",
    { section: "compare", a: runId(1), b: runId(2), page: 1 },
    conn,
  );
  assert.deepEqual(compare.changes, {
    Fixed: 1,
    Broken: 2,
    Unchanged: 2,
    Error: 0,
  });
});

test("exports stream every row safely, page by page, for the run's owner only", async (t) => {
  const { pg, conn } = await setup();
  t.after(() => pg.close());
  const graded = (await tableRows("a", "d-multi", conn))!;
  const [passes] = await gradeRows(graded.rows, [0], { grader: "exact" });
  const column = {
    id: runId(1),
    model: uploadedPrefix + "output_v1",
    grader: "exact",
    prompt: "{}",
    column: 0,
    passes,
  };
  assert.equal(
    await saveInstantRuns(
      "a",
      { datasetId: "d-multi", createdAt, total: 5, runs: [column] },
      conn,
    ),
    null,
  );
  const info = await exportRun("a", runId(1), conn);
  assert.deepEqual(info, {
    id: runId(1),
    model: "uploaded:output_v1",
    status: "completed",
    datasetId: "d-multi",
    columns,
  });
  assert.equal(await exportRun("b", runId(1), conn), null);
  assert.deepEqual(await exportPage("b", info!, 0, conn), []);
  assert.deepEqual(
    (await exportPage("a", info!, 3, conn)).map((r) => r.position),
    [3, 4],
  );
  assert.equal(
    await download(info!, (from) => exportPage("a", info!, from, conn)),
    "\uFEFF" +
      [
        "#,question,context,expected,expected_2,output_v1,result",
        "1,What is the capital of France?,Geography,Paris,,Paris,Passed",
        "2,What is 2 + 2?,Math,4,four,4,Passed",
        "3,Which planet is the largest?,Astronomy,Jupiter,,Saturn,Failed",
        "4,Who wrote Hamlet?,Literature,William Shakespeare,Shakespeare,Shakespeare,Passed",
        "5,What is the boiling point of water in Celsius?,Science,100,,100 degrees,Failed",
      ]
        .map((line) => line + "\r\n")
        .join(""),
  );

  // A model run on an older dataset: formulas are disarmed, quotes and
  // line breaks are escaped, and unanswered rows are marked.
  await storeUpload(
    "a",
    { id: "d-old", name: "Old", createdAt },
    [
      { input: '=HYPERLINK("x")', expected: "-5" },
      { input: 'Say "hi", please', expected: "hi\nthere" },
    ],
    conn,
  );
  assert.equal(
    await submitRun(
      "a",
      {
        ...samples[0],
        id: runId(2),
        datasetId: "d-old",
        createdAt,
        results: [],
      },
      conn,
    ),
    null,
  );
  await pg.exec(`insert into results (id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
    values ('x', '${runId(2)}', 'd-old:0', '@SUM(A1)', false, null, 120, 7, 1)`);
  const model = (await exportRun("a", runId(2), conn))!;
  assert.equal(model.columns, null);
  assert.equal(
    await download(model, (from) => exportPage("a", model, from, conn)),
    "\uFEFF" +
      [
        "#,input,expected,output,result,error,latency_ms,tokens_in,tokens_out",
        `1,"'=HYPERLINK(""x"")",-5,'@SUM(A1),Failed,,120,7,1`,
        `2,"Say ""hi"", please","hi\nthere",,Pending,,,,`,
      ]
        .map((line) => line + "\r\n")
        .join(""),
  );
  const row: ExportRow = {
    position: 0,
    input: "q",
    expected: "a",
    extra: null,
    output: null,
    passed: null,
    error: null,
    latency: null,
    tokensIn: null,
    tokensOut: null,
  };
  assert.equal(exportCells(row, { ...model, status: "failed" })[4], "Skipped");
  assert.equal(
    exportCells(
      { ...row, output: "", passed: false, error: "Timed out" },
      model,
    )[4],
    "Error",
  );

  // Large runs are read in pages until a short page.
  await pg.exec(`
    insert into datasets (id, owner_id, name) values ('d-big', 'a', 'Big');
    insert into cases (id, dataset_id, position, input, expected)
      select 'd-big:' || n, 'd-big', n, 'q' || n, 'a' || n from generate_series(0, 2344) n;
    insert into runs (id, dataset_id, owner_id, model, grader, prompt, status)
      values ('${runId(3)}', 'd-big', 'a', 'test', 'exact', '{{input}}', 'failed');
  `);
  const big = (await exportRun("a", runId(3), conn))!;
  const asked: number[] = [];
  const lines = (
    await download(big, (from) => {
      asked.push(from);
      return exportPage("a", big, from, conn);
    })
  ).split("\r\n");
  assert.deepEqual(asked, [0, 1000, 2000]);
  assert.equal(lines.length, 1 + 2345 + 1);
  assert.equal(lines[1], "1,q0,a0,,Skipped,,,,");
  assert.equal(lines.at(-2), "2345,q2344,a2344,,Skipped,,,,");
  assert.equal(lines.at(-1), "");

  // An exact multiple of the page size, an empty run and a failed read.
  const pages = (total: number, seen: number[]) => async (from: number) => {
    seen.push(from);
    const size = Math.max(0, Math.min(EXPORT_PAGE, total - from));
    return Array.from({ length: size }, (_, i) => ({
      ...row,
      position: from + i,
    }));
  };
  const even: number[] = [];
  assert.equal(
    (await download(big, pages(2000, even))).split("\r\n").length,
    1 + 2000 + 1,
  );
  assert.deepEqual(even, [0, 1000, 2000]);
  const empty: number[] = [];
  assert.equal(
    await download(big, pages(0, empty)),
    "\uFEFF#,input,expected,output,result,error,latency_ms,tokens_in,tokens_out\r\n",
  );
  assert.deepEqual(empty, [0]);
  await assert.rejects(
    download(big, async () => {
      throw Error("database down");
    }),
    /database down/,
  );
  // A cancelled download stops reading without an unhandled error.
  const cancelled: number[] = [];
  const reader = exportStream(big, pages(5000, cancelled)).getReader();
  await reader.read();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(cancelled.length <= 2);
});

test("CSV cells are quoted and can't run as spreadsheet formulas", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
  assert.equal(csvCell(0), "0");
  assert.equal(csvCell(-12.5), "-12.5");
  assert.equal(csvCell("-12.5"), "-12.5");
  assert.equal(csvCell("+3e5"), "+3e5");
  assert.equal(csvCell("plain text"), "plain text");
  assert.equal(csvCell("=1+2"), "'=1+2");
  assert.equal(csvCell("+cmd"), "'+cmd");
  assert.equal(csvCell("-1+2"), "'-1+2");
  assert.equal(csvCell("@me"), "'@me");
  assert.equal(csvCell("\tx"), "'\tx");
  assert.equal(csvCell("\rx"), '"\'\rx"');
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("two\nlines"), '"two\nlines"');
  assert.equal(csvCell("日本語"), "日本語");
  assert.equal(csvLine(["a", null, 3]), "a,,3\r\n");
});

test("each account can start 10 exports a minute", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 10; i++)
    assert.equal(await exportAllowed("a", conn), true);
  assert.equal(await exportAllowed("a", conn), false);
  assert.equal(await exportAllowed("b", conn), true);
  now += 60_000;
  assert.equal(await exportAllowed("a", conn), true);
});

test("the largest dataset uploads, grades and exports without lag", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const header = "question,context,expected,expected_2,output_v1,output_v2";
  const body = Array.from(
    { length: 10_000 },
    (_, i) =>
      `"Question ${i} about ""topic ${i % 97}""?",Context ${i},${i},answer ${i},${i % 3 ? i : i + 1},answer ${i}`,
  );
  const text = [header, ...body].join("\n");
  let start = performance.now();
  const parsed = parseTable("big.csv", text);
  assert.equal(parsed.rows.length, 10_000);
  const table = { columns: parsed.columns!, rows: parsed.rows };
  assert.equal(
    await storeTable("a", { id: "d-big", name: "Big", createdAt }, table, conn),
    true,
  );
  const upload = performance.now() - start;

  start = performance.now();
  const read = (await tableRows("a", "d-big", conn))!;
  const passes = await gradeRows(read.rows, [0, 1], { grader: "exact" });
  assert.equal(passes[1], "1".repeat(10_000));
  assert.equal([...passes[0]].filter((bit) => bit === "1").length, 6_666);
  const runs = [0, 1].map((column) => ({
    id: runId(column + 1),
    model: uploadedPrefix + table.columns.outputs[column],
    grader: "exact",
    prompt: "{}",
    column,
    passes: passes[column],
  }));
  assert.equal(
    await saveInstantRuns(
      "a",
      { datasetId: "d-big", createdAt, total: 10_000, runs },
      conn,
    ),
    null,
  );
  const grading = performance.now() - start;
  assert.equal(await count(pg, "results where passed"), 16_666);

  start = performance.now();
  const info = (await exportRun("a", runId(1), conn))!;
  const csv = await download(info, (from) => exportPage("a", info, from, conn));
  const exporting = performance.now() - start;
  assert.equal(csv.split("\r\n").length, 1 + 10_000 + 1);
  assert.ok(
    csv.endsWith(
      '\r\n10000,"Question 9999 about ""topic 8""?",Context 9999,9999,answer 9999,10000,Failed\r\n',
    ),
  );
  t.diagnostic(
    `10,000 rows on the embedded test database: upload ${upload.toFixed(0)} ms, grade and save 2 columns ${grading.toFixed(0)} ms, export ${exporting.toFixed(0)} ms`,
  );
  // Generous bounds for the slow embedded database. Postgres is faster.
  assert.ok(upload < 15_000 && grading < 15_000 && exporting < 15_000);
});
