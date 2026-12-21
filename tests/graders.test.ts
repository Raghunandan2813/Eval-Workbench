import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gradeRows,
  GradeProblem,
  lastNumber,
  numbersMatch,
  similar,
} from "../src/lib/graders";
import {
  instantGraders,
  graders,
  modelLabel,
  isUploaded,
} from "../src/lib/eval";

const row = (outputs: string[], answers: (string | null)[]) => ({
  input: "q",
  expected: answers.find(Boolean) ?? null,
  extra: { outputs, ...(answers.length > 1 ? { answers } : {}) },
});
const budget = () => ({ left: 1e8 });

test("numbers: the last number in the text, thousands separators and tolerance", () => {
  const cases: [string, number | null][] = [
    ["42", 42],
    ["The answer is 42.", 42],
    ["1,234.5", 1234.5],
    ["$1,000,000", 1000000],
    ["-3", -3],
    ["+7", 7],
    [".5", 0.5],
    ["5.", 5],
    ["1e3", 1000],
    ["2.5E-2", 0.025],
    ["50%", 50],
    ["between 3 and 5, so 4", 4],
    ["no digits", null],
    ["", null],
    ["1e999", null],
    ["12,34", 34],
  ];
  for (const [text, value] of cases)
    assert.equal(lastNumber(text), value, text);
  assert.ok(numbersMatch(0.1 + 0.2, 0.3, 0));
  assert.ok(numbersMatch(100, 100.5, 0.5));
  assert.ok(!numbersMatch(100, 100.51, 0.5));
  assert.ok(!numbersMatch(1e12, 1e12 + 1, 0));
  assert.ok(numbersMatch(-2, 2, 4));
});

// Reference Levenshtein distance on code points.
function distance(a: string, b: string) {
  const x = Array.from(a),
    y = Array.from(b);
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const curr = [i];
    for (let j = 1; j <= y.length; j++)
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
    prev = curr;
  }
  return prev[y.length];
}

test("fuzzy similarity equals full Levenshtein at every threshold", () => {
  let seed = 7;
  const random = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const letters = "abcde é";
  for (let n = 0; n < 3000; n++) {
    const word = () =>
      Array.from(
        { length: Math.floor(random() * 12) },
        () => letters[Math.floor(random() * letters.length)],
      ).join("");
    const a = word(),
      b = word();
    const threshold = 0.5 + Math.floor(random() * 51) / 100;
    const na = a.toLowerCase().replace(/\s+/g, " ").trim(),
      nb = b.toLowerCase().replace(/\s+/g, " ").trim();
    const longest = Math.max(Array.from(na).length, Array.from(nb).length);
    const want =
      longest === 0 || 1 - distance(na, nb) / longest >= threshold - 1e-9;
    assert.equal(
      similar(a, b, threshold, budget()),
      want,
      `${a} | ${b} @ ${threshold}`,
    );
  }
  assert.ok(similar("Jon Smith", "John Smith", 0.8, budget()));
  assert.ok(similar("  PARIS ", "paris", 1, budget()));
  assert.ok(similar("ｐａｒｉｓ", "paris", 1, budget()));
  assert.ok(!similar("London", "Paris", 0.5, budget()));
  assert.ok(!similar("", "Paris", 0.5, budget()));
  // Very different lengths stop before any table is built.
  const spent = budget();
  assert.ok(!similar("a", "b".repeat(4000), 0.8, spent));
  assert.equal(spent.left, 1e8);
});

test("a row passes when any correct answer matches", async () => {
  const rows = [
    row(["Paris", "paris ", "Lyon"], ["Paris", null]),
    row(["four", "4", "5"], ["4", "four"]),
    row(["", "x", "Jupiter"], ["Jupiter"]),
  ];
  // One string per output column, one character per row.
  assert.deepEqual(await gradeRows(rows, [0, 1, 2], { grader: "exact" }), [
    "110",
    "110",
    "001",
  ]);
  assert.deepEqual(await gradeRows(rows, [2], { grader: "contains" }), ["001"]);
  assert.deepEqual(await gradeRows(rows, [1], { grader: "number" }), ["010"]);
  assert.deepEqual(
    await gradeRows(rows, [2], { grader: "number", tolerance: 1 }),
    ["010"],
  );
  assert.deepEqual(
    await gradeRows(rows, [0], { grader: "fuzzy", threshold: 0.8 }),
    ["110"],
  );
});

test("graders: JSON, regex and missing answers", async () => {
  const json = [row(['{"a":1}', "{"], []), row(["[]", " null "], [])];
  // Valid JSON needs no correct answers.
  assert.deepEqual(await gradeRows(json, [0, 1], { grader: "json_valid" }), [
    "11",
    "01",
  ]);
  await assert.rejects(
    gradeRows(json, [0], { grader: "exact" }),
    (e: unknown) =>
      e instanceof GradeProblem &&
      /Row 1 has no correct answer/.test(e.message),
  );
  const patterns = [
    row(["Order #1234 shipped", "no number"], ["#\\d{4}"]),
    row(["YES", "maybe"], ["^(yes|y)$", "^sure$"]),
  ];
  assert.deepEqual(await gradeRows(patterns, [0, 1], { grader: "regex" }), [
    "11",
    "00",
  ]);
  const broken = [row(["a"], ["fine"]), row(["a"], ["(unclosed"])];
  await assert.rejects(
    gradeRows(broken, [0], { grader: "regex" }),
    (e: unknown) =>
      e instanceof GradeProblem &&
      /Row 2: Missing \) in the pattern "\(unclosed"/.test(e.message),
  );
  // A missing output cell grades as a failure, not an error.
  assert.deepEqual(
    await gradeRows([row([], ["x"])], [0], { grader: "exact" }),
    ["0"],
  );
});

test("too much work becomes an actionable message", async () => {
  const slow = Array.from({ length: 50 }, () =>
    row(["ab".repeat(2000)], ["(a|b|ab)*c"]),
  );
  await assert.rejects(
    gradeRows(slow, [0], { grader: "regex" }, { left: 10000 }),
    (e: unknown) =>
      e instanceof GradeProblem && /simpler patterns/.test(e.message),
  );
  const long = Array.from({ length: 50 }, () =>
    row(["x".repeat(3000)], ["y".repeat(3000)]),
  );
  await assert.rejects(
    gradeRows(long, [0], { grader: "fuzzy", threshold: 0.5 }, { left: 10000 }),
    (e: unknown) => e instanceof GradeProblem && /fuzzy/.test(e.message),
  );
});

test("10,000 rows with three outputs grade quickly", async () => {
  const rows = Array.from({ length: 10000 }, (_, i) =>
    row([String(i), "The answer is " + i, "wrong"], [String(i), "n" + i]),
  );
  for (const grader of [
    "exact",
    "contains",
    "number",
    "regex",
    "fuzzy",
  ] as const) {
    // CPU time, so other test files running at the same time don't count.
    const started = process.cpuUsage();
    const [a, b, c] = await gradeRows(rows, [0, 1, 2], {
      grader,
      threshold: 0.8,
    });
    const { user, system } = process.cpuUsage(started);
    const ms = (user + system) / 1000;
    assert.equal(a, "1".repeat(10000), grader);
    assert.equal(c.includes("1"), false, grader);
    assert.equal(b.length, 10000);
    assert.ok(ms < 3000, `${grader} used ${ms} ms of CPU time`);
  }
});

test("grader labels and uploaded run names", () => {
  for (const [k, v] of Object.entries(graders))
    assert.equal(instantGraders[k as keyof typeof graders], v);
  assert.equal(modelLabel("uploaded:output_v1"), "Uploaded · output_v1");
  assert.ok(isUploaded("uploaded:x") && !isUploaded("openai/gpt-oss-20b"));
  assert.equal(modelLabel("openai/gpt-oss-20b"), "GPT-OSS 20B");
});
