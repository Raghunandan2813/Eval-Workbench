import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compilePattern,
  testPattern,
  PatternError,
  WorkLimit,
  MAX_STATES,
} from "../src/lib/regex";

const matches = (pattern: string, text: string) =>
  testPattern(compilePattern(pattern), text, { left: 1e8 });

test("answers match JavaScript's /pattern/is on common syntax", () => {
  const patterns = [
    "abc",
    "^abc$",
    "a|b|c",
    "^(yes|no)$",
    "colou?r",
    "\\d+",
    "^\\d{3}-\\d{4}$",
    "[a-z]+@[a-z]+\\.com",
    "\\bcat\\b",
    "\\Bcat",
    "^$",
    "a{2,3}",
    "a{2,}",
    "a{0,1}b",
    "(ab)*c",
    "(a|ab)(c|bcd)(d*)",
    "[^0-9]+",
    "[\\w.-]+",
    "\\s+",
    "^\\S+$",
    "x*",
    "(?:a|b)+c",
    "[A-Z]",
    "[^a]",
    "\\W",
    "[\\W]",
    "[^\\W]",
    "a.c",
    "^.*$",
    "\\.",
    "\\(\\)",
    "[]a]",
    "[a-]",
    "[-a]",
    "[a-z-9]",
    "[\\d-z]",
    "\\x41",
    "\\u0042",
    "\\t",
    "a{,5}",
    "a{x}",
    "}",
    "]",
    "(a)(b)?",
    "a+?b",
    "(?:)",
    "(?:)*",
    "^\\s*answer:\\s*(\\d+)\\s*$",
    "(^a|b$)",
    "a{3}",
    "(a{2}){2}",
    "^[\\s\\S]{2,4}$",
    "[^]",
    "[]",
    "\\/",
  ];
  const texts = [
    "",
    "abc",
    "ABC",
    "yes",
    "No",
    "color",
    "COLOUR",
    "123",
    "555-1234",
    "bob@mail.com",
    "the cat sat",
    "concat",
    "aa",
    "aaa",
    "aaaa",
    "b",
    "ab",
    "ababc",
    "abcd",
    "abcdd",
    "x y",
    "a.c",
    "abc\ndef",
    ".",
    "()",
    "]",
    "-",
    "9",
    "z",
    "A",
    "B",
    "\t",
    "{,5}",
    "a{,5}",
    "a{x}",
    "}",
    "aab",
    "Answer: 42 ",
    "K",
    "k",
    "_",
    "Éé",
    "/",
  ];
  let checked = 0;
  for (const p of patterns) {
    const js = new RegExp(p, "is");
    const ours = compilePattern(p);
    for (const t of texts) {
      assert.equal(
        testPattern(ours, t, { left: 1e8 }),
        js.test(t),
        `${p} on ${JSON.stringify(t)}`,
      );
      checked++;
    }
  }
  assert.ok(checked > 2000);
});

test("matching ignores case, reads whole code points and lets . match a line break", () => {
  assert.ok(matches("é", "CAFÉ"));
  assert.ok(matches("[à-ÿ]+", "ÉTÉ"));
  assert.ok(matches("^.$", "😀"));
  assert.ok(matches("^a.b$", "a\nb"));
  assert.ok(matches("^straße$", "STRASSE") === false);
  assert.ok(matches("^paris$", "Paris"));
  assert.ok(!matches("^paris$", "Paris!"));
});

test("unsupported or broken patterns explain the problem", () => {
  for (const [pattern, message] of [
    ["(", /Missing \)/],
    [")", /Unmatched/],
    ["a**", /Nothing to repeat/],
    ["*a", /Nothing to repeat/],
    ["{2}", /Nothing to repeat/],
    ["^*", /Nothing to repeat/],
    ["\\b+", /Nothing to repeat/],
    ["[a", /Missing \]/],
    ["[z-a]", /out of order/],
    ["\\", /end of pattern/],
    ["(?=a)", /Lookarounds/],
    ["(?<n>a)", /named groups/],
    ["\\1", /Backreferences/],
    ["\\k<n>", /Backreferences/],
    ["a{3,2}", /out of order/],
    ["a{1001}", /at most 1000/],
    ["\\p{L}", /property/],
    ["\\xZZ", /Invalid escape/],
    ["(a{100}){100}", /too complex/],
    ["(".repeat(101) + ")".repeat(101), /nested/],
  ] as const)
    assert.throws(
      () => compilePattern(pattern),
      (e: unknown) => e instanceof PatternError && message.test(e.message),
      pattern,
    );
  // The largest allowed repetition still compiles.
  assert.ok(compilePattern("a{1000}").op.length <= MAX_STATES);
});

test("catastrophic backtracking patterns finish in linear time", () => {
  const long = "a".repeat(4000) + "!";
  const started = performance.now();
  for (const p of [
    "(a+)+$",
    "^(a|a)*$",
    "(a|aa)+$",
    "(a*)*b",
    "^(\\w+\\s?)*$",
    "(x+x+)+y",
  ])
    assert.equal(matches(p, long), false, p);
  // JavaScript's own engine would take far longer than the age of the universe here.
  assert.ok(performance.now() - started < 2000);
});

test("a shared work budget stops very expensive grading", () => {
  const budget = { left: 5000 };
  assert.throws(
    () =>
      testPattern(compilePattern("(a|b|c|d)*e"), "abcd".repeat(1000), budget),
    WorkLimit,
  );
  assert.ok(budget.left < 0);
  // A pattern can be reused many times without state from earlier texts.
  const reused = compilePattern("^ok$");
  for (let i = 0; i < 1000; i++)
    assert.equal(
      testPattern(reused, i % 2 ? "ok" : "no", { left: 1e6 }),
      i % 2 === 1,
    );
});
