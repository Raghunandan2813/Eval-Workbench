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
    let width = 0,
      input = -1,
      expected = -1;
    // Parse the header as a row. Papa's automatic header handling silently
    // renames duplicates and emits a warning before we can reject them.
    Papa.parse<string[]>(text, {
      skipEmptyLines: "greedy",
      step({ data, errors }, parser) {
        if (errors.some((e) => e.code !== "UndetectableDelimiter"))
          throw Error("Check the CSV columns and quotes.");
        if (!width) {
          const fields = data.map((name) => name.trim());
          const named = fields.filter(Boolean);
          if (new Set(named).size !== named.length)
            throw Error("CSV column names must be unique.");
          width = fields.length;
          input = fields.indexOf("input");
          expected = fields.indexOf("expected");
          if (input < 0) throw Error("CSV needs an input column.");
          return;
        }
        if (data.length !== width)
          throw Error("Check the CSV columns and quotes.");
        records.push({ input: data[input], expected: data[expected] });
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
    .refine((s) => !s.includes("\0") && s.isWellFormed());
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
      `Provide ${CASE_RANGE} cases with nonempty input text. Use valid Unicode, up to 4,000 characters per field and no null bytes.`,
    );
  return parsed.data.map((c) => ({
    input: c.input,
    expected: c.expected == null ? null : String(c.expected).trim() || null,
  }));
}
