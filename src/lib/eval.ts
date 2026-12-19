import type { Run } from "./db/schema";
export const models = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"] as const;
export const graders = {
  exact: "Exact match",
  contains: "Contains",
  json_valid: "Valid JSON",
};
export function grade(kind: string, output: string, expected: string | null) {
  if (kind === "json_valid") {
    try {
      JSON.parse(output);
      return true;
    } catch {
      return false;
    }
  }
  if (!expected?.trim()) return false;
  const a = output.trim().toLowerCase(),
    b = expected.trim().toLowerCase();
  return kind === "exact" ? a === b : kind === "contains" && a.includes(b);
}
export function stats(run: Run) {
  const rows = run.results,
    valid = rows.filter((r) => !r.error);
  const passed = valid.filter((r) => r.passed).length;
  return {
    passed,
    errors: rows.length - valid.length,
    answered: valid.length,
    accuracy: valid.length ? Math.round((passed * 100) / valid.length) : null,
    rate: rows.length ? Math.round((passed * 100) / rows.length) : 0,
    latency: Math.round(
      valid.reduce((s, r) => s + r.latency, 0) / (valid.length || 1),
    ),
    tokens: rows.reduce((s, r) => s + r.tokensIn + r.tokensOut, 0),
  };
}
export function compare(a: Run, b: Run) {
  if (a.datasetId !== b.datasetId)
    throw Error("Choose runs from the same dataset.");
  return a.results
    .map((x) => {
      const y = b.results.find((r) => r.caseId === x.caseId);
      const change =
        !y || x.error || y.error
          ? "Error"
          : x.passed === y.passed
            ? "Unchanged"
            : x.passed
              ? "Broken"
              : "Fixed";
      return { x, y, change };
    })
    .sort((a, b) => a.change.localeCompare(b.change));
}
