import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTable, csvHeader } from "../src/lib/table";
import { exportHeader } from "../src/lib/export";
import { parseUpload } from "../src/lib/upload";
import {
  guessRole,
  guessRoles,
  primaryInput,
  rolesProblem,
  correctAnswers,
  rowAnswerCells,
  rowInputs,
  rowOutputs,
} from "../src/lib/columns";

const sample =
  "question,context,expected,expected_2,output_v1,output_v2\r\n" +
  "Capital of France?,Geography,Paris,,Paris,paris\r\n" +
  'What is 2 + 2?,"Math, basic",,four,4,"five\r\nlines"\r\n';

test("input/expected files and JSON keep the original parser and result", () => {
  for (const [file, text] of [
    ["a.csv", "input,expected\nWhat?,Yes\nWho?,"],
    ["a.csv", "input\nOnly a question"],
    ["a.csv", "\uFEFFexpected,input\r\n4,2+2"],
    ["a.csv", ",input,expected,\nx,q,a,y"],
    ["a.json", '[{"input":"2+2","expected":4},{"input":"x"}]'],
  ]) {
    const table = parseTable(file, text);
    assert.equal(table.columns, null);
    assert.deepEqual(table.rows, parseUpload(file, text));
  }
  // The original parser's messages are unchanged for these files.
  assert.throws(() => parseTable("a.csv", ""), /nonempty/);
  assert.throws(() => parseTable("a.txt", "input\na"), /CSV or JSON/);
  assert.throws(
    () => parseTable("a.csv", "input,expected\n ,a"),
    /nonempty input/,
  );
  assert.throws(() => parseTable("a.csv", 'input\n"unclosed'), /quotes/);
});

test("multi-column CSV keeps inputs, every correct answer and every output", () => {
  const { columns, rows } = parseTable("a.csv", sample);
  assert.deepEqual(columns, {
    inputs: ["question", "context"],
    answers: ["expected", "expected_2"],
    outputs: ["output_v1", "output_v2"],
  });
  assert.deepEqual(rows[0], {
    input: "Capital of France?",
    expected: "Paris",
    extra: {
      inputs: ["Geography"],
      answers: ["Paris", null],
      outputs: ["Paris", "paris"],
    },
  });
  // The first nonempty answer is what a model run checks.
  assert.equal(rows[1].expected, "four");
  assert.deepEqual(rows[1].extra?.outputs, ["4", "five\r\nlines"]);
  assert.deepEqual(rowInputs(rows[1]), ["What is 2 + 2?", "Math, basic"]);
  assert.deepEqual(correctAnswers(rows[0]), ["Paris"]);
  assert.deepEqual(rowAnswerCells(rows[1], columns!), [null, "four"]);
  assert.deepEqual(rowOutputs(rows[0]), ["Paris", "paris"]);
});

test("the input column is the one named input, otherwise the first input", () => {
  const named = parseTable("a.csv", "context,input,output\nc,q,o");
  assert.deepEqual(named.columns?.inputs, ["input", "context"]);
  assert.equal(named.rows[0].input, "q");
  assert.deepEqual(named.rows[0].extra, { inputs: ["c"], outputs: ["o"] });
  const capital = parseTable("a.csv", "Input,Expected Answer\nq,a");
  // One input and one answer fit the original storage, whatever the names.
  assert.deepEqual(capital, {
    columns: null,
    rows: [{ input: "q", expected: "a" }],
  });
  const first = parseTable("a.csv", "notes,question,response\nn,q,r");
  assert.equal(first.rows[0].input, "n");
});

test("chosen roles override guesses and must match the file", () => {
  const text = "question,label,model_answer\nq,a,o";
  const guessed = parseTable("a.csv", text);
  assert.deepEqual(guessed.columns, {
    inputs: ["question"],
    answers: ["label"],
    outputs: ["model_answer"],
  });
  assert.deepEqual(guessed.rows, [
    { input: "q", expected: "a", extra: { outputs: ["o"] } },
  ]);
  const chosen = parseTable("a.csv", text, '["input","answer","input"]');
  assert.deepEqual(chosen.columns, {
    inputs: ["question", "model_answer"],
    answers: ["label"],
    outputs: [],
  });
  assert.deepEqual(chosen.rows[0].extra, { inputs: ["o"] });
  assert.deepEqual(
    parseTable("a.csv", text, '["input","ignore","ignore"]').rows,
    [{ input: "q", expected: null }],
  );
  // Ignoring "expected" is respected even in an input/expected file.
  assert.deepEqual(
    parseTable("a.csv", "input,expected\nq,a", '["input","ignore"]').rows,
    [{ input: "q", expected: null }],
  );
  for (const bad of [
    '["input"]',
    '["input","answer","shout"]',
    "not json",
    "{}",
  ])
    assert.throws(() => parseTable("a.csv", text, bad), /match this file/);
  assert.throws(
    () => parseTable("a.csv", text, '["answer","answer","output"]'),
    /needs an input column/,
  );
});

test("column names, unnamed columns and limits", () => {
  assert.throws(() => parseTable("a.csv", "a,b,a\n1,2,3"), /unique/);
  // An unnamed column is ignored by default, as before V1.2.
  assert.deepEqual(parseTable("a.csv", "question,,output\nq,x,o").columns, {
    inputs: ["question"],
    answers: [],
    outputs: ["output"],
  });
  assert.throws(
    () =>
      parseTable(
        "a.csv",
        "question,,output\nq,x,o",
        '["input","input","output"]',
      ),
    /Name every column/,
  );
  const long = "x".repeat(81);
  assert.equal(guessRoles(["input", long])[1], "ignore");
  assert.throws(
    () => parseTable("a.csv", `input,${long}\nq,x`, '["input","input"]'),
    /up to 80 characters/,
  );
  // 21 guessed columns fall back to the original input/expected format.
  const wide = [
    "input",
    "expected",
    ...Array.from({ length: 148 }, (_, i) => "c" + i),
  ];
  const text = wide.join(",") + "\n" + wide.map((_, i) => "v" + i).join(",");
  assert.deepEqual(parseTable("a.csv", text), {
    columns: null,
    rows: [{ input: "v0", expected: "v1" }],
  });
  const noInput = Array.from({ length: 21 }, (_, i) => "c" + i).join(",");
  assert.throws(
    () => parseTable("a.csv", noInput + "\n" + noInput),
    /input column/,
  );
  const roles = JSON.stringify(Array.from({ length: 21 }, () => "input"));
  assert.throws(
    () => parseTable("a.csv", noInput + "\n" + noInput, roles),
    /up to 20/,
  );
  assert.equal(
    rolesProblem(noInput.split(","), JSON.parse(roles)),
    "Use up to 20 columns. Set the others to Ignore.",
  );
});

test("row errors name the row and column; 10,000 rows fit and 10,001 don't", () => {
  const head = "question,output\n";
  assert.throws(
    () => parseTable("a.csv", head + "q,o\n ,o"),
    /Row 2 needs text in the "question"/,
  );
  assert.throws(
    () => parseTable("a.csv", head + "q," + "x".repeat(4001)),
    /Row 1, column "output"/,
  );
  assert.throws(
    () => parseTable("a.csv", head + "q,bad\0"),
    /Row 1, column "output"/,
  );
  assert.throws(() => parseTable("a.csv", head + "q,\ud800"), /Unicode/);
  assert.throws(
    () => parseTable("a.csv", head + "q,o,extra"),
    /columns and quotes/,
  );
  assert.throws(() => parseTable("a.csv", head), /at least one row/);
  // Surrounding spaces are trimmed and blank lines don't count as rows.
  const { rows } = parseTable("a.csv", head + "\n\n  q  ,  o  \n\n");
  assert.deepEqual(rows, [
    { input: "q", expected: null, extra: { outputs: ["o"] } },
  ]);
  const many =
    head + Array.from({ length: 10000 }, (_, i) => `q${i},o${i}`).join("\n");
  const big = parseTable("a.csv", many);
  assert.equal(big.rows.length, 10000);
  assert.deepEqual(big.rows[9999], {
    input: "q9999",
    expected: null,
    extra: { outputs: ["o9999"] },
  });
  assert.throws(() => parseTable("a.csv", many + "\nq,o"), /10,000/);
});

test("role guesses", () => {
  const cases: [string, string][] = [
    ["input", "input"],
    ["question", "input"],
    ["context", "input"],
    ["Expected", "answer"],
    ["expected_2", "answer"],
    ["Expected Answer", "answer"],
    ["correct_answer", "answer"],
    ["answer", "answer"],
    ["answers", "answer"],
    ["label", "answer"],
    ["gold", "answer"],
    ["ground truth", "answer"],
    ["reference", "answer"],
    ["reference_text", "input"],
    ["output", "output"],
    ["output_v1", "output"],
    ["output2", "output"],
    ["response", "output"],
    ["chatbot_response", "output"],
    ["model_answer", "output"],
    ["predicted_label", "output"],
    ["prediction", "output"],
    ["completion", "output"],
    ["actual", "output"],
    ["expected_output", "answer"],
    ["ideal_response", "answer"],
    ["throughput", "input"],
    ["", "ignore"],
    ["   ", "ignore"],
    ["#", "ignore"],
    [" # ", "ignore"],
    ["latency_ms", "ignore"],
    ["Latency", "ignore"],
    ["tokens_in", "ignore"],
    ["Tokens Out", "ignore"],
    ["tokens", "input"],
    ["latency_budget", "input"],
    // Only a run's own export skips these; see the export test below.
    ["result", "input"],
    ["error", "input"],
  ];
  for (const [name, role] of cases) assert.equal(guessRole(name), role, name);
  assert.equal(primaryInput(["a", "input"], ["input", "input"]), 1);
  assert.equal(primaryInput(["a", "b"], ["answer", "input"]), 1);
  assert.equal(primaryInput(["a"], ["output"]), -1);
  assert.equal(
    rolesProblem(["a", "a"], ["input", "input"]),
    "CSV column names must be unique.",
  );
  assert.equal(
    rolesProblem(["a", ""], ["input", "output"]),
    "Name every column you use, or set it to Ignore.",
  );
  assert.match(rolesProblem(["a"], ["output"]), /input column/);
  assert.equal(rolesProblem(["q", "o"], ["input", "output"]), "");
  assert.deepEqual(csvHeader("\uFEFF a ;b; c\n1;2;3"), ["a", "b", "c"]);
  assert.deepEqual(csvHeader("x\ty\n1\t2"), ["x", "y"]);
  assert.equal(csvHeader('"unclosed'), null);
});

test("a run's own export uploads again with its inputs, answers and output", () => {
  const columns = {
    inputs: ["question", "context"],
    answers: ["expected", "expected_2"],
    outputs: ["output_v1", "output_v2"],
  };
  const run = (model: string, cols = columns) => ({
    id: "r-1",
    model,
    status: "completed",
    datasetId: "d-1",
    columns: cols,
  });
  // A model or chatbot run, a graded upload, and a run of an older
  // input/expected dataset, as Export CSV writes them.
  const header = exportHeader(run("groq:openai/gpt-oss-20b"));
  assert.deepEqual(header, [
    "#",
    "question",
    "context",
    "expected",
    "expected_2",
    "output",
    "result",
    "error",
    "latency_ms",
    "tokens_in",
    "tokens_out",
  ]);
  assert.deepEqual(guessRoles(header), [
    "ignore",
    "input",
    "input",
    "answer",
    "answer",
    "output",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
  ]);
  assert.equal(primaryInput(header, guessRoles(header)), 1);
  const graded = exportHeader(run("uploaded:output_v2"));
  assert.deepEqual(guessRoles(graded), [
    "ignore",
    "input",
    "input",
    "answer",
    "answer",
    "output",
    "ignore",
  ]);
  const old = exportHeader(run("groq:openai/gpt-oss-20b", null as never));
  assert.deepEqual(guessRoles(old), [
    "ignore",
    "input",
    "answer",
    "output",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
  ]);
  // The server reads the file the same way: the export's extra columns
  // aren't stored, and the old run's output can be graded again.
  const csv =
    "\uFEFF" +
    header.join(",") +
    "\r\n1,What is 2 + 2?,Math,4,four,4,Passed,,120,10,2\r\n";
  const table = parseTable("run-abc1234.csv", csv);
  assert.deepEqual(table.columns, {
    inputs: ["question", "context"],
    answers: ["expected", "expected_2"],
    outputs: ["output"],
  });
  assert.deepEqual(table.rows[0], {
    input: "What is 2 + 2?",
    expected: "4",
    extra: { inputs: ["Math"], answers: ["4", "four"], outputs: ["4"] },
  });
  // Elsewhere "result" and "error" may be a dataset's own columns.
  assert.deepEqual(guessRoles(["error", "label"]), ["input", "answer"]);
  assert.deepEqual(guessRoles(["question", "result"]), ["input", "input"]);
  assert.deepEqual(guessRoles(["result", "#"]), ["input", "ignore"]);
});
