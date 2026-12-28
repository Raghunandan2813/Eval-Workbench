// Graders for uploaded outputs. They run in the web app with no model call,
// and in the browser for the landing page's examples.
import { grade, type InstantGrader } from "./eval";
import {
  codePoints,
  compilePattern,
  PatternError,
  testPattern,
  WorkLimit,
  type Budget,
  type Pattern,
} from "./regex";
import { correctAnswers, rowOutputs } from "./columns";
import type { CaseExtra } from "./db/schema";

export type GradeOptions = {
  grader: InstantGrader;
  // Number: largest allowed difference. Fuzzy: minimum similarity, 0.5–1.
  tolerance?: number;
  threshold?: number;
};
// A problem with the person's data. The message is safe to show.
export class GradeProblem extends Error {}

// About one second of grading on one server core. A dataset that needs
// more gets an actionable message instead of slowing other requests.
export const GRADE_BUDGET = 150_000_000;

// The last number in the text. Commas between thousands are removed:
// "1,234.5" reads 1234.5. Use a dot for decimals.
const NUMBER = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?/gi;
export function lastNumber(text: string): number | null {
  let last: string | null = null;
  for (const m of text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1").matchAll(NUMBER))
    last = m[0];
  if (last === null) return null;
  const value = Number(last);
  return Number.isFinite(value) ? value : null;
}
export function numbersMatch(a: number, b: number, tolerance: number) {
  // A few units in the last place absorb decimal-to-binary rounding.
  const noise = 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= tolerance + noise;
}

// Case, Unicode width variants and runs of spaces don't count as edits.
const normalize = (s: string) =>
  codePoints(s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim());

// Levenshtein similarity: 1 - edits / longer length. Only the diagonal
// band that can still reach the threshold is computed, and the search
// stops as soon as every path needs too many edits.
export function similar(
  output: string,
  answer: string,
  threshold: number,
  budget: Budget,
) {
  let a = normalize(output),
    b = normalize(answer);
  if (a.length > b.length) [a, b] = [b, a];
  const n = a.length,
    m = b.length;
  if (!m) return true;
  const k = Math.floor((1 - threshold) * m + 1e-9);
  if (m - n > k) return false;
  if (!n) return true;
  const far = k + 1;
  let prev = new Int32Array(m + 1),
    curr = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j <= k ? j : far;
  for (let i = 1; i <= n; i++) {
    const lo = Math.max(1, i - k),
      hi = Math.min(m, i + k);
    budget.left -= hi - lo + 1;
    if (budget.left < 0) throw new WorkLimit();
    curr[lo - 1] = lo === 1 && i <= k ? i : far;
    let best = curr[lo - 1];
    const ai = a[i - 1];
    for (let j = lo; j <= hi; j++) {
      let v = prev[j - 1] + (ai === b[j - 1] ? 0 : 1);
      if (prev[j] + 1 < v) v = prev[j] + 1;
      if (curr[j - 1] + 1 < v) v = curr[j - 1] + 1;
      curr[j] = v > far ? far : v;
      if (curr[j] < best) best = curr[j];
    }
    if (hi < m) curr[hi + 1] = far;
    if (best > k) return false;
    const done = prev;
    prev = curr;
    curr = done;
  }
  return prev[m] <= k;
}

type Row = { input: string; expected: string | null; extra?: CaseExtra | null };

// Returns one string per chosen output column, "1" for a pass and "0" for
// a fail at each row position. Yields to other requests while it works.
export async function gradeRows(
  rows: Row[],
  picks: number[],
  options: GradeOptions,
  budget: Budget = { left: GRADE_BUDGET },
): Promise<string[]> {
  const { grader } = options;
  const answers = rows.map(correctAnswers);
  if (grader !== "json_valid") {
    const missing = answers.findIndex((list) => !list.length);
    if (missing >= 0)
      throw new GradeProblem(
        `Row ${missing + 1} has no correct answer. Add one, or choose Valid JSON.`,
      );
  }
  // Compile each distinct pattern once, and report the first invalid one.
  const patterns = new Map<string, Pattern>();
  if (grader === "regex")
    for (let i = 0; i < rows.length; i++)
      for (const source of answers[i]) {
        if (patterns.has(source)) continue;
        try {
          patterns.set(source, compilePattern(source));
        } catch (e) {
          if (!(e instanceof PatternError)) throw e;
          throw new GradeProblem(
            `Row ${i + 1}: ${e.message} in the pattern "${source.slice(0, 80)}".`,
          );
        }
      }
  const tolerance = options.tolerance ?? 0,
    threshold = options.threshold ?? 0.8;
  const numbers = new Map<string, number | null>();
  const numberOf = (text: string) => {
    let value = numbers.get(text);
    if (value === undefined) numbers.set(text, (value = lastNumber(text)));
    return value;
  };
  const passes = (output: string, accepted: string[]) => {
    switch (grader) {
      case "json_valid":
        return grade("json_valid", output, null);
      case "exact":
      case "contains":
        return accepted.some((answer) => grade(grader, output, answer));
      case "number": {
        const value = lastNumber(output);
        return (
          value !== null &&
          accepted.some((answer) => {
            const expected = numberOf(answer);
            return (
              expected !== null && numbersMatch(value, expected, tolerance)
            );
          })
        );
      }
      case "regex": {
        const chars = codePoints(output);
        return accepted.some((source) =>
          testPattern(patterns.get(source)!, chars, budget),
        );
      }
      case "fuzzy":
        return accepted.some((answer) =>
          similar(output, answer, threshold, budget),
        );
    }
  };
  const bits = picks.map(() => new Uint8Array(rows.length));
  let paused = performance.now();
  try {
    for (let i = 0; i < rows.length; i++) {
      const outputs = rowOutputs(rows[i]);
      for (let k = 0; k < picks.length; k++)
        bits[k][i] = passes(outputs[picks[k]] ?? "", answers[i]) ? 49 : 48;
      // Let other requests on this server run between slices of work.
      if ((i & 255) === 255 && performance.now() - paused > 10) {
        await new Promise((resolve) => setImmediate(resolve));
        paused = performance.now();
      }
    }
  } catch (e) {
    if (!(e instanceof WorkLimit)) throw e;
    throw new GradeProblem(
      grader === "fuzzy"
        ? "These answers are too long for fuzzy matching. Use a higher similarity, Contains or a regular expression."
        : "These patterns need too much work for this dataset. Use simpler patterns or shorter outputs.",
    );
  }
  return bits.map((row) => new TextDecoder().decode(row));
}
