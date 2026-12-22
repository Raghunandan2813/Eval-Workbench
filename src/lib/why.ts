// Why one row passed or failed, in plain words, for the run page's side
// panel. It follows the grading rules in eval.ts, graders.ts and
// decisions.ts.
import type { Run } from "./db/schema";
import { readDecision } from "./decisions";
import { isUploaded } from "./eval";

export type RowState = "Passed" | "Failed" | "Error" | "Skipped" | "Pending";

// The tolerance or similarity saved with a graded upload.
function settings(run: Pick<Run, "model" | "prompt">) {
  if (!isUploaded(run.model)) return {};
  try {
    const s = JSON.parse(run.prompt) as {
      tolerance?: unknown;
      threshold?: unknown;
    };
    return {
      tolerance: typeof s.tolerance === "number" ? s.tolerance : undefined,
      threshold: typeof s.threshold === "number" ? s.threshold : undefined,
    };
  } catch {
    return {};
  }
}

// accepted: how many correct answers the row has.
export function rowReason(
  run: Pick<Run, "grader" | "model" | "prompt">,
  state: RowState,
  accepted: number,
) {
  if (state === "Pending") return "This row hasn’t been answered yet.";
  if (state === "Skipped")
    return "The run stopped before this row was answered.";
  if (state === "Error")
    return "The request failed, so this row counts as a request error, not as a wrong answer.";
  const pass = state === "Passed";
  const { grader } = run;
  if (grader === "json_valid")
    return pass
      ? "Valid JSON: the answer is valid JSON."
      : "Valid JSON: the answer isn’t valid JSON.";
  if (grader === "score") {
    const d = readDecision(run.prompt);
    const minimum = d?.type === "score" ? " of " + d.minimum : "";
    return pass
      ? `Rubric score: the score is at or above the passing score${minimum}.`
      : `Rubric score: the score is below the passing score${minimum}, or there is no score.`;
  }
  const known = ["exact", "contains", "number", "regex", "fuzzy"];
  if (!known.includes(grader))
    return pass ? "The answer passed." : "The answer failed.";
  if (!accepted)
    return "This row has no correct answer to compare with, so it can’t pass.";
  const one = accepted === 1;
  // The answer, or patterns, the grader compared with.
  const some = one
    ? "the expected answer"
    : `one of the ${accepted} correct answers`;
  const any = one
    ? "the expected answer"
    : `any of the ${accepted} correct answers`;
  switch (grader) {
    case "exact":
      return pass
        ? `Exact match: the answer is the same as ${some}. Capital letters and spaces at the ends don’t count.`
        : `Exact match: the answer isn’t the same as ${any}.`;
    case "contains":
      return pass
        ? `Contains: the answer includes ${some}.`
        : `Contains: the answer doesn’t include ${any}.`;
    case "number": {
      const t = "±" + (settings(run).tolerance ?? 0);
      return pass
        ? `Number: the last number in the answer is within ${t} of the number in ${some}.`
        : `Number: the answer has no last number within ${t} of the number in ${any}.`;
    }
    case "regex":
      return pass
        ? `Regular expression: the answer matches ${one ? "the pattern" : `one of the ${accepted} patterns`}.`
        : `Regular expression: the answer doesn’t match ${one ? "the pattern" : `any of the ${accepted} patterns`}.`;
    default: {
      const p = Math.round((settings(run).threshold ?? 0.8) * 100) + "%";
      return pass
        ? `Fuzzy match: the answer is at least ${p} similar to ${some}.`
        : `Fuzzy match: the answer is less than ${p} similar to ${any}.`;
    }
  }
}
