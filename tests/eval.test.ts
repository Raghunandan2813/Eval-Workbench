import test from "node:test";
import assert from "node:assert/strict";
import { parseUpload } from "../src/lib/upload";
import { grade, compare, stats } from "../src/lib/eval";
import { samples } from "../src/lib/demo";
test("upload formats and limits", () => {
  assert.throws(
    () => parseUpload("a.json", '[{"input":"\\ud800"}]'),
    /Unicode/,
  );
  assert.throws(
    () => parseUpload("a.json", '[{"input":"question","expected":"\\udc00"}]'),
    /Unicode/,
  );
  assert.equal(
    parseUpload("a.csv", 'input,expected\n"one, two",3')[0].input,
    "one, two",
  );
  assert.equal(
    parseUpload("a.json", '[{"input":"2+2","expected":4}]')[0].expected,
    "4",
  );
  for (const text of [
    "",
    "wrong\nfoo",
    "input,expected\n ,a",
    "input\n" + "a\n".repeat(10001),
    "input\nbad\0data",
  ])
    assert.throws(() => parseUpload("a.csv", text));
});
test("duplicate CSV headers fail quietly and quoted columns stay aligned", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const header of [
    "input,input",
    "input,expected, expected ",
    'input,"input"',
  ]) {
    assert.throws(() => parseUpload("a.csv", header + "\na,b"), /unique/);
  }
  assert.equal(warn.mock.callCount(), 0);
  assert.deepEqual(
    parseUpload(
      "a.csv",
      '\uFEFFother,expected, input \r\n"one,two",result,"hello\r\nworld"',
    ),
    [{ input: "hello\r\nworld", expected: "result" }],
  );
  assert.throws(() => parseUpload("a.csv", "input,expected\nmissing"));
  assert.throws(() => parseUpload("a.csv", "input,expected\na,b,extra"));
});
test("CSV and JSON preserve 10,000 questions and reject overflow without truncating", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    input: "Question " + i,
    expected: String(i),
  }));
  const lines = rows.map((r) => r.input + "," + r.expected);
  const csv = "input,expected\r\n" + lines.join("\r\n") + "\r\n";
  assert.deepEqual(parseUpload("a.csv", csv), rows);
  const spaced = csv.replace(
    "Question 5000,",
    "\r\n".repeat(200) + "Question 5000,",
  );
  assert.deepEqual(parseUpload("a.csv", spaced), rows);
  assert.throws(() => parseUpload("a.csv", spaced + "Extra,0"), /10,000/);
  assert.throws(() => parseUpload("a.csv", 'input,expected\n"unclosed,1'));
  assert.deepEqual(parseUpload("a.json", JSON.stringify(rows)), rows);
  assert.throws(() => parseUpload("a.csv", csv + "Extra,0"), /10,000/);
  assert.throws(
    () => parseUpload("a.json", JSON.stringify([...rows, rows[0]])),
    /10,000/,
  );
  assert.equal(parseUpload("a.csv", "input\n" + "a\n".repeat(51)).length, 51);
});
test("graders", () => {
  assert.ok(grade("exact", " Paris ", "PARIS"));
  assert.ok(grade("contains", "Hello world", "world"));
  assert.ok(!grade("contains", "hello", ""));
  assert.ok(grade("json_valid", "{}", null));
  assert.ok(!grade("json_valid", "{", null));
});
test("comparison and regressions", () => {
  const rows = compare(samples[1], samples[0]);
  assert.equal(rows[0].change, "Broken");
  assert.equal(rows.filter((x) => x.change === "Fixed").length, 4);
  assert.equal(stats(samples[0]).rate, 90);
  assert.throws(() =>
    compare({ ...samples[0], datasetId: "other" }, samples[1]),
  );
});
