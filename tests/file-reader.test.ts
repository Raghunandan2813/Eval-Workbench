import { test } from "node:test";
import assert from "node:assert/strict";
import { writeXlsx } from "hucre/xlsx";
import JSZip from "jszip";
import { readContents } from "../src/lib/file-reader";
import { docx, pack, small } from "./retail-pack";

const zip = async (parts: Record<string, string | Buffer>) => {
  const file = new JSZip();
  for (const [name, part] of Object.entries(parts)) file.file(name, part);
  return file.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
};
const book = async (rows: (string | number)[][]) =>
  Buffer.from(await writeXlsx({ sheets: [{ name: "One", rows }] }));

test("every kind of file the checks know opens and says what it is", async () => {
  const about: Record<string, string> = {};
  for (const { name, data } of await pack(small))
    about[name] = (await readContents(name, data)).about;
  assert.deepEqual(about, {
    "opening count.csv": "Table, 15 rows",
    "closing count.xlsx": "Excel workbook, 1 sheet, 15 rows",
    "deliveries.xml": "XML",
    "catalog.json": "JSON",
    "business rules.docx": about["business rules.docx"],
    "comparison.txt": "Table, 15 rows",
    "handoff.xlsx": "Excel workbook, 2 sheets, 21 rows",
  });
  assert.match(about["business rules.docx"], /^Word document, \d+ words$/);
  const note = await readContents("note.md", Buffer.from("two words"));
  assert.deepEqual(note, {
    about: "Text, 2 words",
    text: "two words",
    sheets: [],
  });
});

test("a formula that was filled down is there for each of its cells", async () => {
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B3" si="0">A1*$A$1+A$1+LOG10('Q4 A1'!A1)+T[A1]&amp;"A1"</f><v>2</v></c></row>
<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/><v>3</v></c></row>
<row r="3"><c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/><v>4</v></c></row>
</sheetData></worksheet>`;
  const file = await JSZip.loadAsync(await book([[1, 2]]));
  file.file("xl/worksheets/sheet1.xml", sheet);
  const data = await file.generateAsync({ type: "nodebuffer" });
  const [{ formulas }] = (await readContents("a.xlsx", data)).sheets!;
  assert.deepEqual(
    [...formulas!],
    [
      ["B1", `A1*$A$1+A$1+LOG10('Q4 A1'!A1)+T[A1]&"A1"`],
      ["B2", `A2*$A$1+A$1+LOG10('Q4 A1'!A2)+T[A1]&"A1"`],
      ["B3", `A3*$A$1+A$1+LOG10('Q4 A1'!A3)+T[A1]&"A1"`],
    ],
  );
});

const good = () => book([["Product", "Units"], ...Array(50).fill(["K-1", 12])]);
const damaged = /can’t be opened. It may be damaged/;
const text = (value: string) => async () => Buffer.from(value);
// Each sample is made when its test runs.
const refused: [string, string, () => Promise<Buffer>, RegExp][] = [
  [
    "a workbook that was cut off",
    "a.xlsx",
    async () => (await good()).subarray(0, 900),
    damaged,
  ],
  [
    "a workbook with a damaged part",
    "a.xlsx",
    async () => {
      const data = await good();
      // In the middle of the packed contents of the first part.
      data[80] ^= 0x10;
      return data;
    },
    damaged,
  ],
  ["text that is called a workbook", "a.xlsx", text("a,b"), damaged],
  [
    "a workbook with a password",
    "a.xlsx",
    // Excel packs it into the older format, which starts like this.
    async () =>
      Buffer.concat([
        Buffer.from("d0cf11e0a1b11ae1", "hex"),
        Buffer.alloc(2048),
      ]),
    damaged,
  ],
  [
    "a small file that unpacks to 40 MB",
    "a.xlsx",
    () => zip({ "xl/workbook.xml": Buffer.alloc(40 * 1024 * 1024) }),
    /more than 32 MB once it is unpacked/,
  ],
  [
    "a file of 1,001 parts",
    "a.docx",
    () =>
      zip(
        Object.fromEntries(
          Array.from({ length: 1001 }, (_, i) => ["p" + i, "x"]),
        ),
      ),
    /more than 32 MB/,
  ],
  [
    "a workbook with more cells than fit",
    "a.xlsx",
    () => book(Array(2100).fill(Array(100).fill(1))),
    damaged,
  ],
  ["a Word file without a document", "a.docx", () => zip({ x: "y" }), damaged],
  ["JSON that was cut off", "a.json", text('{"a": [1, 2'), /valid JSON/],
  [
    "XML that was cut off",
    "a.xml",
    text("<a>\n<b>1</b>"),
    /valid XML: see line/,
  ],
  ["XML with crossed tags", "a.xml", text("<a><b></a></b>"), /valid XML/],
  ["XML with two outer elements", "a.xml", text("<a/><b/>"), /valid XML/],
  [
    "XML that defines what it stands for",
    "a.xml",
    text('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/x">]><a>&x;</a>'),
    /DOCTYPE/,
  ],
  [
    "XML that never stops going deeper",
    "a.xml",
    text("<a>".repeat(9000) + "</a>".repeat(9000)),
    damaged,
  ],
  [
    "a table with an open quotation mark",
    "a.csv",
    text('a,b\n"1,2\n3,4'),
    /quotation mark/,
  ],
];
for (const [what, name, data, reason] of refused)
  test("refused with a reason: " + what, async () => {
    const start = Date.now();
    await assert.rejects(readContents(name, await data()), (e: Error) => {
      assert.equal(e.constructor.name, "Unreadable");
      assert.match(e.message, reason);
      return true;
    });
    assert.ok(Date.now() - start < 5000, "it took too long");
  });

test("text that looks like code or HTML stays plain text", async () => {
  const said = "=1+1 & <b>x</b>";
  const { text } = await readContents(
    "a.docx",
    await docx(["=1+1 &amp; &lt;b&gt;x&lt;/b&gt;"]),
  );
  assert.equal(text!.trim(), said);
  const { value } = await readContents(
    "a.xml",
    Buffer.from("<a n='1'><__proto__>x</__proto__></a>"),
  ).catch(() => ({ value: null }));
  assert.equal(({} as { x?: string }).x, undefined);
  assert.ok(value === null || typeof value === "object");
});
