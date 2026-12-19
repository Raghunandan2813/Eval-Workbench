import test from "node:test";
import assert from "node:assert/strict";
import { parseUpload } from "../src/lib/upload";
import { grade, compare, stats } from "../src/lib/eval";
import { samples } from "../src/lib/demo";
test("upload formats and limits", () => {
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
    "input\n" + "a\n".repeat(60),
  ])
    assert.throws(() => parseUpload("a.csv", text));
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
