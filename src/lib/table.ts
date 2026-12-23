import Papa from "papaparse";
import { z } from "zod";
import { CASE_RANGE, MAX_CASES } from "./limits";
import { parseUpload } from "./upload";
import {
  columnRoles,
  guessRoles,
  primaryInput,
  MAX_COLUMNS,
  MAX_FILE_COLUMNS,
  MAX_COLUMN_NAME,
  type ColumnRole,
} from "./columns";
import type { CaseExtra, TableColumns } from "./db/schema";

export type TableRow = {
  input: string;
  expected: string | null;
  extra?: CaseExtra;
};
// columns is null when the file fits the input/expected format. Those
// uploads keep the original storage path.
export type Table = { columns: TableColumns | null; rows: TableRow[] };

const MAX_FIELD = 4000;
const validText = (s: string) =>
  s.length <= MAX_FIELD && !s.includes("\0") && s.isWellFormed();

// The header as Papa reads it, with the same delimiter detection as the
// full parse. Null when the first row itself is malformed.
export function csvHeader(text: string): string[] | null {
  const { data, errors } = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), {
    preview: 1,
    skipEmptyLines: "greedy",
  });
  if (errors.some((e) => e.code !== "UndetectableDelimiter")) return null;
  return Array.isArray(data[0]) ? data[0].map((name) => name.trim()) : null;
}

// How many records a CSV has, header included, counting no further than
// `max`. The same parser settings as an upload, so a quoted cell with line
// breaks is one record. Checks a row limit before the full parse.
export function csvRecords(text: string, max: number) {
  return Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), {
    preview: max,
    skipEmptyLines: "greedy",
  }).data.length;
}

// Roles chosen in the upload form. They must describe this exact header.
const roleList = z.array(z.enum(columnRoles)).max(MAX_FILE_COLUMNS);
function chosenRoles(value: unknown, width: number): ColumnRole[] | null {
  if (value == null || value === "") return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(String(value));
  } catch {}
  const roles = roleList.safeParse(parsed);
  if (!roles.success || roles.data.length !== width)
    throw Error(
      "The column settings don't match this file. Choose the file again.",
    );
  return roles.data;
}

// A file that uses exactly its "input" column and, if present, its
// "expected" column as the answer goes through the original parser, so
// its result is unchanged. Any other choice, such as ignoring "expected",
// needs the column parser.
function originalFormat(names: string[], roles: ColumnRole[]) {
  let inputs = 0;
  for (let i = 0; i < names.length; i++) {
    if (names[i] === "input") {
      if (roles[i] !== "input") return false;
      inputs++;
    } else if (names[i] === "expected") {
      if (roles[i] !== "answer") return false;
    } else if (roles[i] !== "ignore") return false;
  }
  return inputs === 1;
}

export function parseTable(file: string, text: string, roles?: unknown): Table {
  // JSON keeps the input and expected format.
  if (!/\.csv$/i.test(file))
    return { columns: null, rows: parseUpload(file, text) };
  const header = csvHeader(text);
  // An unreadable header gets the original parser's error message.
  if (!header) return { columns: null, rows: parseUpload(file, text) };
  const use = chosenRoles(roles, header.length) ?? guessRoles(header);
  if (originalFormat(header, use))
    return { columns: null, rows: parseUpload(file, text) };
  return parseColumns(text.replace(/^\uFEFF/, ""), use);
}

function parseColumns(text: string, use: ColumnRole[]): Table {
  let names: string[] = [];
  let inputs: number[] = [],
    answers: number[] = [],
    outputs: number[] = [];
  let width = 0,
    overflow = false;
  const rows: TableRow[] = [];
  // Parse the header as a row. Papa's automatic header handling silently
  // renames duplicates and emits a warning before we can reject them.
  // Count parsed records, not physical lines, as the original parser does.
  Papa.parse<string[]>(text, {
    skipEmptyLines: "greedy",
    step({ data, errors }, parser) {
      if (errors.some((e) => e.code !== "UndetectableDelimiter"))
        throw Error("Check the CSV columns and quotes.");
      if (!width) {
        names = data.map((name) => name.trim());
        width = names.length;
        const named = names.filter(Boolean);
        if (new Set(named).size !== named.length)
          throw Error("CSV column names must be unique.");
        if (use.length !== width)
          throw Error("Check the CSV columns and quotes.");
        const used = names.flatMap((_, i) => (use[i] === "ignore" ? [] : [i]));
        if (used.length > MAX_COLUMNS)
          throw Error(
            `Use up to ${MAX_COLUMNS} columns. Set the others to Ignore.`,
          );
        for (const i of used) {
          if (!names[i])
            throw Error("Name every column you use, or set it to Ignore.");
          if (names[i].length > MAX_COLUMN_NAME || !validText(names[i]))
            throw Error(
              `Column names must be valid text up to ${MAX_COLUMN_NAME} characters.`,
            );
        }
        const primary = primaryInput(names, use);
        if (primary < 0)
          throw Error(
            "CSV needs an input column. Mark at least one column as Input.",
          );
        inputs = [
          primary,
          ...used.filter((i) => use[i] === "input" && i !== primary),
        ];
        answers = used.filter((i) => use[i] === "answer");
        outputs = used.filter((i) => use[i] === "output");
        return;
      }
      if (data.length !== width)
        throw Error("Check the CSV columns and quotes.");
      if (rows.length === MAX_CASES) {
        overflow = true;
        parser.abort();
        return;
      }
      const n = rows.length + 1;
      const cell = (i: number) => {
        const value = data[i].trim();
        if (!validText(value))
          throw Error(
            `Row ${n}, column "${names[i]}": use valid Unicode, up to 4,000 characters and no null bytes.`,
          );
        return value;
      };
      const input = cell(inputs[0]);
      if (!input)
        throw Error(`Row ${n} needs text in the "${names[inputs[0]]}" column.`);
      const answerCells = answers.map((i) => cell(i) || null);
      const row: TableRow = {
        input,
        expected: answerCells.find((a) => a !== null) ?? null,
      };
      const extra: CaseExtra = {};
      if (inputs.length > 1) extra.inputs = inputs.slice(1).map(cell);
      if (answers.length > 1) extra.answers = answerCells;
      if (outputs.length) extra.outputs = outputs.map(cell);
      if (extra.inputs || extra.answers || extra.outputs) row.extra = extra;
      rows.push(row);
    },
  });
  if (overflow)
    throw Error(`Provide ${CASE_RANGE} cases per dataset. No rows were saved.`);
  if (!rows.length)
    throw Error(
      `Provide ${CASE_RANGE} cases. Add at least one row below the header.`,
    );
  // One input, at most one answer and no outputs fit the original format.
  const simple = inputs.length === 1 && answers.length <= 1 && !outputs.length;
  return {
    columns: simple
      ? null
      : {
          inputs: inputs.map((i) => names[i]),
          answers: answers.map((i) => names[i]),
          outputs: outputs.map((i) => names[i]),
        },
    rows,
  };
}
