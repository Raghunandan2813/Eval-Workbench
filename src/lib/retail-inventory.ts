// The rule set "Retail inventory handoff". It works the answer out again from
// the input files alone, and only then compares the golden workbook with it.
// It runs when the author chooses it for a task, never because of its sector.
// No reader or database imports, so pages can load it.
import { columnName, columnNumber, type Read, type Sheet } from "./cells";
import type { Example, Found, Rule, Spec } from "./review";

type Status = "moved" | "unchanged" | "open";
// Null is "not known", which is never 0.
type Units = number | null;
type Place = { product: string; location: string };
// One count or one delivery line. `said` is what the file has for its units.
type Count = Place & { units: Units; said: string; where: string };
type Inputs = {
  opening: Count[];
  closing: Count[];
  receipts: Count[];
  products: Set<string>;
  // The zone of each location. One that is in two has "BAY or SHELF", which no
  // direction allows.
  zones: Map<string, string>;
};
type Entry = Place & {
  opening: Units;
  closing: Units;
  received: Units;
  net: Units;
  status: Status;
  // The route of a supported transfer, or why the record stays open.
  from: string;
  to: string;
  why: string;
};
const keyOf = (r: Place) => r.product + "\n" + r.location;
const nameOf = (r: Place) => `${r.product} at ${r.location}`;

// The rules of the task, on the inputs alone. The golden and the comparison
// file never get here, so they can't change the result.
export function derive(inputs: Inputs, directions: Spec["directions"]) {
  const all = new Map<string, Entry>();
  const entry = ({ product, location }: Place) => {
    const key = keyOf({ product, location });
    if (!all.has(key)) {
      const counts = { opening: null, closing: null, received: 0, net: null };
      const route = { status: "open" as Status, from: "", to: "", why: "" };
      all.set(key, { product, location, ...counts, ...route });
    }
    return all.get(key)!;
  };
  for (const side of ["opening", "closing"] as const) {
    const seen = new Set<string>();
    for (const c of inputs[side]) {
      // Counted twice: nobody can say which count is right.
      entry(c)[side] = seen.has(keyOf(c)) ? null : c.units;
      seen.add(keyOf(c));
    }
  }
  for (const c of inputs.receipts) {
    const e = entry(c);
    const known = e.received !== null && c.units !== null;
    e.received = known ? e.received! + c.units! : null;
  }
  const amounts = new Map<string, Entry[]>();
  for (const e of all.values()) {
    if (e.opening === null || e.closing === null || e.received === null)
      continue;
    e.net = e.closing - e.opening - e.received;
    const key = e.product + "\n" + e.net;
    amounts.set(key, amounts.get(key) ?? []);
    amounts.get(key)!.push(e);
  }
  const zone = (e: Entry) => inputs.zones.get(e.location);
  const may = (from: Entry, to: Entry) =>
    directions.some(([a, b]) => a === zone(from) && b === zone(to));
  // The records that could be the other end of a transfer.
  const others = (e: Entry) =>
    (amounts.get(e.product + "\n" + -e.net!) ?? []).filter((o) =>
      e.net! < 0 ? may(e, o) : may(o, e),
    );
  for (const e of all.values()) {
    if (e.received === null) e.why = "the units received aren’t known";
    else if (e.net === null) e.why = "one of its counts isn’t known";
    else if (e.net === 0) e.status = "unchanged";
    else {
      const [other, ...more] = others(e);
      if (!other)
        e.why = "no record has the opposite amount in an allowed direction";
      else if (more.length || others(other).length > 1)
        e.why = "more than one record could be its other end";
      else {
        const ends = [e.location, other.location];
        [e.from, e.to] = e.net < 0 ? ends : ends.reverse();
        e.status = "moved";
      }
    }
  }
  return all;
}
export function totals(entries: Map<string, Entry>) {
  const all = [...entries.values()];
  const of = (status: Status) => all.filter((e) => e.status === status);
  // Each transfer has two ends and counts once.
  const gained = of("moved").filter((e) => e.net! > 0);
  return {
    records: all.length,
    moves: gained.length,
    units: gained.reduce((sum, e) => sum + e.net!, 0),
    open: of("open").length,
    unchanged: of("unchanged").length,
  };
}

// A layout WorkBench doesn't know. What depends on it stays untested, because
// that isn't a mistake of the author.
class Unclear extends Error {}
type File = { name: string; read: Read };
export type Slots = { [slot: string]: File };
const MAX_RECORDS = 5000;

const num = (n: number) => n.toLocaleString("en-US");
const many = (n: number, one: string) =>
  `${num(n)} ${one}${n === 1 ? "" : "s"}`;
const text = (value: unknown) => String(value ?? "").trim();
const id = (value: unknown) => text(value).toUpperCase();
const plain = (value: unknown) =>
  text(value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
// "1,250", "+29" and "−29" are whole numbers. "1,25", "12.5" and "?" aren't.
function units(value: unknown): Units {
  const said = text(value).replace(/^[−–]/, "-");
  if (!/^[+-]?(\d+|\d{1,3}(,\d{3})+)$/.test(said)) return null;
  const n = Number(said.replaceAll(",", ""));
  return Number.isSafeInteger(n) ? n : null;
}
// A count or a delivery can't be less than 0. Only a net movement can.
const stock = (said: string) => (/^[-−–]/.test(said) ? null : units(said));
// The number at the start of a cell, as in "1.5" or "+19 units". "" for
// "unknown" or "? (5 ordered)".
const amount = (said: string) =>
  /^[~≈(]*([-−–+]?\d([\d.,]*\d)?)/.exec(said)?.[1] ?? "";

// Compared without case, spaces and signs.
const COUNTED = ["units", "quantity", "qty", "count"];
const headings = {
  product: ["product", "productid", "productcode", "sku", "item", "itemid"],
  location: ["location", "locationid", "locationcode", "bin"],
  opening: ["opening", "openingunits", "openingcount"],
  closing: ["closing", "closingunits", "closingcount"],
  received: ["received", "unitsreceived", "receipts", "recordedreceipts"],
  net: ["net", "netmovement", "netunits", "netchange"],
  status: ["status", "result", "outcome"],
  from: ["from", "fromlocation"],
  to: ["to", "tolocation"],
  screen: ["screen", "screencheck", "comparison"],
};
type Field = keyof typeof headings;
type Columns = { [K in Field]: number };
const statuses = {
  moved: ["moved", "move", "transfer", "transferred", "settled"],
  unchanged: ["unchanged", "nochange", "same", "ok"],
  open: ["open", "unresolved", "check", "review"],
};
// If the golden workbook says that the comparison list is right.
const verdicts = {
  agrees: ["agrees", "agree", "yes", "match", "right"],
  disagrees: ["disagrees", "disagree", "no", "mismatch", "wrong"],
};
const wordFor = <T extends string>(words: { [K in T]: string[] }, v: unknown) =>
  (Object.keys(words) as T[]).find((word) => words[word].includes(plain(v)));

type Row = Place & {
  where: string;
  row: number;
  value: (field: Field) => unknown;
  // "D14", for people and in formulas.
  address: (field: Field) => string;
};
const lacks = (file: File, fields: Field[]) =>
  new Unclear(
    `“${file.name}” needs a table with one column each for ${["product", "location", ...fields].join(", ")}.`,
  );
// The first table with a product, a location and these columns, on any sheet.
// Without a list of columns it's the fullest one: with the most columns that
// are known here, and then with the most rows.
function table(file: File, fields?: Field[], counted?: Field) {
  const sheets = file.read.sheets ?? [];
  const needed: Field[] = ["product", "location", ...(fields ?? [])];
  const found: { sheet: Sheet; head: number; at: Columns }[] = [];
  for (const sheet of sheets)
    for (const [head, cells] of sheet.rows.slice(0, 20).entries()) {
      const titles = cells.map(plain);
      const at = {} as Columns;
      for (const field of Object.keys(headings) as Field[]) {
        const names = headings[field].concat(field === counted ? COUNTED : []);
        const own = titles.map((t) => names.includes(t));
        // Two columns with the same meaning are as unclear as none.
        if (own.filter(Boolean).length === 1) at[field] = own.indexOf(true);
      }
      if (needed.every((field) => field in at)) found.push({ sheet, head, at });
    }
  if (!found.length) throw lacks(file, fields ?? []);
  const size = (at: Columns) => Object.keys(at).length;
  if (!fields)
    found.sort(
      (a, b) =>
        size(b.at) - size(a.at) || b.sheet.rows.length - a.sheet.rows.length,
    );
  const [{ sheet, head, at }] = found;
  const on = file.name + (sheets.length > 1 ? `, sheet ${sheet.name}` : "");
  const rows = sheet.rows.flatMap((cells, row): Row[] => {
    const value = (field: Field) => cells[at[field]];
    const [product, location] = [id(value("product")), id(value("location"))];
    if (row <= head || !(product || location)) return [];
    const address = (field: Field) => columnName(at[field]) + (row + 1);
    const where = `${on}, row ${row + 1}`;
    return [{ product, location, where, row, value, address }];
  });
  if (rows.length > MAX_RECORDS)
    throw new Unclear(
      `“${file.name}” has more than ${num(MAX_RECORDS)} rows. WorkBench can’t compare that many yet.`,
    );
  return { sheet, rows, has: (field: Field) => field in at };
}
function statusOf(row: Row) {
  const said = row.value("status");
  const status = wordFor(statuses, said);
  if (status) return status;
  throw new Unclear(
    `${row.where}: WorkBench knows moved, unchanged and open, not “${text(said)}”.`,
  );
}

// A file without any deliveries, at most with attributes around the gap.
const empty = (node: unknown): boolean =>
  !node ||
  (typeof node === "object" &&
    Object.entries(node).every(([k, v]) => k.startsWith("@") || empty(v)));
// Every element of the deliveries file that names a product and a location is
// one delivery line, whatever is around it.
function deliveries(file: File) {
  const lines: Count[] = [];
  const walk = (node: unknown, delivery: string) => {
    if (!node || typeof node !== "object") return;
    const all = Object.entries(node);
    const own = (names: string[]) =>
      all.filter(([k]) => names.includes(plain(k))).map(([, v]) => v);
    const [number] = Array.isArray(node) ? [] : own(["id", "number"]);
    if (number) delivery = `delivery ${number}`;
    const fields = [
      own(headings.product),
      own(headings.location),
      own([...COUNTED, ...headings.received]),
    ];
    if (!fields[0].length || !fields[1].length)
      return all.forEach(([, v]) => walk(v, delivery));
    const where = `${file.name}, ${delivery || "line " + (lines.length + 1)}`;
    if (fields.some((f) => f.length > 1 || typeof f[0] === "object"))
      throw new Unclear(
        `${where} has more than one product, location or number of units. Give each its own element.`,
      );
    const [product, location, said] = fields.map(([value]) => text(value));
    lines.push({
      product: id(product),
      location: id(location),
      units: stock(said),
      said,
      where,
    });
  };
  walk(file.read.value, "");
  if (lines.length || empty(file.read.value)) return lines;
  throw new Unclear(
    `“${file.name}” needs an element with a product, a location and units for each delivery line.`,
  );
}
function catalog(file: File, what: "product" | "location") {
  const lists = Object.entries(Object(file.read.value)).filter(
    ([k, v]) => plain(k).startsWith(what) && Array.isArray(v),
  );
  if (lists.length !== 1)
    throw new Unclear(
      `“${file.name}” needs one list called ${what}s. Each entry has an id${what === "location" ? " and a zone" : ""}.`,
    );
  return (lists[0][1] as unknown[]).map((entry): [string, string] => {
    const all = Object.entries(Object(entry));
    const own = (names: string[]) =>
      id(all.find(([k]) => names.includes(plain(k)))?.[1]);
    return [own(["id", "code", what, what + "id"]), own(["zone", "area"])];
  });
}
export function readInputs(files: Slots): Inputs {
  const counts = (slot: "opening" | "closing") =>
    table(files[slot], [slot], slot).rows.map((row) => {
      const said = text(row.value(slot));
      return { ...row, units: stock(said), said };
    });
  const zones = new Map<string, string>();
  for (const [location, zone] of catalog(files.catalog, "location")) {
    const all = new Set([...(zones.get(location)?.split(" or ") ?? []), zone]);
    zones.set(location, [...all].filter(Boolean).join(" or "));
  }
  return {
    opening: counts("opening"),
    closing: counts("closing"),
    receipts: deliveries(files.deliveries),
    products: new Set(catalog(files.catalog, "product").map(([own]) => own)),
    zones,
  };
}

// Each rule: its title, its weight, what a failure means, and what to do then.
const texts: { [id: string]: [string, Rule["severity"], string, string] } = {
  "RI-01": [
    "The input files fit together",
    "major",
    "The input files contradict each other or leave something open. Such a record stays open.",
    "Correct the input file. If it is part of the task, accept it and say so.",
  ],
  "RI-02": [
    "Every record has one row",
    "critical",
    "The golden workbook doesn’t have exactly one row for each record of the input files.",
    "Add the missing rows, and delete repeated or invented ones.",
  ],
  "RI-03": [
    "Counts, receipts and net movement are right",
    "critical",
    "Some numbers differ from what the input files give.",
    "Correct these cells, or the input file if its number is wrong.",
  ],
  "RI-04": [
    "A missing receipt stays unknown",
    "critical",
    "A receipt without units was treated as a number.",
    "Write “unknown” for the units received and the net movement, and keep the record open.",
  ],
  "RI-05": [
    "Every supported transfer is there",
    "critical",
    "A supported transfer is missing or has another partner.",
    "Mark both ends as moved, with the same From and To.",
  ],
  "RI-06": [
    "Other records are open or unchanged, without a route",
    "critical",
    "A record is closed or has a route that the input files don’t support.",
    "Leave a record open when its receipt is missing or its other end isn’t clear. Without a net movement it is unchanged.",
  ],
  "RI-07": [
    "Every route goes in an allowed direction",
    "critical",
    "A route goes the wrong way.",
    "Turn it around: units leave the location with the negative net movement.",
  ],
  "RI-08": [
    "Mistakes of the comparison list are marked",
    "major",
    "The golden workbook is wrong about where the comparison list is right.",
    "Compare the status of these records with the list again.",
  ],
  "RI-09": [
    "The totals are right",
    "major",
    "Some totals differ.",
    "Correct these totals. Each transfer has two ends and counts once.",
  ],
  "RI-10": [
    "Quantities use the units received",
    "major",
    "With a changed receipt, these quantities would stay as they are.",
    "Let the net movement be a formula: closing − opening − received.",
  ],
  "RI-11": ["The workbook recalculates", "major", "", ""],
  "RI-12": [
    "Pairs after a changed receipt",
    "minor",
    "The task asks the workbook to pair records again by itself, but statuses and routes are typed.",
    "Let formulas work out the status and the route.",
  ],
};
// Pairing again is more than most tasks ask for. RI-11 asks for the evidence
// when formulas do it.
const rules = Object.entries(texts).map(
  ([id, [title, severity]]): Rule => ({
    ...{ id, title, severity, part: "answer", required: id !== "RI-12" },
  }),
);

export function check(
  files: Slots,
  { directions, repair }: Pick<Spec, "directions" | "repair">,
): Found[] {
  const found: Found[] = [];
  const wrong: { [rule: string]: Example[] } = {};
  const miss = (rule: string, ...example: Example) =>
    (wrong[rule] ??= []).push(example);
  // One rule is done. With `ask`, what was missed is no mistake, but a question
  // for the author.
  const end = (rule: string, good: string, ask?: Partial<Found>) => {
    const [, , reason, suggestion] = texts[rule];
    const examples = wrong[rule];
    const conclusion = !examples ? "pass" : ask ? "review" : "fail";
    found.push(
      examples
        ? {
            ...{ rule, conclusion, reason, suggestion, examples, ...ask },
            count: examples.length,
          }
        : { rule, conclusion, reason: good },
    );
  };
  // Runs rules that need the same thing. If it isn't there, those that have no
  // result yet say why and stay untested.
  const group = (ids: string[], run: () => void) => {
    try {
      run();
    } catch (e) {
      if (!(e instanceof Unclear)) throw e;
      const reason = e.message;
      const none = {
        execution: "unsupported",
        conclusion: "untested",
      } as const;
      for (const rule of ids)
        if (!found.some((f) => f.rule === rule))
          found.push({ rule, ...none, reason });
    }
  };
  group(["RI-11"], () => {
    throw new Unclear(
      "WorkBench has no calculation engine, so nothing was recalculated. Change a receipt in Excel and look at the result yourself.",
    );
  });
  group(Object.keys(texts), () => {
    const inputs = readInputs(files);
    const { opening, closing, receipts, products, zones } = inputs;
    // The directions were typed by hand. With a wrong one, nothing fits.
    const locations = catalog(files.catalog, "location");
    const known = [...new Set(locations.map(([, zone]) => zone))];
    const typo = directions.flat().find((zone) => !known.includes(zone));
    if (typo || !directions.length)
      throw new Unclear(
        `“${files.catalog.name}” has the zones ${known.join(", ")}${typo ? `, but not ${typo}` : ""}. Correct the allowed directions, then review the task again.`,
      );
    const entries = derive(inputs, directions);

    // Keys, joins and units of the input files.
    for (const zone of new Set(directions.flat()))
      if (!plain(files.rules.read.text).includes(plain(zone))) {
        const expected = `the zone ${zone} of an allowed direction`;
        miss("RI-01", files.rules.name, expected, "no such word");
      }
    for (const [location, zone] of zones)
      if (!zone || zone.includes(" or "))
        miss(
          "RI-01",
          files.catalog.name,
          "one zone for " + location,
          zone || "none",
        );
    for (const list of [opening, closing, receipts]) {
      const seen = new Set<string>();
      const counted = list !== receipts;
      for (const c of list) {
        const expected =
          !products.has(c.product) || !zones.has(c.location)
            ? "a product and a location of the catalog"
            : counted && seen.has(keyOf(c))
              ? "one count for each record"
              : c.units === null &&
                (counted || c.said) &&
                "a whole number of units, 0 or more";
        const said = `${nameOf(c)}: ${c.said || "nothing"}`;
        if (expected) miss("RI-01", c.where, expected, said);
        seen.add(keyOf(c));
      }
      const { name } = files[list === opening ? "opening" : "closing"];
      for (const [key, e] of counted ? entries : [])
        if (!seen.has(key))
          miss("RI-01", name, "a count for " + nameOf(e), "none");
    }
    const blank = receipts.filter((c) => c.units === null).length;
    const lists = `${many(opening.length, "opening count")}, ${many(closing.length, "closing count")} and ${many(receipts.length, "delivery line")}`;
    end(
      "RI-01",
      `${many(entries.size, "record")} from ${lists}. Every product and location is in the catalog.${blank ? ` ${many(blank, "delivery line")} without units: not known, never 0.` : ""}`,
      {},
    );

    const { golden } = files;
    const { sheet, rows, has } = table(golden);
    const by = new Map<string, Row[]>();
    for (const row of rows)
      if (row.product && row.location)
        by.set(keyOf(row), [...(by.get(keyOf(row)) ?? []), row]);
    for (const [key, e] of entries)
      if (!by.has(key))
        miss("RI-02", golden.name, "a row for " + nameOf(e), "none");
    for (const [key, [first, ...more]] of by) {
      const all = [first, ...more].map((r) => r.row + 1).join(", ");
      if (more.length)
        miss(
          "RI-02",
          more[0].where,
          "one row for " + nameOf(first),
          "rows " + all,
        );
      else if (!entries.has(key))
        miss(
          "RI-02",
          first.where,
          "only records of the input files",
          nameOf(first),
        );
    }
    end(
      "RI-02",
      `All ${num(entries.size)} records have exactly one row on the sheet “${sheet.name}”.`,
    );
    // The golden rows beside what they should say. Only a record with one row
    // is compared further, so one mistake isn't reported twice.
    const compared = (fields: Field[]) => {
      if (!fields.every(has)) throw lacks(golden, fields);
      return rows.flatMap((row) => {
        const e = entries.get(keyOf(row));
        return e && by.get(keyOf(row))?.length === 1 ? [{ ...row, e }] : [];
      });
    };

    group(["RI-03", "RI-04", "RI-10"], () => {
      const numbers = ["opening", "closing", "received", "net"] as const;
      const pairs = compared([...numbers]);
      let unknown = 0;
      let typed = false;
      for (const { e, where, value, address } of pairs) {
        for (const field of numbers) {
          const right = e[field];
          const said = text(value(field));
          const at = `${where}, ${address(field)}`;
          // Without a delivery, an empty cell says the same as 0.
          const same = units(said || (field === "received" ? 0 : "")) === right;
          if (right !== null && !same)
            miss(
              "RI-03",
              at,
              `${field} ${num(right)} for ${nameOf(e)}`,
              said || "nothing",
            );
          if (
            e.received === null &&
            /^(received|net)$/.test(field) &&
            amount(said)
          )
            miss(
              "RI-04",
              at,
              `no number for ${nameOf(e)}: the units received aren’t known`,
              `${field} ${said}`,
            );
        }
        if (e.received === null) {
          unknown++;
          continue;
        }
        // Read, not calculated: does the net movement use the units received?
        const [net, received] = [address("net"), address("received")];
        const uses = follow(sheet, net, received);
        const formula = sheet.formulas?.get(net);
        typed ||= uses === "no";
        if (uses !== "yes")
          miss(
            "RI-10",
            `${where}, ${net}`,
            `a formula with ${received}, the units received for ${nameOf(e)}`,
            formula ? "=" + formula : "the typed value " + text(value("net")),
          );
      }
      end(
        "RI-03",
        `Worked out again for ${many(pairs.length, "record")}: closing − opening − received gives the same net movement.`,
      );
      end(
        "RI-04",
        unknown
          ? `${many(unknown, "record")} with a missing receipt, and none has a made-up number.`
          : "No delivery is missing its units.",
      );
      const reason =
        "These formulas use other sheets, names, table columns or long ranges, so WorkBench can’t tell if a changed receipt changes them.";
      end(
        "RI-10",
        `The net movement of ${many(pairs.length - unknown, "record")} is a formula with its units received. The formulas were read, not calculated.`,
        typed ? undefined : { reason },
      );
    });

    group(["RI-05", "RI-06", "RI-07", "RI-12"], () => {
      const pairs = compared(["status", "from", "to"]);
      const ways = directions.map((way) => way.join(" to "));
      const say = (status: Status, from: string, to: string) =>
        status +
        (from || to ? ` from ${from || "nowhere"} to ${to || "nowhere"}` : "");
      let formulas = false;
      for (const row of pairs) {
        const { e, where, value, address } = row;
        const [from, to] = [id(value("from")), id(value("to"))];
        const status = statusOf(row);
        // The direction has its own rule.
        const turned = from === e.to && to === e.from;
        if (
          status !== e.status ||
          !(turned || (from === e.from && to === e.to))
        )
          miss(
            e.status === "moved" ? "RI-05" : "RI-06",
            where,
            `${nameOf(e)}: ${say(e.status, e.from, e.to)}${e.why && `, because ${e.why}`}`,
            say(status, from, to),
          );
        const way = [from, to]
          .map((l) => zones.get(l) || "NO ZONE")
          .join(" to ");
        if (from && to && (turned || !ways.includes(way)))
          miss(
            "RI-07",
            where,
            `a route from ${ways.join(" or ")} that starts where units were lost`,
            `${from} to ${to}, which is ${way}`,
          );
        formulas ||= (["status", "from", "to"] as const).some((field) =>
          sheet.formulas?.has(address(field)),
        );
      }
      const moved = [...entries.values()].filter((e) => e.status === "moved");
      end(
        "RI-05",
        `All ${many(moved.length, "end")} of supported transfers have the right partner.`,
      );
      end(
        "RI-06",
        `${many(entries.size - moved.length, "record")} without a supported transfer: each is open or unchanged and has no route.`,
      );
      end("RI-07", "Every route goes in an allowed direction.");

      // One more unit on a receipt breaks its pair. Would the workbook notice?
      const e = moved.find((m) => m.received) ?? moved[0];
      if (formulas)
        throw new Unclear(
          "Statuses or routes are formulas. Without a calculation engine, WorkBench can’t tell what they show after a receipt changes.",
        );
      if (e) {
        const more = { ...e, units: 1, said: "1", where: "" };
        const next = derive(
          { ...inputs, receipts: [...receipts, more] },
          directions,
        );
        const [now, then] = [entries, next].map((all) => {
          const sum = totals(all);
          return `${many(sum.moves, "transfer")} with ${many(sum.units, "unit")}, ${many(sum.open, "open record")}`;
        });
        miss(
          "RI-12",
          "one more unit received for " + nameOf(e),
          then,
          now + ", because statuses and routes are typed",
        );
      }
      end(
        "RI-12",
        "There is no transfer to pair again.",
        repair
          ? undefined
          : {
              reason:
                "After a changed receipt a pair can stop matching, and the workbook would still show it. The task doesn’t ask for more, so this costs no points.",
              suggestion:
                "Decide if the workbook should pair records again by itself. If it should, say so in the task.",
            },
      );
    });

    let mistakes: number | undefined;
    group(["RI-08"], () => {
      const list = new Map(
        table(files.screen, ["status"]).rows.map((row) => [
          keyOf(row),
          statusOf(row),
        ]),
      );
      const right = (e: Entry) =>
        list.get(keyOf(e)) === e.status ? "agrees" : "disagrees";
      mistakes = [...entries.values()].filter(
        (e) => right(e) !== "agrees",
      ).length;
      for (const { e, where, value } of compared(["screen"]))
        if (wordFor(verdicts, value("screen")) !== right(e))
          miss(
            "RI-08",
            where,
            `${right(e)}: ${nameOf(e)} is ${e.status}, and the list says ${list.get(keyOf(e)) ?? "nothing"}`,
            text(value("screen")) || "nothing",
          );
      end(
        "RI-08",
        `The comparison list is wrong for ${num(mistakes)} of ${many(entries.size, "record")}, and the golden workbook marks each one. A flawed list can be part of the task, so this isn’t a mistake of the input files.`,
      );
    });

    group(["RI-09"], () => {
      const sum = totals(entries);
      const labels: [string, number | undefined, string[]][] = [
        ["records", sum.records, ["records"]],
        ["transfers", sum.moves, ["moves", "transfers", "supportedtransfers"]],
        ["units moved", sum.units, ["unitsmoved", "movedunits"]],
        ["open records", sum.open, ["openrecords"]],
        ["unchanged records", sum.unchanged, ["unchangedrecords"]],
        ["mistakes of the list", mistakes, ["listmistakes", "disagreements"]],
      ];
      const about = `Worked out from the input files alone: ${labels.flatMap(([name, n]) => (n === undefined ? [] : [`${num(n)} ${name}`])).join(", ")}.`;
      const [stated, unread] = [new Set<string>(), new Set<string>()];
      for (const { name, rows } of golden.read.sheets!)
        for (const [row, cells] of rows.entries())
          for (const [i, cell] of cells.entries()) {
            const [what, right] =
              labels.find(([, , own]) => own.includes(plain(cell))) ?? [];
            const said = text(cells[i + 1]);
            if (!what || right === undefined || !said) continue;
            (amount(said) ? stated : unread).add(what);
            if (amount(said) && units(amount(said)) !== right)
              miss(
                "RI-09",
                `${golden.name}, sheet ${name}, row ${row + 1}`,
                `${num(right)} ${what}`,
                said,
              );
          }
      const [open] = [...unread].filter((what) => !stated.has(what));
      if (!wrong["RI-09"] && (open || !stated.size))
        throw new Unclear(
          `“${golden.name}” has ${open ? `no number beside its ${open}` : "no totals WorkBench knows, such as “Moves” or “Open records” with a number beside it"}. ${about}`,
        );
      end("RI-09", `${many(stated.size, "total")} compared. ${about}`);
    });
  });
  return found;
}

// The cells and ranges of its own sheet that a formula names. The end of
// Deliveries!A1:E2 isn't one.
const LOCAL =
  /(?<![\p{L}\p{N}_.!:$])\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?\b/gu;
const ranges = (formula: string) =>
  [...formula.matchAll(LOCAL)].map(([, c1, r1, c2 = c1, r2 = r1]) => {
    const [x1, x2] = [c1, c2].map(columnNumber).sort((a, b) => a - b);
    const [y1, y2] = [+r1, +r2].sort((a, b) => a - b);
    return { x1, x2, y1, y2 };
  });
// If the formula in one cell uses another cell, directly or through others on
// its sheet. Nothing is calculated.
function follow(sheet: Sheet, from: string, to: string) {
  const [own] = ranges(to);
  const todo = new Set([from]);
  // How many more cells it looks at.
  let budget = 500;
  let unclear = false;
  for (const at of todo) {
    // Without texts, names of sheets and functions, such as LOG10. Two stay,
    // because they work out themselves which cells they use.
    const formula = (sheet.formulas?.get(at) ?? "").replace(
      /"[^"]*"|'[^']*'|\b(?!INDIRECT|OFFSET)[\w.]+\(|\b(TRUE|FALSE)\b/g,
      "(",
    );
    const used = ranges(formula);
    if (
      used.some(
        ({ x1, x2, y1, y2 }) =>
          x1 <= own.x1 && own.x1 <= x2 && y1 <= own.y1 && own.y1 <= y2,
      )
    )
      return "yes";
    // Another sheet, a name, a whole column or row, or a column of a table.
    if (/[\p{L}[!:]/u.test(formula.replace(LOCAL, ""))) unclear = true;
    for (const { x1, x2, y1, y2 } of used) {
      const size = (x2 - x1 + 1) * (y2 - y1 + 1);
      if (size > budget) {
        unclear = true;
        continue;
      }
      budget -= size;
      for (let x = x1; x <= x2; x++)
        for (let y = y1; y <= y2; y++)
          if (sheet.formulas?.has(columnName(x) + y))
            todo.add(columnName(x) + y);
    }
  }
  return unclear ? "unclear" : "no";
}

export const retailInventory = {
  id: "retail-inventory",
  name: "Retail inventory handoff",
  version: 2,
  about:
    "For a stock handoff between two counts. The golden workbook needs one row for each product and location, with the columns Product, Location, Opening, Closing, Received, Net, Status, From, To and Screen.",
  rules,
  // What each file is. The golden workbook is the author's own answer.
  slots: [
    { id: "opening", name: "Opening count", golden: false },
    { id: "closing", name: "Closing count", golden: false },
    { id: "deliveries", name: "Deliveries", golden: false },
    { id: "catalog", name: "Products and locations", golden: false },
    { id: "rules", name: "Business rules", golden: false },
    { id: "screen", name: "Comparison list", golden: false },
    { id: "golden", name: "Golden workbook", golden: true },
  ],
  check,
};
