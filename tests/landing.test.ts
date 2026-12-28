// The landing page's figures follow from its saved rows: the app's own
// grader gives the same scores, with the file as it was and with its dates
// fixed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dateRows,
  questionParts,
  questions,
  runs,
  wrongRows,
} from "../src/app/landing-data";
import { grade } from "../src/lib/eval";

const rows = (list: { row: number }[]) => list.map((r) => r.row);

test("both models' scores follow from the saved rows", () => {
  const score = (model: number, fixed: boolean) =>
    questions -
    wrongRows.filter((r) => {
      const reply = model === 0 || r.both ? r.got : r.expected;
      return !grade("exact", reply, fixed && r.both ? r.got : r.expected);
    }).length;
  const scores = runs.map((_, i) => [score(i, false), score(i, true)]);
  assert.deepEqual(scores, [
    [333, 346],
    [336, 349],
  ]);
  assert.deepEqual(
    runs.map((r) => r.right),
    scores.map(([, after]) => after),
  );
  assert.equal(Math.round(runs[1].usd / runs[0].usd), 16);
});

test("the corrected key is the date in each question", () => {
  assert.deepEqual(
    rows(dateRows),
    [8, 24, 87, 143, 152, 171, 185, 220, 236, 255, 293, 303, 345],
  );
  assert.deepEqual(
    rows(wrongRows.filter((r) => r.both)).sort(),
    rows(dateRows).sort(),
  );
  for (const { question, expected, got } of dateRows) {
    assert.equal(got, /\d{4}-\d\d-\d\d/.exec(question)?.[0]);
    assert.equal(expected, got.split("-").reverse().join("-"));
  }
});

test("a question is shown word for word", () => {
  for (const row of wrongRows)
    assert.equal(
      questionParts(row)
        .join(" ")
        .trim()
        .replaceAll("\u2011", "-")
        .replaceAll("\u00a0", " "),
      row.question,
    );
});
