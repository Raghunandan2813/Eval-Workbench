// What Review task reads out of a file. file-reader.ts fills it in on the
// worker, and the rule sets work with it.
type Cell = string | number | boolean | Date | null;
export type Sheet = {
  name: string;
  rows: Cell[][];
  // Of an Excel sheet, by address, such as D14.
  formulas?: Map<string, string>;
};
// A kind of file only has some of these.
export type Read = {
  about: string;
  sheets?: Sheet[];
  text?: string;
  value?: unknown;
};
// The heading of an Excel column: A for 0, AB for 27. And back.
export const columnName = (n: number): string =>
  (n > 25 ? columnName(Math.floor(n / 26) - 1) : "") +
  String.fromCharCode(65 + (n % 26));
export const columnNumber = (name: string) =>
  [...name].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
