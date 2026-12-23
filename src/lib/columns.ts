// Column roles for multi-column uploads. Shared by the upload form and the
// server so a guess in the browser always matches the server's guess.
import type { CaseExtra, TableColumns } from "./db/schema";

export const columnRoles = ["input", "answer", "output", "ignore"] as const;
export type ColumnRole = (typeof columnRoles)[number];
export const roleLabels: Record<ColumnRole, string> = {
  input: "Input",
  answer: "Correct answer",
  output: "Output to grade",
  ignore: "Ignore",
};
// Columns a dataset can use, and columns a file can contain.
export const MAX_COLUMNS = 20;
export const MAX_FILE_COLUMNS = 100;
export const MAX_COLUMN_NAME = 80;

// Lowercase and use underscores, so "Expected Answer 2" reads expected_answer_2.
function key(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function guessRole(name: string): ColumnRole {
  const k = key(name);
  // An unnamed column was always ignored before V1.2. A "#" column numbers
  // the rows, and response times and token counts describe a run, not a
  // test case, as in a run's own Export CSV.
  if (!k || k === "#" || /^(latency(_ms)?|tokens_(in|out))$/.test(k))
    return "ignore";
  if (
    /^(expected|correct|gold|ground_?truth|ideal)/.test(k) ||
    /^(answers?|labels?|targets?|truth|reference(_answers?)?)(_?\d+)?$/.test(k)
  )
    return "answer";
  // output, output_v2, chatbot_response, model_answer, predicted_label…
  if (
    /^model_/.test(k) ||
    /(^|_)(outputs?|responses?|predictions?|predicted|completions?|generated|generations?|repl(y|ies)|actual)(_?\d+)?(_|$)/.test(
      k,
    )
  )
    return "output";
  return "input";
}

// The columns a run's Export CSV adds after the dataset's own, which a
// re-uploaded export skips: the old run's grade and request details.
const exportExtras = new Set([
  "result",
  "error",
  "latency_ms",
  "tokens_in",
  "tokens_out",
]);

// Guess every column. A file with more guessed columns than a dataset can
// use keeps the original format: only "input" and "expected" are read,
// exactly as before V1.2. A person can still choose other roles.
export function guessRoles(names: string[]): ColumnRole[] {
  // A run's own export starts with "#" and has a "result" column. In other
  // files, "result" or "error" can be a dataset's own input.
  const exported =
    names[0]?.trim() === "#" && names.some((name) => key(name) === "result");
  const roles = names.map((name) =>
    name.length > MAX_COLUMN_NAME ||
    name.includes("\0") ||
    (exported && exportExtras.has(key(name)))
      ? "ignore"
      : guessRole(name),
  );
  if (roles.filter((role) => role !== "ignore").length <= MAX_COLUMNS)
    return roles;
  return names.map((name) =>
    name === "input" ? "input" : name === "expected" ? "answer" : "ignore",
  );
}

// The column a model run puts in {{input}}: the one named "input", or the
// first input column.
export function primaryInput(names: string[], roles: ColumnRole[]) {
  const inputs = names.flatMap((name, i) => (roles[i] === "input" ? [i] : []));
  return inputs.find((i) => key(names[i]) === "input") ?? inputs[0] ?? -1;
}

// The upload form's early warning. The server checks the same rules.
export function rolesProblem(names: string[], roles: ColumnRole[]) {
  const named = names.filter(Boolean);
  if (new Set(named).size !== named.length)
    return "CSV column names must be unique.";
  const used = names.filter((_, i) => roles[i] !== "ignore");
  if (used.length > MAX_COLUMNS)
    return `Use up to ${MAX_COLUMNS} columns. Set the others to Ignore.`;
  if (used.some((name) => !name))
    return "Name every column you use, or set it to Ignore.";
  if (used.some((name) => name.length > MAX_COLUMN_NAME))
    return `Column names must be valid text up to ${MAX_COLUMN_NAME} characters.`;
  if (primaryInput(names, roles) < 0)
    return "CSV needs an input column. Mark at least one column as Input.";
  return "";
}

type Row = { input: string; expected: string | null; extra?: CaseExtra | null };

// Every input cell of a row, in the dataset's column order.
export function rowInputs(row: Row) {
  return [row.input, ...(row.extra?.inputs ?? [])];
}

// Answer cells aligned with the dataset's answer columns.
export function rowAnswerCells(row: Row, columns: TableColumns) {
  if (columns.answers.length > 1) return row.extra?.answers ?? [];
  return columns.answers.length ? [row.expected] : [];
}

// The accepted answers of a row: every nonempty answer cell.
export function correctAnswers(row: Pick<Row, "expected" | "extra">): string[] {
  const cells = row.extra?.answers;
  if (cells) return cells.filter((a): a is string => !!a);
  return row.expected ? [row.expected] : [];
}

export function rowOutputs(row: Row) {
  return row.extra?.outputs ?? [];
}
