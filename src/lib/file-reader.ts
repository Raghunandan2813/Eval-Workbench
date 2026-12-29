// Worker only. Opens a task's files for Review task, inside review-thread.ts.
// A file can be anything, so the limits here hold before a reader sees it.
// Formulas and macros never run, and links are never followed.
import { crc32 } from "node:zlib";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { readXlsx } from "hucre/xlsx";
import JSZip from "jszip";
import mammoth from "mammoth";
import Papa from "papaparse";
import yauzl from "yauzl";
import { columnName, columnNumber, type Read, type Sheet } from "./cells";
import { extension } from "./files";

const MAX_PARTS = 1000;
const MAX_UNPACKED_MB = 32;
const MAX_CELLS = 200_000;
const DAMAGED =
  "It can’t be opened. It may be damaged, locked with a password or too large.";
// What the report says about a file that can't be used.
export class Unreadable extends Error {}

// Unpacks an Office file within the limits, compares the checksum of every
// part, and packs it again. The readers only get this copy, so they can't find
// more in a file than was counted here.
async function unpack(data: Buffer) {
  const clean = new JSZip();
  let parts = 0;
  let bytes = 0;
  const zip = await yauzl.fromBufferPromise(data);
  for await (const entry of zip.eachEntry()) {
    parts++;
    bytes += entry.uncompressedSize;
    if (parts > MAX_PARTS || bytes > MAX_UNPACKED_MB * 1024 * 1024)
      throw new Unreadable(
        `It holds more than ${MAX_UNPACKED_MB} MB once it is unpacked. WorkBench doesn’t open such files.`,
      );
    if (entry.fileName.endsWith("/")) continue;
    // Stops a part that is larger than it says.
    const stream = await zip.openReadStreamPromise(entry);
    const part = Buffer.concat(await Array.fromAsync(stream));
    if (crc32(part) !== entry.crc32) throw new Unreadable(DAMAGED);
    clean.file(entry.fileName, part);
  }
  return clean.generateAsync({ type: "nodebuffer", compression: "STORE" });
}

async function workbook(data: Buffer): Promise<Read> {
  const { sheets } = await readXlsx(await unpack(data), {
    maxTotalCells: MAX_CELLS,
  });
  const all = sheets.map(({ name, rows, cells }): Sheet => {
    const formulas = new Map<string, string>();
    const first = new Map<number, { formula: string; at: number[] }>();
    for (const [key, cell] of cells ?? []) {
      if (cell.type !== "formula") continue;
      const at = key.split(",").map(Number);
      const index = cell.formulaSharedIndex ?? -1;
      // A formula that was filled down is saved once, with its first cell.
      if (cell.formula && index >= 0)
        first.set(index, { formula: cell.formula, at });
      const from = first.get(index);
      formulas.set(
        columnName(at[1]) + (at[0] + 1),
        cell.formula ||
          (from
            ? moved(from.formula, at[0] - from.at[0], at[1] - from.at[1])
            : ""),
      );
    }
    return { name, rows, formulas };
  });
  const rows = all.reduce((sum, s) => sum + s.rows.length, 0);
  return {
    about: `Excel workbook, ${many(all.length, "sheet")}, ${many(rows, "row")}`,
    sheets: all,
  };
}
// Only cells move. Texts, names of sheets and columns, and LOG10() stay.
const moved = (formula: string, rows: number, columns: number) =>
  formula.replace(
    /"[^"]*"|'[^']*'|\[[^\]]*\]|(\$?)\b([A-Z]{1,3})(\$?)(\d+)\b(?!\()/g,
    (same, fixColumn, column, fixRow, row) =>
      column
        ? (fixColumn
            ? "$" + column
            : columnName(columnNumber(column) + columns)) +
          (fixRow ? "$" + row : Number(row) + rows)
        : same,
  );

// A text file as a table, if it is one: with commas, semicolons, tabs, bars or
// at least two spaces between its columns.
function tableOf(text: string): Sheet[] {
  if (!/[,;\t|]/.test(text)) text = text.replace(/[^\S\n]{2,}/g, "\t");
  const { data, errors } = Papa.parse<string[]>(text);
  return errors.some((e) => e.code !== "UndetectableDelimiter") || !data.length
    ? []
    : [{ name: "", rows: data }];
}

const many = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
const words = (text: string) => many(text.match(/\S+/g)?.length ?? 0, "word");

export async function readContents(name: string, data: Buffer): Promise<Read> {
  const kind = extension(name);
  try {
    if (kind === "xlsx") return await workbook(data);
    if (kind === "docx") {
      const { value } = await mammoth.extractRawText({
        buffer: await unpack(data),
      });
      return { about: `Word document, ${words(value)}`, text: value };
    }
    const text = data.toString("utf8").replace(/^\uFEFF/, "");
    if (kind === "json")
      return { about: "JSON", value: parsed(() => JSON.parse(text)) };
    if (kind === "xml") return { about: "XML", value: xml(text) };
    const sheets = kind === "csv" || kind === "txt" ? tableOf(text) : [];
    if (kind === "csv" && !sheets.length)
      throw new Unreadable(
        "Its rows can’t be told apart. Look for a quotation mark that is never closed.",
      );
    return {
      about: sheets.length
        ? `Table, ${many(sheets[0].rows.length, "row")}`
        : `Text, ${words(text)}`,
      ...{ text, sheets },
    };
  } catch (e) {
    throw e instanceof Unreadable ? e : new Unreadable(DAMAGED);
  }
}
const parsed = (read: () => unknown) => {
  try {
    return read();
  } catch {
    throw new Unreadable("It isn’t valid JSON.");
  }
};

// The parser alone would accept a file that was cut off, so the validator goes
// first. A file with its own definitions could make the reader fetch others.
function xml(text: string) {
  const valid = XMLValidator.validate(text);
  if (valid !== true)
    throw new Unreadable(
      `It isn’t valid XML: see line ${valid.err.line}, column ${valid.err.col}.`,
    );
  if (/<!DOCTYPE/i.test(text))
    throw new Unreadable(
      "It defines its own XML entities (DOCTYPE). WorkBench doesn’t open such files.",
    );
  const value = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@",
    parseTagValue: false,
    parseAttributeValue: false,
    maxNestedTags: 50,
  }).parse(text);
  const roots = Object.keys(value).filter((key) => !key.startsWith("?"));
  if (roots.length !== 1 || Array.isArray(value[roots[0]]))
    throw new Unreadable("It isn’t valid XML: it needs one outer element.");
  return value[roots[0]];
}
