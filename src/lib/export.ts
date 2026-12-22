// CSV export of one run: every input, the correct answers, the output and
// its grade, in dataset order.
import type { CaseExtra, TableColumns } from "./db/schema";
import { rowAnswerCells, rowInputs } from "./columns";
import { isUploaded, uploadedPrefix } from "./eval";

export const EXPORT_PAGE = 1000;

export type ExportInfo = {
  id: string;
  model: string;
  status: string;
  datasetId: string;
  columns: TableColumns | null;
};
export type ExportRow = {
  position: number;
  input: string;
  expected: string | null;
  extra: CaseExtra | null;
  output: string | null;
  passed: boolean | null;
  error: string | null;
  latency: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
};

const plainNumber = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
// Spreadsheet apps run a cell that starts with = + - @ (or a tab or
// carriage return) as a formula. Prefix such text with an apostrophe,
// except plain numbers such as -5.
export function csvCell(value: string | number | null | undefined) {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !plainNumber.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
export const csvLine = (cells: (string | number | null | undefined)[]) =>
  cells.map(csvCell).join(",") + "\r\n";

export function exportHeader(run: ExportInfo) {
  const c = run.columns;
  const instant = isUploaded(run.model);
  return [
    "#",
    ...(c ? c.inputs : ["input"]),
    ...(c ? c.answers : ["expected"]),
    // A graded upload names the column it graded.
    instant ? run.model.slice(uploadedPrefix.length) : "output",
    "result",
    ...(instant ? [] : ["error", "latency_ms", "tokens_in", "tokens_out"]),
  ];
}

// The whole file, read page by page, so a 10,000-row run never sits in
// memory as one string. Nothing more is read after a download is cancelled.
export function exportStream(
  run: ExportInfo,
  page: (from: number) => Promise<ExportRow[]>,
) {
  const encoder = new TextEncoder();
  let from = -1;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (from < 0) {
          // A byte order mark lets spreadsheet apps detect UTF-8.
          controller.enqueue(
            encoder.encode("\uFEFF" + csvLine(exportHeader(run))),
          );
          from = 0;
          return;
        }
        const rows = await page(from);
        if (rows.length)
          controller.enqueue(
            encoder.encode(
              rows.map((row) => csvLine(exportCells(row, run))).join(""),
            ),
          );
        if (rows.length < EXPORT_PAGE) controller.close();
        else from = rows[rows.length - 1].position + 1;
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

export function exportCells(row: ExportRow, run: ExportInfo) {
  const c = run.columns;
  const instant = isUploaded(run.model);
  const answered = row.passed !== null;
  const result = row.error
    ? "Error"
    : row.passed
      ? "Passed"
      : answered
        ? "Failed"
        : run.status === "failed"
          ? "Skipped"
          : "Pending";
  const inputs = rowInputs(row),
    answers = c ? rowAnswerCells(row, c) : [row.expected];
  return [
    row.position + 1,
    ...(c ? c.inputs.map((_, k) => inputs[k]) : [row.input]),
    ...(c ? c.answers.map((_, k) => answers[k]) : answers),
    row.output,
    result,
    ...(instant ? [] : [row.error, row.latency, row.tokensIn, row.tokensOut]),
  ];
}
