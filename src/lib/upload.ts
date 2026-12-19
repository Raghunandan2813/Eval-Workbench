import Papa from "papaparse";
import { z } from "zod";
import { CASE_RANGE, MAX_CASES } from "./limits";
export function parseUpload(file: string, text: string) {
  let rows: unknown;
  text = text.replace(/^\uFEFF/, "");
  if (!text.trim()) throw Error("Choose a nonempty file.");
  if (/\.csv$/i.test(file)) {
    // Count parsed records, not physical lines. Blank lines and quoted
    // newlines must never hide or truncate the last questions.
    const records: unknown[] = [];
    Papa.parse(text, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (h) => h.trim(),
      step({ data, errors, meta }, parser) {
        if (!meta.fields?.includes("input"))
          throw Error("CSV needs an input column.");
        if (errors.some((e) => e.code !== "UndetectableDelimiter"))
          throw Error("Check the CSV columns and quotes.");
        records.push(data);
        if (records.length > MAX_CASES) parser.abort();
      },
    });
    rows = records;
  } else if (/\.json$/i.test(file)) {
    try {
      rows = JSON.parse(text);
    } catch {
      throw Error("Invalid JSON. Upload an array of cases.");
    }
  } else throw Error("Choose CSV or JSON.");
  if (Array.isArray(rows) && rows.length > MAX_CASES)
    throw Error(`Provide ${CASE_RANGE} cases per dataset. No rows were saved.`);
  const field = z
    .string()
    .max(4000)
    .refine((s) => !s.includes("\0"));
  const parsed = z
    .array(
      z.object({
        input: z.string().trim().min(1).pipe(field),
        expected: z.union([field, z.number(), z.boolean()]).nullish(),
      }),
    )
    .min(1)
    .max(MAX_CASES)
    .safeParse(rows);
  if (!parsed.success)
    throw Error(
      `Provide ${CASE_RANGE} cases with nonempty input text. Fields can contain up to 4,000 characters and no null bytes.`,
    );
  return parsed.data.map((c) => ({
    input: c.input,
    expected: c.expected == null ? null : String(c.expected).trim() || null,
  }));
}
