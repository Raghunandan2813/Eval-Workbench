// The files of a task: input files go with the task, and golden files belong to
// the expert's own answer. No Node imports, so the form, the server and the
// worker share these rules.
import { FILE_LIMIT, MAX_UPLOAD_BYTES } from "./limits";

export type FileInfo = {
  name: string;
  golden: boolean;
  size: number;
  // About how many AI reads it as, rather too many than too few.
  tokens: number;
};
export const MAX_FILES = 20;
// What AI reads in one go. Above 272,000 tokens OpenAI doubles its price.
export const PAGE_TOKENS = 3300;
export const MAX_PAGES = 80;
// Of one account, in the database it shares with all others.
export const MAX_STORED_MB = 20;

const office = "application/vnd.openxmlformats-officedocument.";
const types = new Map([
  ["pdf", "application/pdf"],
  ["docx", office + "wordprocessingml.document"],
  ["xlsx", office + "spreadsheetml.sheet"],
  ["pptx", office + "presentationml.presentation"],
  ["csv", "text/csv"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["json", "application/json"],
  ["html", "text/html"],
  ["xml", "text/plain"],
  ["js", "text/plain"],
  ["py", "text/plain"],
  ["sql", "text/plain"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
]);
export const FILE_KINDS =
  "PDF, Word, Excel, PowerPoint, CSV, text, code and pictures";
export const FILE_TYPES = [...types.keys()];
export const extension = (name: string) =>
  /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? "";
export const fileType = (name: string) => types.get(extension(name));
export const isPicture = (name: string) =>
  !!fileType(name)?.startsWith("image/");
// For the browser's own file dialog.
export const accepted = FILE_TYPES.map((kind) => "." + kind).join();
export const fileSize = (bytes: number) =>
  bytes < 1024 * 1024
    ? Math.ceil(bytes / 1024) + " KB"
    : (bytes / 1024 / 1024).toFixed(1) + " MB";
export const tokensOf = (files: FileInfo[]) =>
  files.reduce((sum, f) => sum + f.tokens, 0);

// Why a task can't have these files, or "".
export function filesProblem(files: FileInfo[]) {
  const names = files.map((f) => f.name);
  for (const { name, size } of files) {
    if (!fileType(name))
      return `“${name}” can’t be used. Choose ${FILE_KINDS}. Unpack a ZIP first.`;
    // Anthropic takes no names with these characters.
    if (name.length > 120 || /[<>:"|?*\\/\0-\x1f]/.test(name))
      return `Rename “${name}”: up to 120 characters, without < > : " | ? * \\ /`;
    if (!size) return `“${name}” is empty.`;
  }
  // AI knows a file by its name.
  const twice = names.find((name, i) => names.indexOf(name) < i);
  if (twice) return `Two files are called “${twice}”. Rename one of them.`;
  if (files.length > MAX_FILES)
    return `A task can have up to ${MAX_FILES} files.`;
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_UPLOAD_BYTES)
    return `The files of a task can have up to ${FILE_LIMIT} together.`;
  if (tokensOf(files) > MAX_PAGES * PAGE_TOKENS)
    return `These files are too long for AI to read in one go. Keep them to about ${MAX_PAGES} PDF pages, or 800 KB of text, together.`;
  return "";
}
