// Expert tasks (V2.0): what a task holds, the ranges it is checked against
// and how a graded answer is scored. The editor, the server and the tests
// all use this file, so the browser and the server always agree. It has no
// dependencies, so the editor's bundle stays small.

// The 20 sectors of NAICS, the industry list the US government publishes.
export const SECTORS = [
  "Agriculture, Forestry, Fishing and Hunting",
  "Mining, Quarrying, and Oil and Gas Extraction",
  "Utilities",
  "Construction",
  "Manufacturing",
  "Wholesale Trade",
  "Retail Trade",
  "Transportation and Warehousing",
  "Information",
  "Finance and Insurance",
  "Real Estate and Rental and Leasing",
  "Professional, Scientific, and Technical Services",
  "Management of Companies and Enterprises",
  "Administrative and Support and Waste Management and Remediation Services",
  "Educational Services",
  "Health Care and Social Assistance",
  "Arts, Entertainment, and Recreation",
  "Accommodation and Food Services",
  "Other Services (except Public Administration)",
  "Public Administration",
];

// The first two digits of an O*NET-SOC code name its major group.
const GROUPS: Record<string, string> = {
  "11": "Management",
  "13": "Business and Financial Operations",
  "15": "Computer and Mathematical",
  "17": "Architecture and Engineering",
  "19": "Life, Physical, and Social Science",
  "21": "Community and Social Service",
  "23": "Legal",
  "25": "Educational Instruction and Library",
  "27": "Arts, Design, Entertainment, Sports, and Media",
  "29": "Healthcare Practitioners and Technical",
  "31": "Healthcare Support",
  "33": "Protective Service",
  "35": "Food Preparation and Serving Related",
  "37": "Building and Grounds Cleaning and Maintenance",
  "39": "Personal Care and Service",
  "41": "Sales and Related",
  "43": "Office and Administrative Support",
  "45": "Farming, Fishing, and Forestry",
  "47": "Construction and Extraction",
  "49": "Installation, Maintenance, and Repair",
  "51": "Production",
  "53": "Transportation and Material Moving",
  "55": "Military Specific",
};
// The group of a code such as 13-2011.00, or undefined for anything else.
export function occupationGroup(code: string) {
  return /^\d{2}-\d{4}\.\d{2}$/.test(code)
    ? GROUPS[code.slice(0, 2)]
    : undefined;
}

// The ranges the instant checks ask for. Projects will set their own
// (V2.3); until then every task uses these.
export type Rules = {
  promptChars: [number, number];
  paragraphs: [number, number];
  effort: [number, number];
  lines: number;
  criteria: [number, number];
  criterionChars: number;
  negatives: number;
  // Words that must never appear, such as a client's code name.
  banned: string[];
};
export const RULES: Rules = {
  promptChars: [1000, 3000],
  paragraphs: [3, 7],
  effort: [0.5, 80],
  lines: 10,
  criteria: [15, 40],
  criterionChars: 500,
  negatives: 2,
  banned: [],
};

// What a draft can hold at all. Each limit is above the range the checks
// ask for, so a draft can still be saved while it's too long.
export const LIMITS = {
  title: 120,
  occupationTitle: 150,
  line: 300,
  lines: 15,
  prompt: 6000,
  asks: 9,
  ask: 200,
  golden: 20000,
  criteria: 50,
  criterion: 1000,
  label: 80,
  answer: 40000,
  effort: 1000,
};
// What the editor's fields can't stop by themselves: a list with too many
// or too long lines, or too many hours. The server refuses such a task, so
// the editor names the field before saving.
export function overLimit(t: TaskContent) {
  for (const [field, name] of [
    ["tasks", "tasks"],
    ["skills", "skills"],
  ] as const) {
    const lines = t[field];
    if (
      lines.length > LIMITS.lines ||
      lines.some((l) => l.length > LIMITS.line)
    )
      return {
        field,
        text: `List up to ${LIMITS.lines} ${name}, each up to ${LIMITS.line} characters.`,
      };
  }
  if (t.effort > LIMITS.effort)
    return {
      field: "effort",
      text: `Hours can be up to ${LIMITS.effort.toLocaleString("en-US")}.`,
    };
  return null;
}
// Points a criterion is worth when met, or costs when it happens.
export const WEIGHTS = [5, 4, 3, 2, 1, -3, -4, -5];
// As shown: +5, or −3 with a true minus sign.
export const points = (w: number) => (w > 0 ? "+" + w : "−" + -w);

export type Ask = { id: string; text: string };
export type Criterion = {
  id: string;
  text: string;
  weight: number;
  kind: "objective" | "subjective";
  aspect: "content" | "style";
  // The ask it checks, or null for a general criterion.
  ask: string | null;
};
export type TaskContent = {
  title: string;
  sector: string;
  occupation: string;
  occupationTitle: string;
  tasks: string[];
  skills: string[];
  // Hours an expert would need. 0 until it is entered.
  effort: number;
  prompt: string;
  asks: Ask[];
  golden: string;
  criteria: Criterion[];
};

// Line breaks as \n, no NUL (Postgres can't store it), no broken
// surrogate pairs and no space at either end.
export const clean = (s: string) =>
  (s.replace(/\r\n?/g, "\n").replaceAll("\0", "").toWellFormed?.() ?? s).trim();

// The stored form of a task, the same in the editor and on the server:
// clean text, fields in one fixed order, empty lines and asks left out.
// So the same task always gives the same text and the same hash. 13-2011
// is read as 13-2011.00, the same occupation. A criterion that names a
// removed ask becomes general.
export function normalize(t: TaskContent): TaskContent {
  // One item per line, as the editor shows them.
  const list = (lines: string[]) =>
    clean(lines.join("\n"))
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  const code = clean(t.occupation);
  const asks = t.asks
    .map(({ id, text }) => ({ id, text: clean(text) }))
    .filter((a) => a.text);
  const ids = new Set(asks.map((a) => a.id));
  return {
    title: clean(t.title),
    sector: SECTORS.includes(t.sector) ? t.sector : "",
    occupation: /^\d{2}-\d{4}$/.test(code) ? code + ".00" : code,
    occupationTitle: clean(t.occupationTitle),
    tasks: list(t.tasks),
    skills: list(t.skills),
    effort:
      Number.isFinite(t.effort) && t.effort > 0
        ? Math.round(t.effort * 2) / 2
        : 0,
    prompt: clean(t.prompt),
    asks,
    golden: clean(t.golden),
    criteria: t.criteria.map((c) => ({
      id: c.id,
      text: clean(c.text),
      weight: c.weight,
      kind: c.kind,
      aspect: c.aspect,
      ask: c.ask && ids.has(c.ask) ? c.ask : null,
    })),
  };
}

export const emptyTask = (): TaskContent => ({
  title: "",
  sector: "",
  occupation: "",
  occupationTitle: "",
  tasks: [],
  skills: [],
  effort: 0,
  prompt: "",
  asks: [],
  golden: "",
  criteria: [],
});

// One graded answer: each criterion's tick means met for a positive
// criterion and happened for a negative one. Score = (points met − points
// of negatives that happened) ÷ all positive points, kept between 0 and 1.
// Solved means every positive is met and no negative happened: 97.8% is a
// miss, because hard tasks often turn on one detail.
export function scoreTicks(
  criteria: Criterion[],
  ticks: Record<string, boolean>,
) {
  let total = 0,
    met = 0,
    lost = 0;
  const missed: string[] = [],
    fired: string[] = [];
  for (const c of criteria) {
    const on = ticks[c.id] === true;
    if (c.weight > 0) {
      total += c.weight;
      if (on) met += c.weight;
      else missed.push(c.id);
    } else if (on) {
      lost -= c.weight;
      fired.push(c.id);
    }
  }
  const score = total ? Math.min(1, Math.max(0, (met - lost) / total)) : 0;
  const solved = total > 0 && !missed.length && !fired.length;
  return { score, solved, missed, fired };
}

// Rounded down, so only a solved answer shows 100%. The tiny margin keeps
// a score like 0.978 from showing as 97.7% through floating-point error.
export const percent = (score: number) =>
  Math.floor(score * 1000 + 1e-6) / 10 + "%";

// Criteria pasted as lines: "+5 States the total", "(-3) Invents a fee",
// a bulleted or numbered list, or rows copied from a spreadsheet with the
// points in their own cell. A line without points is worth +3. Points
// outside the allowed weights move to the nearest one.
const DIGIT = /^[+\-−]?\d$/;
const POINTS =
  /^(?:\(\s*([+\-−]?\d)\s*\)|\[\s*([+\-−]?\d)\s*\]|([+\-−]\d)(?=\s|[:|)-]|\.(?!\d)|$))\s*(?:(?:points?|pts?)\b)?\s*[:|.)-]?\s*/i;
export function parseCriteria(pasted: string) {
  const weightOf = (raw: string) => {
    const n = Number(raw.replace("−", "-"));
    return n > 0 ? Math.min(n, 5) : n < 0 ? Math.min(Math.max(n, -5), -3) : 3;
  };
  const found: { weight: number; text: string }[] = [];
  for (const line of pasted.split(/\r?\n/)) {
    const cells = line
      .split("\t")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!cells.length) continue;
    let weight = 3,
      text: string;
    const digits = cells.filter((s) => DIGIT.test(s));
    if (cells.length > 1 && digits.length) {
      // A spreadsheet row. The points are a signed number, or else the
      // last number, as a row's own number usually comes first. The text
      // is the longest other cell: a row of only numbers has none.
      weight = weightOf(digits.find((s) => !/^\d/.test(s)) ?? digits.at(-1)!);
      text =
        cells
          .filter((s) => !DIGIT.test(s))
          .sort((a, b) => b.length - a.length)[0] ?? "";
    } else {
      // A bullet or a list number goes. "-5%" and "1.5 hours" are text.
      text = cells.join(" ").replace(/^(?:[*•–]|-(?!\d)|\d+[.)](?!\d))\s+/, "");
      const m = POINTS.exec(text);
      if (m) {
        weight = weightOf(m[1] ?? m[2] ?? m[3]);
        text = text.slice(m[0].length);
      }
    }
    text = clean(text).slice(0, LIMITS.criterion);
    if (text) found.push({ weight, text });
  }
  return found;
}

// A short new ID for an ask or a criterion.
export const newId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) =>
    n.toString(36).padStart(7, "0"),
  ).join("");
