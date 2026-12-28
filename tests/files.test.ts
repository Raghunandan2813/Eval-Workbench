import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  contentProblem,
  fileTokens,
  pdfPages,
  readFile,
} from "../src/lib/file-contents";
import {
  accepted,
  extension,
  filesProblem,
  fileSize,
  fileType,
  isPicture,
  PAGE_TOKENS,
  type FileInfo,
} from "../src/lib/files";

const info = (name: string, over: Partial<FileInfo> = {}): FileInfo => ({
  name,
  golden: false,
  size: 1000,
  tokens: 300,
  ...over,
});
const many = (n: number, over: Partial<FileInfo> = {}) =>
  Array.from({ length: n }, (_, i) => info(i + ".csv", over));

test("a task takes the files AI can read, up to 20 and 4 MiB", () => {
  for (const name of [
    "orders.xlsx",
    "ORDERS.XLSX",
    "2026.12 lease (final), v2.pdf",
    "Übersicht – März.docx",
    "photo.jpeg",
    "o'brien.md",
  ])
    assert.equal(filesProblem([info(name)]), "", name);
  assert.equal(filesProblem([]), "");
  assert.equal(filesProblem(many(20)), "");
  const mb = 1024 * 1024;
  assert.equal(filesProblem(many(4, { size: mb })), "");
  const twice = [info("a.csv"), info("a.csv", { golden: true })];
  for (const [files, problem] of [
    [[info("all.zip")], /^“all.zip” can’t be used.*Unpack a ZIP first/],
    [[info("old.xls")], /can’t be used/],
    [[info("Makefile")], /can’t be used/],
    [[info("a.constructor")], /can’t be used/],
    [[info(".pdf", { size: 0 })], /is empty/],
    [[info("a/b.csv")], /^Rename “a\/b.csv”/],
    [[info("</task_files>.csv")], /^Rename/],
    [[info("a\nb.csv")], /^Rename/],
    [[info("x".repeat(120) + ".csv")], /^Rename/],
    [twice, /^Two files are called “a.csv”/],
    [many(21), /up to 20 files/],
    [many(5, { size: mb }), /up to 4 MiB together/],
    [many(9, { tokens: 30_000 }), /too long for AI/],
  ] as const)
    assert.match(filesProblem([...files]), problem);
  assert.equal(filesProblem(many(8, { tokens: 33_000 })), "");
  // The file dialog offers the same kinds.
  for (const kind of accepted.split(","))
    assert.equal(filesProblem([info("a" + kind)]), "", kind);
  assert.equal(extension("a.b.PDF"), "pdf");
  assert.equal(isPicture("a.png"), true);
  assert.equal(isPicture("a.pdf"), false);
  assert.equal(fileType("a.csv"), "text/csv");
  assert.equal(fileSize(1), "1 KB");
  assert.equal(fileSize(1.5 * mb), "1.5 MB");
});

const zip = Buffer.from("PK\x03\x04 and so on");
const pdf = (body: string | Buffer) =>
  Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(body)]);

test("a file AI couldn't open is refused, not held against the AI", () => {
  const good: [string, string | Buffer][] = [
    ["a.pdf", pdf("")],
    ["a.pdf", Buffer.concat([Buffer.alloc(200, " "), pdf("")])],
    ["a.xlsx", zip],
    ["a.docx", zip],
    ["a.png", Buffer.from("\x89PNG\r\n", "latin1")],
    ["a.jpg", Buffer.from("\xff\xd8\xff\xe0", "latin1")],
    ["a.csv", "ä,€\n1,2"],
    ["a.csv", "\ufeffname\n"],
  ];
  for (const [name, data] of good)
    assert.equal(contentProblem(name, Buffer.from(data)), "", name);
  // Excel puts a workbook with a password into another kind of file.
  const locked = Buffer.from("\xd0\xcf\x11\xe0\xa1\xb1", "latin1");
  for (const [name, data, problem] of [
    ["a.xlsx", locked, /damaged or locked with a password/],
    ["a.pdf", zip, /can’t be opened/],
    ["a.png", "text", /can’t be opened/],
    ["a.csv", Buffer.from("ä,1", "latin1"), /as text.*CSV UTF-8/],
    ["a.csv", Buffer.from("a,1", "utf16le"), /as text/],
    ["a.txt", zip.subarray(0, 0).toString() + "a\0b", /as text/],
  ] as const)
    assert.match(contentProblem(name, Buffer.from(data)), problem, name);
});

test("a PDF costs by its pages, also when their list is compressed", () => {
  const page = "<< /Type /Page /Parent 1 0 R >>\n";
  const tree = "<< /Type /Pages /Count 3 >>\n<</Type/PageLabel>>\n";
  assert.equal(pdfPages(pdf(tree + page.repeat(3))), 3);
  assert.equal(pdfPages(pdf("<</Type/Page/Parent 1 0 R>>")), 1);
  const packed = (inside: string, end = "\r\n") =>
    Buffer.concat([
      Buffer.from(
        `<< /Type /ObjStm /N 9 /Filter /FlateDecode >>\nstream${end}`,
      ),
      deflateSync(inside),
      Buffer.from("\nendstream\n"),
    ]);
  const two = Buffer.concat([
    packed(tree + page.repeat(4)),
    packed(page, "\n"),
  ]);
  assert.equal(pdfPages(pdf(two)), 5);
  assert.equal(fileTokens("a.pdf", pdf(two)), 5 * PAGE_TOKENS);
  // Nothing to count: a guess by size, never 0.
  assert.equal(pdfPages(pdf("x".repeat(50_000))), 3);
  assert.equal(pdfPages(pdf("/Type /ObjStm stream\nnot packed")), 1);
});

test("a file made to keep the server busy is read in a moment", () => {
  const start = Date.now();
  const bomb = deflateSync(Buffer.alloc(200e6, " "));
  const part = "/Type /ObjStm stream\n";
  assert.equal(pdfPages(pdf(Buffer.concat([Buffer.from(part), bomb]))), 10);
  for (const text of [
    "/Type /ObjStm ",
    part,
    "/Type ",
    "/Type" + " ".repeat(99),
  ])
    assert.ok(pdfPages(pdf(text.repeat(4e6 / text.length))) > 0);
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
});

test("reading a file keeps its bytes, and guesses rather too many tokens", async () => {
  const text = "name,total\n" + "Müller,1\n".repeat(100);
  const made = await readFile(new File([text], "a.csv"), true);
  assert.deepEqual([made.name, made.golden], ["a.csv", true]);
  assert.equal(made.data.toString(), text);
  assert.equal(made.size, Buffer.byteLength(text));
  assert.equal(made.tokens, Math.ceil(made.size / 2));
  const size = (n: number) => Buffer.alloc(n, "a");
  assert.equal(fileTokens("a.csv", size(4e6)), 50_000, "its first rows");
  assert.equal(fileTokens("a.xlsx", size(20_000)), 12_000);
  assert.equal(fileTokens("a.xlsx", size(4e6)), 200_000);
  assert.equal(fileTokens("a.docx", size(20_000)), 5000);
  assert.equal(fileTokens("a.txt", size(3000)), 1000);
  assert.equal(fileTokens("a.webp", size(3000)), 5000);
});
