import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkReply,
  compareAnswers,
  finalAnswer,
  readNumber,
  type Match,
} from "../src/lib/ai-check";
import type { AiProvider } from "../src/lib/ai-models";
import {
  aiModels,
  askText,
  isOpen,
  MAX_QUESTION,
  outcome,
  tryLimits,
  tryOrder,
  worstCaseUsd,
  type Try,
  type TryStatus,
  type TryVerdict,
} from "../src/lib/ai-test";

test("answers: code decides only what it can prove", () => {
  const cases: [string, string, Match][] = [
    // The same value, written another way.
    ["0.5", "1/2", "same"],
    ["1/2", "0.5", "same"],
    ["3/7", "6/14", "same"],
    ["1,000", "1000", "same"],
    ["1000", "1 000", "same"],
    ["100000", "1,00,000", "same"],
    ["2184341", "$2{,}184{,}341$", "same"],
    ["2184341", "\\boxed{2184341}", "same"],
    ["1/2", "\\frac{1}{2}", "same"],
    ["-1/2", "-\\dfrac{1}{2}", "same"],
    ["-0.5", "−1/2", "same"],
    ["5000", "5e3", "same"],
    ["10", "1e1", "same"],
    ["300000000", "3 × 10^8", "same"],
    ["300000000", "3 \\times 10^{8}", "same"],
    ["1000000", "10^6", "same"],
    ["50%", "0.5", "same"],
    ["12.5%", "1/8", "same"],
    ["42", "42.", "same"],
    ["x = 5", "5", "same"],
    ["5", "N = 5", "same"],
    ["7", "007", "same"],
    [".5", "0.5", "same"],
    ["5.", "5", "same"],
    ["0", "-0", "same"],
    ["1e9999", "1e9999", "same"],
    ["Paris", "Paris", "same"],
    ["n(n+1)/2", "$n(n+1)/2$", "same"],
    // Another value. "12" contains "2", which must not make it right.
    ["2184341", "2184340", "different"],
    ["2184341", "1092170", "different"],
    ["2", "12", "different"],
    ["1/3", "0.35", "different"],
    ["3.14159", "3.3", "different"],
    ["50%", "0.7", "different"],
    ["0.001", "0", "different"],
    // Perhaps rounded, or a missing % sign.
    ["1/3", "0.3333", "unsure"],
    ["1/3", "0.34", "unsure"],
    ["3.14159", "3.1416", "unsure"],
    ["3.14159", "3.15", "unsure"],
    ["3.14159", "3.2", "unsure"],
    ["299792458", "3 × 10^8", "unsure"],
    ["50%", "50", "unsure"],
    ["50", "50%", "unsure"],
    // Could mean two things, or isn't a single number.
    ["2", "x = 2 or x = -2", "unsure"],
    ["42", "42 cm", "unsure"],
    ["$42", "42", "unsure"],
    ["0,5", "0.5", "unsure"],
    ["1 1/2", "1.5", "unsure"],
    ["11/2", "1 1/2", "unsure"],
    ["10⁶", "106", "unsure"],
    ["106", "10⁶", "unsure"],
    ["1,2,3", "123", "unsure"],
    ["1, 2", "12", "unsure"],
    ["3/7", "3/7/1", "unsure"],
    ["2^10", "1024", "unsure"],
    ["1/0", "5", "unsure"],
    ["1e99999", "5", "unsure"],
    ["e5", "5", "unsure"],
    ["", "", "unsure"],
    // Words and formulas are for a judge.
    ["Paris", "paris", "unsure"],
    ["n(n+1)/2", "(n^2+n)/2", "unsure"],
  ];
  for (const [expected, given, want] of cases)
    assert.equal(
      compareAnswers(expected, given),
      want,
      JSON.stringify([expected, given]),
    );
});

test("the last Answer line counts, with or without Markdown", () => {
  const cases: [string, string | null][] = [
    ["Some work.\nAnswer: 42", "42"],
    ["**Answer:** 42", "42"],
    ["**Answer: 42**", "42"],
    ["- **Final Answer**: 9", "9"],
    ["> Answer: 3", "3"],
    ["The answer is: 7.", "7."],
    ["### Final answer: $\\frac{1}{2}$", "$\\frac{1}{2}$"],
    ["Answer: 1\nWait, I made a mistake.\nAnswer: 2", "2"],
    ["Answer:\n\\[\n42\n\\]", "\\[\n42\n\\]"],
    ["The final answer is 7", null],
    ["The user asked: what's the answer: 5?", null],
    ["Answer:", null],
  ];
  for (const [reply, want] of cases)
    assert.equal(finalAnswer(reply), want, JSON.stringify(reply));
  // Without that line, a short reply is the answer. A long one names none.
  assert.deepEqual(checkReply("391", " 391\n"), {
    final: "391",
    match: "same",
  });
  assert.deepEqual(checkReply("391", "x".repeat(300)), {
    final: null,
    match: "unsure",
  });
  // A number earlier in the reply never counts as the answer.
  assert.equal(
    checkReply("391", "17 × 23 = 391.\nAnswer: 400").match,
    "different",
  );
});

test("hostile answers are read quickly", () => {
  const start = performance.now();
  const digits = "7".repeat(2000);
  assert.equal(compareAnswers(digits, digits + "/1"), "unsure", "too long");
  assert.equal(compareAnswers(digits, digits), "same");
  assert.notEqual(compareAnswers("1e9999", "1.5e-9999"), "same");
  for (const s of [
    "{".repeat(2000),
    "\\boxed{".repeat(280),
    "1,".repeat(1000),
    "1 ".repeat(1000),
    "$".repeat(1999),
    "*".repeat(2000),
    "1".repeat(1999) + "x",
    " ".repeat(2000) + "x",
  ]) {
    checkReply(s, s + "y");
    finalAnswer(("\n" + s).repeat(30));
  }
  // A model stuck on blank characters, before and after its answer.
  const stuck = "\n ".repeat(100_000);
  assert.equal(checkReply("42", stuck + "Answer: 42" + stuck).match, "same");
  assert.equal(checkReply("42", "Answer: 42 cm" + stuck).match, "unsure");
  const ms = performance.now() - start;
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
  assert.equal(readNumber("9".repeat(2001)), null);
});

test("a model that says it has no answer isn't wrong", () => {
  const cases: [string, string, Match | "none"][] = [
    ["391", "I ran out of ideas.\nAnswer: unknown", "none"],
    ["n(n+1)/2", "**Answer:** Unknown.", "none"],
    ["391", "Answer: unknown to me", "unsure"],
    // Unless that is the answer.
    ["unknown", "Answer: unknown", "same"],
    ["Unknown.", "Answer: unknown", "unsure"],
  ];
  for (const [expected, reply, match] of cases)
    assert.equal(checkReply(expected, reply).match, match, reply);
});

test("a model gets the question, and a try has a highest price", () => {
  const text = askText("What is 6 × 7?", true);
  assert.ok(text.startsWith("What is 6 × 7?\n"));
  assert.match(text, /You can run Python code, without internet access/);
  assert.match(text, /line that starts with "Answer:"/);
  assert.match(text, /write "Answer: unknown"/);
  assert.match(askText("What is 6 × 7?", false), /You can't run code/);
  const most = (p: AiProvider, q: string, code: boolean) =>
    Number(worstCaseUsd(p, q, code).toFixed(2));
  // Every token it may use, plus the question.
  assert.equal(most("openai", "x", false), 0.65);
  assert.equal(most("anthropic", "x", false), 1.29);
  // The longest question, in letters of three bytes each.
  assert.equal(most("anthropic", "क".repeat(MAX_QUESTION), false), 1.59);
  // With code: its work is read again after each program, and OpenAI's
  // computer costs 3 cents.
  assert.equal(most("openai", "x", true), 0.97);
  assert.equal(most("anthropic", "x", true), 2.8);
  assert.deepEqual(tryOrder, ["openai", "anthropic"], "cheaper model first");
  assert.equal(tryLimits.effort, "high");
});

let made = 0;
const attempt = (
  provider: AiProvider,
  status: TryStatus,
  verdict: TryVerdict | null = null,
): Try => ({
  id: "t" + ++made,
  provider,
  model: aiModels[provider].id,
  status,
  verdict,
  checkedBy: null,
});
test("what a question's tries add up to", () => {
  const sol = (s: TryStatus, v?: TryVerdict) => attempt("openai", s, v);
  const opus = (s: TryStatus, v?: TryVerdict) => attempt("anthropic", s, v);
  const cases: [Try[], string, string, RegExp?][] = [
    [[sol("queued"), opus("waiting")], "testing", "Testing", /GPT-6.2 Sol is/],
    [
      [sol("running"), opus("running")],
      "testing",
      "Testing",
      /GPT-6.2 Sol and Claude Opus 5.6 are working/,
    ],
    [[sol("done", "solved")], "solved", "Solved by GPT-6.2 Sol"],
    [
      [sol("done", "wrong"), opus("done", "solved")],
      "solved",
      "Solved by Claude Opus 5.6",
    ],
    [
      [sol("done", "wrong"), opus("done", "wrong")],
      "stumped",
      "Stumped both",
      /both got it wrong\. One try can be luck/,
    ],
    // Every model was wrong more than once: no more doubt about luck.
    [
      [
        sol("done", "wrong"),
        opus("done", "wrong"),
        sol("done", "wrong"),
        opus("done", "wrong"),
      ],
      "stumped",
      "Stumped both",
      /^GPT-6.2 Sol and Claude Opus 5.6 both got it wrong\.$/,
    ],
    // Solved once is solved, whatever happened before or after.
    [
      [sol("done", "wrong"), sol("done", "solved"), sol("done", "wrong")],
      "solved",
      "Solved by GPT-6.2 Sol",
    ],
    [
      [sol("done", "wrong")],
      "stumped",
      "Stumped GPT-6.2 Sol",
      /Claude Opus 5.6 hasn’t given an answer yet/,
    ],
    // A failed or cut-off try is not a win for the question.
    [
      [sol("done", "wrong"), opus("done", "none")],
      "stumped",
      "Stumped GPT-6.2 Sol",
    ],
    [[sol("done", "none"), opus("failed")], "unknown", "No result yet"],
    [[sol("failed"), opus("waiting")], "unknown", "No result yet"],
    [[sol("done", "check"), opus("waiting")], "check", "Needs your check"],
    [[], "unknown", "No result yet"],
  ];
  for (const [tries, state, label, text] of cases) {
    const got = outcome(tries);
    assert.equal(got.state, state, label);
    assert.equal(got.label, label);
    if (text) assert.match(got.text, text);
  }
  // A model that has since been replaced keeps its own name.
  const old = { ...sol("done", "solved"), model: "gpt-6-old" };
  assert.equal(outcome([old]).label, "Solved by gpt-6-old");
  assert.ok(isOpen(sol("queued")) && !isOpen(opus("waiting")));
});
