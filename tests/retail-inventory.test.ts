import { test } from "node:test";
import assert from "node:assert/strict";
import { readContents } from "../src/lib/file-reader";
import {
  check,
  derive,
  readInputs,
  totals,
  type Slots,
} from "../src/lib/retail-inventory";
import {
  directions,
  goldenRows,
  large,
  largeTotals,
  pack,
  roles,
  small,
  smallTotals,
  type Line,
  type PackFile,
  type Row,
} from "./retail-pack";

async function slots(files: PackFile[]) {
  const read = await Promise.all(
    files.map(async ({ name, data }) => {
      const file = { name, read: await readContents(name, data) };
      return [roles[name], file] as const;
    }),
  );
  return Object.fromEntries(read) as Slots;
}
const run = async (files: PackFile[], repair = false) => {
  const found = check(await slots(files), { directions, repair });
  const of = (conclusion: string) =>
    found
      .filter((f) => f.conclusion === conclusion)
      .map((f) => f.rule)
      .sort();
  return {
    found,
    fail: of("fail"),
    review: of("review"),
    untested: of("untested"),
    rule: (id: string) => found.find((f) => f.rule === id)!,
  };
};
const packs = [
  ["small", small, smallTotals],
  ["80 records", large, largeTotals],
] as const;

// Every control, and the rules that have to fail for it. Written down before
// the first run.
const first = (rows: Row[], has: (r: Row) => boolean) => rows.findIndex(has);
const at = (rows: Row[], i: number, over: Partial<Row>) =>
  rows.map((r, n) => (n === i ? { ...r, ...over } : r));
const moved = (r: Row) => r.status === "moved";
const controls: [string, (rows: Row[]) => Row[], string[]][] = [
  ["the original", (rows) => rows, []],
  ["reordered rows", (rows) => rows.toReversed(), []],
  [
    "signs that were typed",
    (rows) =>
      rows.map((r) => ({
        ...r,
        net: (Number(r.net) > 0 ? "+" : "") + String(r.net).replace("-", "−"),
      })),
    [],
  ],
  ["a missing row", (rows) => rows.toSpliced(first(rows, moved), 1), ["RI-02"]],
  ["a duplicate row", (rows) => [...rows, rows[first(rows, moved)]], ["RI-02"]],
  [
    "a changed quantity",
    (rows) => {
      const i = first(rows, moved);
      return at(rows, i, { net: Number(rows[i].net) + 1 });
    },
    ["RI-03"],
  ],
  [
    "an unknown receipt treated as zero",
    (rows) => {
      const i = first(rows, (r) => r.received === "unknown");
      const net = rows[i].closing - rows[i].opening;
      return at(rows, i, { received: 0, net });
    },
    ["RI-04"],
  ],
  [
    "an unknown receipt treated as one and a half",
    (rows) => {
      const i = first(rows, (r) => r.received === "unknown");
      return at(rows, i, { net: "+1.5 units" });
    },
    ["RI-04"],
  ],
  [
    "an ambiguous pair chosen",
    (rows) => {
      // The first product with three or more open records of the same size.
      const open = (r: Row) =>
        rows.filter(
          (o) =>
            o.status === "open" &&
            o.product === r.product &&
            Math.abs(Number(o.net)) === Math.abs(Number(r.net)),
        );
      const { product } = rows.find((r) => open(r).length > 2)!;
      const [from, to] = [
        "RSV-1",
        rows.some((r) => r.product === product && r.location === "SH-1")
          ? "SH-1"
          : "SH-2",
      ];
      return rows.map((r) =>
        r.product === product && [from, to].includes(r.location)
          ? { ...r, status: "moved", from, to }
          : r,
      );
    },
    ["RI-06"],
  ],
  [
    "a reversed movement",
    (rows) => {
      const { product, from, to } = rows.find(moved)!;
      return rows.map((r) =>
        r.product === product && r.from === from && r.to === to
          ? { ...r, from: to, to: from }
          : r,
      );
    },
    ["RI-07"],
  ],
  [
    "a wrong flag for the comparison list",
    (rows) => at(rows, 0, { screen: "disagrees" }),
    ["RI-08"],
  ],
];
for (const [size, lines, sums] of packs)
  test(`${size}: valid variants pass, and each single mistake fails its own rule`, async () => {
    for (const [name, change, fails] of controls) {
      const { fail, review, untested, found } = await run(
        await pack([...lines], { change, totals: [...sums] }),
      );
      assert.deepEqual(fail, fails, name);
      assert.deepEqual(review, ["RI-12"], name);
      assert.deepEqual(untested, ["RI-11"], name);
      assert.equal(found.length, 12, name);
      for (const f of found.filter((f) => f.conclusion === "fail")) {
        assert.ok(f.count! >= 1 && f.examples!.length === f.count, name);
        for (const e of f.examples!) assert.ok(e.every(Boolean), name);
        assert.ok(f.reason && f.suggestion, name);
      }
    }
  });

test("the result comes from the inputs alone, and matches the count by hand", async () => {
  for (const [, lines, sums] of packs) {
    const files = await slots(await pack([...lines]));
    const all = derive(readInputs(files), directions);
    assert.deepEqual(Object.values(totals(all)), sums.slice(0, 5));
    for (const row of goldenRows([...lines])) {
      const e = all.get(row.product + "\n" + row.location)!;
      assert.deepEqual(
        [e.net ?? "unknown", e.status, e.from, e.to],
        [row.net, row.status, row.from, row.to],
      );
    }
    // Neither the golden workbook nor the list can change it.
    const { golden: _, screen: __, ...inputs } = files;
    assert.deepEqual(derive(readInputs(inputs), directions), all);
  }
});

// A separate, simple count: every pair of records of one product.
function countAgain(lines: Line[]) {
  const all = lines.map(([product, location, opening, closing, got]) => ({
    ...{ product, location, own: 0 },
    net: got.includes("?")
      ? NaN
      : closing - opening - got.split("+").reduce((n, x) => n + Number(x), 0),
  }));
  const fits = all.flatMap((a) =>
    all
      .filter(
        (b) =>
          a.product === b.product &&
          a.net < 0 &&
          b.net === -a.net &&
          a.location.startsWith("RSV") &&
          b.location.startsWith("SH"),
      )
      .map((b) => [a, b]),
  );
  for (const r of fits.flat()) r.own++;
  const moves = fits.filter(([a, b]) => a.own === 1 && b.own === 1);
  const unchanged = all.filter((r) => r.net === 0).length;
  const open = all.length - 2 * moves.length - unchanged;
  const units = moves.reduce((sum, [, b]) => sum + b.net, 0);
  return [all.length, moves.length, units, open, unchanged];
}

test("a changed receipt changes the result, as a separate count says", async () => {
  const sums = async (lines: Line[]) =>
    Object.values(
      totals(derive(readInputs(await slots(await pack(lines))), directions)),
    );
  assert.deepEqual(await sums(small), countAgain(small));
  // One unit more for K-102 at RSV-2: −8 no longer fits the +7 of its shelf.
  const more = small.with(2, ["K-102", "RSV-2", 30, 47, "10+15", "open"]);
  assert.deepEqual(await sums(more), [14, 1, 12, 10, 2]);
  assert.deepEqual(await sums(more), countAgain(more));
  for (let i = 0; i < large.length; i += 9) {
    const [product, location, opening, closing, got, ...rest] = large[i];
    const next = large.with(i, [
      product,
      location,
      opening,
      closing,
      got ? got + "+3" : "2",
      ...rest,
    ] as Line);
    assert.deepEqual(await sums(next), countAgain(next), product);
  }
});

test("no net movement is unchanged: no transfer and no open record", async () => {
  for (const status of ["open", "moved", "unchanged"]) {
    const { fail, rule } = await run(
      await pack(small, {
        change: (rows) => at(rows, 4, { status }),
      }),
    );
    assert.deepEqual(fail, status === "unchanged" ? [] : ["RI-06"], status);
    if (fail.length)
      assert.match(rule("RI-06").examples![0][1], /K-103 at RSV-1: unchanged$/);
  }
});

const deliveries = (xml: string) => ({ over: { deliveries: xml } });
test("units that a delivery doesn't state are unknown, however they are left out", async () => {
  const known = `<delivery><product>K-102</product><location>RSV-2</location><units>24</units></delivery>
    <delivery><product>K-103</product><location>SH-3</location><units>5</units></delivery>`;
  for (const units of [
    "<units/>",
    "",
    "<units> </units>",
    "<units>7</units></delivery><delivery><product>K-104</product><location>RSV-3</location>",
  ]) {
    const line = `<delivery><product>K-104</product><location>RSV-3</location>${units}</delivery>`;
    const { fail, review } = await run(
      await pack(small, deliveries(`<all>${known}${line}</all>`)),
    );
    assert.deepEqual([fail, review], [[], ["RI-12"]], units);
  }
  // Something that isn't a number is unknown too, and worth a look.
  for (const units of ["n/a", "6.5", "1,25", "about 6", "-3", "−3"]) {
    const line = `<delivery id="D-9"><product>k-104 </product><location>rsv-3</location><units>${units}</units></delivery>`;
    const { fail, rule } = await run(
      await pack(small, deliveries(`<all>${known}${line}</all>`)),
    );
    assert.deepEqual(fail, [], units);
    assert.equal(rule("RI-01").conclusion, "review", units);
    assert.match(rule("RI-01").examples![0].join(), /D-9.*K-104 at RSV-3/);
    assert.equal(rule("RI-04").conclusion, "pass", units);
  }
  // Lines inside a delivery, with attributes and a thousands sign.
  const nested = `<d><delivery id="1"><line sku="K-102" bin="RSV-2" qty="24"/><line sku="K-103" bin="SH-3" qty="5"/></delivery><delivery id="2"><line sku="K-104" bin="RSV-3"/></delivery></d>`;
  assert.deepEqual((await run(await pack(small, deliveries(nested)))).fail, []);
  // Two products in one element: nobody can tell which units belong to which.
  const mixed = nested.replace('sku="K-102"', 'sku="K-102" product="K-103"');
  const { untested, found } = await run(await pack(small, deliveries(mixed)));
  assert.equal(untested.length, 12);
  assert.match(found[1].reason, /delivery 1 has more than one product/);
  // A day without deliveries is no unknown layout. A text could be one.
  const quiet: Line[] = [
    ["K-1", "RSV-1", 9, 4, "", "moved", "SH-1"],
    ["K-1", "SH-1", 0, 5, "", "moved", "RSV-1"],
  ];
  for (const [xml, open] of [
    ['<d day="1"/>', ["RI-11"]],
    ["<d><delivery/></d>", ["RI-11"]],
    ["<d>none today</d>", Array(12).fill(0)],
  ] as const) {
    const totals = [2, 1, 5, 0, 0, 0];
    const now = await run(await pack(quiet, { totals, ...deliveries(xml) }));
    assert.deepEqual([now.fail, now.untested.length], [[], open.length], xml);
  }
});

test("a route needs one clear partner at both ends, in an allowed direction", () => {
  const status = (
    nets: [string, number][],
    ways: [string, string][] = directions,
  ) => {
    const count = (units: (net: number) => number) =>
      nets.map(([location, net]) => ({
        ...{ product: "K", location, units: units(net) },
        ...{ said: "", where: "" },
      }));
    const zones = new Map(
      nets.map(([l]) => [
        l,
        l.startsWith("R") ? "RESERVE" : l.startsWith("S") ? "SHELF" : "SHOP",
      ]),
    );
    const inputs = {
      opening: count(() => 50),
      closing: count((net) => 50 + net),
      ...{ receipts: [], products: new Set(["K"]), zones },
    };
    return [...derive(inputs, ways).values()]
      .map((e) => (e.status === "moved" ? e.from + ">" + e.to : e.status))
      .join(" ");
  };
  assert.equal(
    status([
      ["R1", -5],
      ["S1", 5],
    ]),
    "R1>S1 R1>S1",
  );
  assert.equal(
    status([
      ["S1", -5],
      ["R1", 5],
    ]),
    "open open",
  );
  assert.equal(
    status([
      ["R1", -5],
      ["R2", 5],
    ]),
    "open open",
  );
  assert.equal(
    status([
      ["R1", -5],
      ["S1", 4],
    ]),
    "open open",
  );
  assert.equal(
    status([
      ["R1", -5],
      ["S1", 5],
      ["S2", 5],
    ]),
    "open open open",
  );
  assert.equal(
    status([
      ["R1", -5],
      ["R2", -5],
      ["S1", 5],
    ]),
    "open open open",
  );
  assert.equal(
    status([
      ["R1", -5],
      ["R2", -5],
      ["S1", 5],
      ["S2", 5],
    ]),
    "open open open open",
  );
  // A second one that isn't allowed doesn't make the first unclear.
  assert.equal(
    status([
      ["R1", -5],
      ["S1", 5],
      ["X1", 5],
    ]),
    "R1>S1 R1>S1 open",
  );
  assert.equal(
    status(
      [
        ["R1", -5],
        ["S1", 5],
        ["X1", 5],
      ],
      [...directions, ["RESERVE", "SHOP"]],
    ),
    "open open open",
  );
  // R1 could only be S1's. But S1 could be R2's too, through its other zone.
  assert.equal(
    status(
      [
        ["R1", -5],
        ["S1", 5],
        ["X2", -5],
      ],
      [...directions, ["SHOP", "SHELF"]],
    ),
    "open open open",
  );
  assert.equal(
    status([
      ["R1", 0],
      ["S1", 0],
    ]),
    "unchanged unchanged",
  );
});

test("formulas are read, never calculated", async () => {
  const typed = await run(
    await pack(small, { change: (rows) => at(rows, 0, { typed: true }) }),
  );
  assert.deepEqual(typed.fail, ["RI-10"]);
  assert.match(
    typed.rule("RI-10").examples![0].join(),
    /F2.*E2.*typed value -12/,
  );
  // Another sheet, a cell in between, a range and a formula that forgets the
  // units received.
  const files = await slots(await pack());
  const sheet = files.golden.read.sheets![0];
  const says = (formulas: Record<string, string>) => {
    for (const [cell, formula] of Object.entries(formulas))
      sheet.formulas!.set(cell, formula);
    return check(files, { directions, repair: false }).find(
      (f) => f.rule === "RI-10",
    )!.conclusion;
  };
  assert.equal(says({ F2: "D2-C2-K2", K2: "$E$2*1" }), "pass");
  assert.equal(says({ F2: "SUM(D2,-C2)-SUM(E2:E2)" }), "pass");
  assert.equal(says({ F2: "D2-C2-SUM(Deliveries!E2:E9)" }), "review");
  assert.equal(says({ F2: "Handoff[[#This Row],[Closing]]" }), "review");
  assert.equal(says({ F2: 'D2-C2&"E2"' }), "fail");
  assert.equal(says({ F2: "D2-C2", K2: "K2" }), "fail");
  assert.equal(says({ F2: "K2", K2: "F2" }), "fail");
  // The end of a range on another sheet is no cell of this one.
  assert.equal(says({ F2: "D2-C2-SUM(Deliveries!A1:E2)" }), "review");
  assert.equal(says({ F2: "D2-C2-SUM('In E2'!$A$1:$E$2)" }), "review");
  // Through any cell of a range, but not through all of a long one.
  assert.equal(says({ F2: "SUM(K2:L2)", K2: "D2", L2: "-C2-E2" }), "pass");
  assert.equal(says({ F2: "SUM(K2:L2)", L2: "-C2" }), "fail");
  assert.equal(says({ F2: "D2-C2-SUM(A3:A9999)" }), "review");
  assert.equal(says({ F2: "SUM(A3:A9999)+D2-C2-E2" }), "pass");
  // A range can be written backwards.
  assert.equal(says({ F2: "SUM(L2:K2)", K2: "D2", L2: "-C2-E2" }), "pass");
  // Names, whole rows and columns, and cells worked out by a formula could be
  // anything.
  for (const last of ['INDIRECT("E2")', "OFFSET(C2,0,2)", "SUM(3:3)"])
    assert.equal(says({ F2: "D2-C2-" + last }), "review", last);
  assert.equal(says({ F2: "Closed-Opened" }), "review");
  assert.equal(says({ F2: "D2-C2-SUMIF(A:A,A2,E:E)" }), "review");
  assert.equal(says({ F2: "IF(TRUE,ROUND(D2-C2,0))" }), "fail");
});

test("a total is only right when its number can be read", async () => {
  for (const [moves, fails, open] of [
    [2, [], []],
    ["2 moves", [], []],
    [1.5, ["RI-09"], []],
    ["wrong", [], ["RI-09"]],
    ["see below", [], ["RI-09"]],
  ] as const) {
    const files = await slots(await pack());
    const { rows } = files.golden.read.sheets![1];
    rows[1][1] = moves;
    const now = () => {
      const found = check(files, { directions, repair: false });
      const of = (conclusion: string) =>
        found.filter((f) => f.conclusion === conclusion).map((f) => f.rule);
      return [of("fail"), of("untested").filter((id) => id !== "RI-11")];
    };
    assert.deepEqual(now(), [fails, open], String(moves));
    // A glossary and a row of titles are fine, if the number is somewhere.
    rows.push(["Open records", "for a person"], ["Records", "Moves", "Units"]);
    assert.deepEqual(now(), [fails, open], String(moves));
    // Another total that is wrong counts more than one nobody can read.
    rows[0][1] = 15;
    assert.deepEqual(now(), [["RI-09"], []], String(moves));
    // The numbers below their titles aren't read, and it says so.
    rows.splice(0, 9, ["Records", "Moves"], [14, 2], ["Open records", 8]);
    assert.deepEqual(now(), [[], ["RI-09"]], String(moves));
  }
});

test("all rules look at the same golden table, the fullest one", async () => {
  const [heads, ...rows] = (await slots(await pack())).golden.read.sheets![0]
    .rows;
  const open = rows.filter((r) => r[6] === "open");
  const places = rows.map((r) => r.slice(0, 2));
  for (const [name, sheet, change, fails] of [
    ["only the open records", [heads, ...open], (r: Row[]) => r, []],
    ["a list of all places", [heads.slice(0, 2), ...places], (r) => r, []],
    [
      "that list beside a repeated row",
      [heads.slice(0, 2), ...places],
      (r) => [...r, r[0]],
      ["RI-02"],
    ],
  ] as [string, typeof rows, (r: Row[]) => Row[], string[]][]) {
    const files = await slots(await pack(small, { change }));
    files.golden.read.sheets!.unshift({ name, rows: sheet });
    const found = check(files, { directions, repair: false });
    assert.deepEqual(
      found.filter((f) => f.conclusion === "fail").map((f) => f.rule),
      fails,
      name,
    );
    const [{ reason, examples }] = found.filter((f) => f.rule === "RI-02");
    assert.match(reason + examples, /sheet “?Handoff/);
  }
});

test("pairing again is a question, and a mistake only if the task asks for it", async () => {
  const asks = await run(await pack(), true);
  assert.deepEqual([asks.fail, asks.review], [["RI-12"], []]);
  const files = await slots(await pack());
  files.golden.read.sheets![0].formulas!.set(
    "G2",
    'IF(F2=0,"unchanged","moved")',
  );
  for (const repair of [true, false]) {
    const found = check(files, { directions, repair });
    const again = found.find((f) => f.rule === "RI-12")!;
    assert.deepEqual(
      [again.execution, again.conclusion],
      ["unsupported", "untested"],
    );
  }
  // The effect it shows is the one of the separate count.
  const { rule } = await run(await pack());
  const [[where, then, now]] = rule("RI-12").examples!;
  assert.match(where, /one more unit received for K-102 at RSV-2/);
  assert.equal(then, "1 transfer with 12 units, 10 open records");
  assert.match(now, /^2 transfers with 19 units, 8 open records/);
});

test("a flawed input is a question for the author, and a flawed list isn't one of the inputs", async () => {
  const opening = (await pack())[0].data.toString();
  for (const [change, says] of [
    [opening + "\nK-101,RSV-1,41", /row 16.*one count for each record.*41/],
    [opening + "\nK-999,RSV-1,3", /row 16.*of the catalog.*K-999/],
    [opening.replace("K-107,SH-1,10", "K-107,SH-1,ten"), /whole number.*ten/],
    [opening.replace("K-107,SH-1,10", "K-107,SH-1,"), /whole number.*nothing/],
    [opening.replace("K-107,SH-1,10", "K-107,SH-1,-9"), /0 or more.*-9/],
    [opening.replace("\nK-107,SH-1,10", ""), /a count for K-107 at SH-1,none/],
  ] as const) {
    const { rule } = await run(
      await pack(small, { over: { opening: change } }),
    );
    assert.equal(rule("RI-01").conclusion, "review");
    assert.match(rule("RI-01").examples![0].join(), says);
  }
  // A count below 0 is no count, so nothing is paired with it.
  const below = await pack([
    ["K-1", "RSV-1", 0, -5, "", "open"],
    ["K-1", "SH-1", 0, 5, "", "open"],
    ["K-2", "SH-1", 0, 1, "1", "unchanged"],
  ]);
  const { open, moves } = totals(
    derive(readInputs(await slots(below)), directions),
  );
  assert.deepEqual([open, moves], [2, 0]);
  // A location in two zones has none, whatever comes first in the file.
  const { products, locations } = JSON.parse(
    (await pack()).find((f) => f.name === "catalog.json")!.data.toString(),
  );
  const again = { id: "SH-1", zone: "reserve" };
  const both = [
    [again, ...locations],
    [...locations, again],
  ].map(async (all) => {
    const catalog = JSON.stringify({ products, locations: all });
    const { fail, rule } = await run(await pack(small, { over: { catalog } }));
    assert.equal(rule("RI-01").conclusion, "review");
    assert.match(
      rule("RI-01").examples![0].join(),
      /one zone for SH-1,(RESERVE or SHELF|SHELF or RESERVE)$/,
    );
    return fail;
  });
  // K-101 can't have moved to SH-1 now, and the golden workbook says so.
  assert.deepEqual(await both[0], ["RI-06", "RI-07", "RI-08", "RI-09"]);
  assert.deepEqual(await both[1], await both[0]);
  // The list is wrong everywhere, and the golden workbook says so.
  const screen =
    "Product;Location;Result\n" +
    small
      .map((l) => `${l[0]};${l[1]};${l[5] === "open" ? "moved" : "open"}`)
      .join("\n");
  const flawed = await run(
    await pack(small, {
      change: (rows) => rows.map((r) => ({ ...r, screen: "disagrees" })),
      totals: smallTotals.with(5, 14),
      over: { screen },
    }),
  );
  assert.deepEqual([flawed.fail, flawed.review], [[], ["RI-12"]]);
  assert.match(flawed.rule("RI-08").reason, /wrong for 14 of 14 records/);
  // A list nobody can read leaves only its own checks untested.
  for (const text of ["nothing to see", screen.replace(/;open/g, ";maybe")]) {
    const { fail, untested, rule } = await run(
      await pack(small, { over: { screen: text } }),
    );
    assert.deepEqual([fail, untested], [[], ["RI-08", "RI-11"]]);
    assert.doesNotMatch(rule("RI-09").reason, /mistakes of the list/);
  }
});

test("a layout it doesn't know is untested, never wrong", async () => {
  const files = await slots(await pack());
  const golden = files.golden.read.sheets!;
  const now = () => {
    const found = check(files, { directions, repair: false });
    return Object.groupBy(found, (f) => f.conclusion);
  };
  const ids = (list?: { rule: string }[]) =>
    (list ?? []).map((f) => f.rule).sort();
  // Other headings, another order and lines above the table are fine.
  const [heads, ...rows] = golden[0].rows;
  golden[0].rows = [
    ["Handoff of the spring count"],
    [],
    heads.with(0, "SKU").with(5, "Net movement"),
    ...rows,
  ];
  golden[0].formulas = new Map(
    [...golden[0].formulas!].map(([cell, f]) => {
      const next = (text: string) =>
        text.replace(/([A-Z])(\d+)/g, (_, c, r) => c + (Number(r) + 2));
      return [next(cell), next(f)];
    }),
  );
  assert.deepEqual([ids(now().fail), ids(now().untested)], [[], ["RI-11"]]);
  golden.pop();
  assert.deepEqual(ids(now().untested), ["RI-09", "RI-11"]);
  golden[0].rows[2] = golden[0].rows[2].with(6, "Note");
  assert.deepEqual(ids(now().untested), [
    "RI-05",
    "RI-06",
    "RI-07",
    "RI-09",
    "RI-11",
    "RI-12",
  ]);
  golden[0].rows[2] = golden[0].rows[2].with(6, "Closing");
  assert.match(
    now().untested![1].reason,
    /one column each for product, location, opening, closing/,
  );
  assert.equal(now().fail, undefined);
  golden[0].rows = [["Moves", 2]];
  assert.equal(ids(now().untested).length, 11);
  assert.deepEqual(ids(now().pass), ["RI-01"]);
  // A wrong direction would make every record wrong.
  for (const ways of [[["RESRVE", "SHELF"]], []] as [string, string][][]) {
    const found = check(files, { directions: ways, repair: false });
    assert.ok(
      found.length === 12 && found.every((f) => f.conclusion === "untested"),
    );
    assert.match(found[1].reason, /has the zones RESERVE, SHELF/);
  }
});
