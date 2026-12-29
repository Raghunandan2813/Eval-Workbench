// Made-up files for the rule set "Retail inventory handoff": a small camping
// shop whose result was worked out by hand, and a larger one built by a rule.
// No real shop, person or client task is in here.
import { writeXlsx } from "hucre/xlsx";
import JSZip from "jszip";

type Status = "moved" | "unchanged" | "open";
// Deliveries as "10+14". "?" is one without units. Then the right result, the
// other end of a transfer, and what the comparison list says if it's wrong.
export type Line = [
  product: string,
  location: string,
  opening: number,
  closing: number,
  delivered: string,
  status: Status,
  other?: string,
  list?: Status,
];
export const small: Line[] = [
  ["K-101", "RSV-1", 40, 28, "", "moved", "SH-1"],
  ["K-101", "SH-1", 6, 18, "", "moved", "RSV-1"],
  // 47 − 30 − 24 = −7.
  ["K-102", "RSV-2", 30, 47, "10+14", "moved", "SH-2"],
  ["K-102", "SH-2", 5, 12, "", "moved", "RSV-2"],
  ["K-103", "RSV-1", 15, 15, "", "unchanged"],
  // All it gained was delivered, so nothing moved.
  ["K-103", "SH-3", 4, 9, "5", "unchanged"],
  // Not known, so its shelf has no partner either.
  ["K-104", "RSV-3", 20, 26, "?", "open", "", "unchanged"],
  ["K-104", "SH-1", 8, 14, "", "open"],
  // Two reserves lost 5 and one shelf gained 5: which one was it?
  ["K-105", "RSV-1", 22, 17, "", "open", "", "moved"],
  ["K-105", "RSV-2", 18, 13, "", "open"],
  ["K-105", "SH-2", 3, 8, "", "open", "", "moved"],
  // From the shelf back to the reserve isn't allowed.
  ["K-106", "SH-3", 16, 12, "", "open"],
  ["K-106", "RSV-2", 9, 13, "", "open"],
  ["K-107", "SH-1", 10, 7, "", "open"],
];
export const smallTotals = [14, 2, 12 + 7, 8, 2, 3];
// 20 products at 4 locations. Each has a transfer of p + 1 units and one of
// p + 30. Every fifth has two equal ones, which nobody can tell apart, and
// another fifth has a delivery without units.
export const large: Line[] = Array.from({ length: 20 }, (_, p) => {
  const product = "K-" + (201 + p);
  const kind = p % 5;
  const a = p + 1;
  const b = p === 0 ? 0 : kind === 4 ? a : p + 30;
  const first: Status = kind === 4 ? "open" : "moved";
  const second: Status = p === 0 ? "unchanged" : kind > 2 ? "open" : "moved";
  const got = { 1: "5+7", 3: "?" }[kind] ?? "";
  const [x, y] = [first, second].map((s) => s === "moved");
  return [
    [product, "RSV-1", 100, 100 - a, "", first, x ? "SH-1" : ""],
    [product, "SH-1", 20, 20 + a, "", first, x ? "RSV-1" : ""],
    [
      product,
      "RSV-2",
      90,
      90 - b + (kind === 1 ? 12 : 0),
      got,
      second,
      y ? "SH-2" : "",
    ],
    [
      product,
      "SH-2",
      10,
      10 + b,
      "",
      second,
      y ? "RSV-2" : "",
      p % 2 ? "open" : undefined,
    ],
  ] as Line[];
}).flat();
// 16 first transfers with 160 units and 11 second ones with 102 + 330. The
// list is wrong for the odd products whose fourth record isn't open.
export const largeTotals = [80, 27, 592, 24, 2, 6];

// A row of the golden workbook. `net` is saved as the result of a formula,
// unless `typed` is set.
export type Row = {
  product: string;
  location: string;
  opening: number;
  closing: number;
  received: number | string;
  net: number | string;
  status: string;
  from: string;
  to: string;
  screen: string;
  typed?: boolean;
};
const received = (line: Line) =>
  line[4] === "?"
    ? "unknown"
    : line[4].split("+").reduce((sum, n) => sum + Number(n), 0);
export const goldenRows = (lines: Line[]): Row[] =>
  lines.map((line) => {
    const [product, location, opening, closing, , status, other = "", list] =
      line;
    const got = received(line);
    const net = typeof got === "number" ? closing - opening - got : got;
    const [from, to] = other
      ? Number(net) < 0
        ? [location, other]
        : [other, location]
      : ["", ""];
    const screen = !list || list === status ? "agrees" : "disagrees";
    return {
      product,
      location,
      opening,
      closing,
      received: got,
      net,
      status,
      from,
      to,
      screen,
    };
  });

export type PackFile = { name: string; golden: boolean; data: Buffer };
type Options = {
  // Changes the golden workbook, such as one deliberate mistake.
  change?: (rows: Row[]) => Row[];
  totals?: number[];
  // Whole files to replace, by slot.
  over?: Partial<Record<keyof typeof names, Buffer | string>>;
};
const names = {
  opening: "opening count.csv",
  closing: "closing count.xlsx",
  deliveries: "deliveries.xml",
  catalog: "catalog.json",
  rules: "business rules.docx",
  screen: "comparison.txt",
  golden: "handoff.xlsx",
};
export const roles: Record<string, string> = Object.fromEntries(
  Object.entries(names).map(([slot, name]) => [name, slot]),
);
export const directions: [string, string][] = [["RESERVE", "SHELF"]];

export async function docx(paragraphs: string[]) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const heads = [
  "Product",
  "Location",
  "Opening",
  "Closing",
  "Received",
  "Net",
  "Status",
  "From",
  "To",
  "Screen",
];
async function goldenBook(rows: Row[], totals: number[]) {
  const cells = new Map(
    rows.flatMap((row, i) => {
      const n = i + 2;
      const formula = `IF(E${n}="unknown","unknown",D${n}-C${n}-E${n})`;
      return row.typed
        ? []
        : [
            [
              `${i + 1},5`,
              { value: row.net, formula, formulaResult: row.net },
            ] as const,
          ];
    }),
  );
  const labels = [
    "Records",
    "Moves",
    "Units moved",
    "Open records",
    "Unchanged records",
    "List mistakes",
  ];
  return Buffer.from(
    await writeXlsx({
      sheets: [
        {
          name: "Handoff",
          rows: [
            heads,
            ...rows.map((r) => [
              r.product,
              r.location,
              r.opening,
              r.closing,
              r.received,
              r.net,
              r.status,
              r.from,
              r.to,
              r.screen,
            ]),
          ],
          cells,
        },
        { name: "Totals", rows: labels.map((label, i) => [label, totals[i]]) },
      ],
    }),
  );
}

// All seven files of a pack.
export async function pack(
  lines = small,
  { change = (rows) => rows, totals = smallTotals, over = {} }: Options = {},
): Promise<PackFile[]> {
  const zone = (location: string) =>
    location.startsWith("RSV") ? "reserve" : "shelf";
  const unique = (values: string[]) => [...new Set(values)];
  let delivery = 0;
  const made: Record<keyof typeof names, Buffer | string> = {
    opening:
      "Product,Location,Units\n" +
      lines.map((l) => [l[0], l[1], l[2]].join()).join("\n"),
    closing: Buffer.from(
      await writeXlsx({
        sheets: [
          {
            name: "Count",
            rows: [
              ["Product", "Location", "Units"],
              ...lines.map((l) => [l[0], l[1], l[3]]),
            ],
          },
        ],
      }),
    ),
    deliveries: `<?xml version="1.0" encoding="UTF-8"?>\n<deliveries>\n${lines
      .flatMap((l) =>
        (l[4] ? l[4].split("+") : []).map(
          (n) =>
            `  <delivery id="D-${++delivery}"><product>${l[0]}</product><location>${l[1]}</location>${n === "?" ? "<units/>" : `<units>${n}</units>`}</delivery>`,
        ),
      )
      .join("\n")}\n</deliveries>`,
    catalog: JSON.stringify({
      products: unique(lines.map((l) => l[0])).map((id) => ({
        id,
        name: "Item " + id,
      })),
      locations: unique(lines.map((l) => l[1])).map((id) => ({
        id,
        zone: zone(id),
      })),
    }),
    rules: await docx([
      "Net movement is the closing count minus the opening count minus the units received.",
      "Units only move from the reserve to the shelf. Match two records of one product with the same amount, one lost and one gained, if no other record fits as well.",
      "A delivery without units is unknown. Leave its record open.",
    ]),
    screen:
      "Product | Location | Result\n" +
      lines
        .map((l) => [l[0], l[1], (l[7] ?? l[5]).toUpperCase()].join(" | "))
        .join("\n"),
    golden: await goldenBook(change(goldenRows(lines)), totals),
  };
  return Object.entries({ ...made, ...over }).map(([slot, data]) => ({
    name: names[slot as keyof typeof names],
    golden: slot === "golden",
    data: Buffer.isBuffer(data) ? data : Buffer.from(data!),
  }));
}
