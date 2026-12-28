// Server only. Reads a file someone added to a task: if AI will be able to open
// it, and about how much of it there is to read.
import { isUtf8 } from "node:buffer";
import { constants, inflateSync } from "node:zlib";
import { extension, isPicture, PAGE_TOKENS } from "./files";

export async function readFile(file: File, golden: boolean) {
  const { name } = file;
  const data = Buffer.from(await file.arrayBuffer());
  const tokens = fileTokens(name, data);
  return { name, golden, size: data.length, tokens, data };
}

// How files of these kinds start. The other kinds are plain text. An Office
// file with a password is no longer a ZIP.
const zip = "PK\x03\x04";
const marks: Record<string, string> = {
  pdf: "%PDF-",
  docx: zip,
  xlsx: zip,
  pptx: zip,
  png: "\x89PNG",
  jpg: "\xff\xd8\xff",
  jpeg: "\xff\xd8\xff",
  webp: "RIFF",
};
// Why AI couldn't read the file, or "". An unreadable file would cost AI
// points, and make a task look harder than it is.
export function contentProblem(name: string, data: Buffer) {
  const mark = marks[extension(name)];
  if (!mark)
    return isUtf8(data) && !data.includes(0)
      ? ""
      : `“${name}” can’t be read as text. Save it again as UTF-8, such as Excel’s “CSV UTF-8”.`;
  return data.subarray(0, 1024).includes(mark, 0, "latin1")
    ? ""
    : `“${name}” can’t be opened. It may be damaged or locked with a password.`;
}

// Newer PDFs list their pages in compressed parts. The limits are for a file
// made to keep the server busy.
export function pdfPages(data: Buffer) {
  const text = data.toString("latin1");
  const count = (s: string) =>
    s.match(/\/Type\s*\/Page(?![a-z])/gi)?.length ?? 0;
  let pages = count(text);
  let parts = 0;
  for (const part of text.matchAll(
    /\/Type\s*\/ObjStm[^]{0,300}?stream\r?\n/g,
  )) {
    if (++parts > 200) break;
    try {
      const packed = data.subarray(part.index + part[0].length);
      const unpacked = inflateSync(packed, {
        finishFlush: constants.Z_SYNC_FLUSH,
        maxOutputLength: 1e6,
      });
      pages += count(unpacked.toString("latin1"));
    } catch {
      // Not compressed in the usual way.
    }
  }
  return pages || Math.ceil(data.length / 20_000);
}

// Both companies turn a PDF page into its text and a picture. OpenAI reads
// the first 1,000 rows of a sheet, and only the text of Office files. Those are
// packed: 9 of 10 real ones held less text for their size than this.
export function fileTokens(name: string, data: Buffer) {
  const kind = extension(name);
  const size = data.length;
  if (isPicture(name)) return 5000;
  if (kind === "pdf") return pdfPages(data) * PAGE_TOKENS;
  if (kind === "xlsx") return Math.min(Math.ceil(size * 0.6), 200_000);
  if (kind === "csv") return Math.min(Math.ceil(size / 2), 50_000);
  if (marks[kind]) return Math.min(Math.ceil(size / 4), 100_000);
  return Math.ceil(size / 3);
}
