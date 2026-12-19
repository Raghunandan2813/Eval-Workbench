import Papa from "papaparse";
import { z } from "zod";
export function parseUpload(file: string, text: string) {
  let rows: unknown;
  if (!text.trim()) throw Error("Choose a nonempty file.");
  if (/\.csv$/i.test(file)) {
    const csv = Papa.parse(text, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (h) => h.trim(),
    });
    if (!csv.meta.fields?.includes("input"))
      throw Error("CSV needs an input column.");
    if (csv.errors.some((e) => e.code !== "UndetectableDelimiter"))
      throw Error("Check the CSV columns and quotes.");
    rows = csv.data;
  } else if (/\.json$/i.test(file)) {
    try {
      rows = JSON.parse(text);
    } catch {
      throw Error("Invalid JSON. Upload an array of cases.");
    }
  } else throw Error("Choose CSV or JSON.");
  const parsed = z
    .array(
      z.object({
        input: z.string().trim().min(1).max(4000),
        expected: z
          .union([z.string().max(4000), z.number(), z.boolean()])
          .nullish(),
      }),
    )
    .min(1)
    .max(50)
    .safeParse(rows);
  if (!parsed.success)
    throw Error(
      "Provide 1–50 cases with nonempty input text. Fields can contain up to 4,000 characters.",
    );
  return parsed.data.map((c) => ({
    input: c.input,
    expected: c.expected == null ? null : String(c.expected).trim() || null,
  }));
}
