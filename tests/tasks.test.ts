import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./database";
import {
  RULES,
  LIMITS,
  normalize,
  overLimit,
  parseCriteria,
  percent,
  points,
  scoreTicks,
  newId,
  emptyTask,
  type TaskContent,
} from "../src/lib/task";
import {
  instantChecks,
  paragraphs,
  sentences,
  type CheckId,
} from "../src/lib/task-checks";
import {
  DAILY_WRITES,
  MAX_GRADES,
  MAX_TASKS,
  MAX_VERSIONS,
  deleteGrade,
  deleteTask,
  openTask,
  readTask,
  saveGrade,
  saveTask,
  sweepTaskCounters,
  taskList,
} from "../src/lib/db/tasks";

// The made-up task each test below changes.
import { GOLDEN, c, good } from "./task-fixture";
// The issues one check raised, as [level, field] pairs.
function issues(t: TaskContent, id: CheckId, rules = RULES) {
  const check = instantChecks(t, rules).checks.find((x) => x.id === id)!;
  return check.issues.map((i) => [i.level, i.field]);
}
function only(t: TaskContent, id: CheckId) {
  const report = instantChecks(t);
  for (const check of report.checks)
    if (check.id !== id)
      assert.deepEqual(check.issues, [], `${check.id} should be clean`);
  return report.checks.find((x) => x.id === id)!;
}

test("the sample task passes every instant check", () => {
  const t = good();
  assert.ok(t.prompt.length >= 1000 && t.prompt.length <= 3000);
  assert.equal(paragraphs(t.prompt).length, 4);
  const report = instantChecks(t);
  for (const check of report.checks)
    assert.deepEqual(check.issues, [], check.id + " " + check.name);
  assert.equal(report.blocking, 0);
  assert.equal(report.warnings, 0);
  assert.deepEqual(
    report.shares.map((s) => [s.label, s.points, s.criteria]),
    [
      ["Ask 1", 22, 6],
      ["Ask 2", 14, 4],
      ["Ask 3", 8, 2],
      ["General", 4, 2],
    ],
  );
});

test("normalize gives one stored form for the same task", () => {
  const raw = {
    ...good(),
    title: "  Freight invoice audit \r\n",
    occupation: " 13-2011 ",
    sector: "Not a sector",
    tasks: ["", " One task ", "\0"],
    effort: 2.3,
    prompt: "a\r\nb\rc\0",
    asks: [
      { id: "keep0001", text: " Keep " },
      { id: "gone0001", text: "   " },
    ],
    criteria: [c("crit0001", 5, " Text ", "gone0001")],
  };
  const t = normalize(raw);
  assert.equal(t.title, "Freight invoice audit");
  assert.equal(t.occupation, "13-2011.00");
  assert.equal(t.sector, "");
  assert.deepEqual(t.tasks, ["One task"]);
  assert.equal(t.effort, 2.5);
  assert.equal(t.prompt, "a\nb\nc");
  assert.deepEqual(t.asks, [{ id: "keep0001", text: "Keep" }]);
  // Its ask was empty, so it was left out and the criterion is general.
  assert.equal(t.criteria[0].ask, null);
  assert.equal(t.criteria[0].text, "Text");
  assert.equal(normalize({ ...good(), effort: NaN }).effort, 0);
  assert.equal(normalize({ ...good(), effort: -3 }).effort, 0);
  // The same task with its fields in another order stores the same text.
  const shuffled = Object.fromEntries(
    Object.entries(good()).reverse(),
  ) as TaskContent;
  assert.equal(
    JSON.stringify(normalize(shuffled)),
    JSON.stringify(normalize(good())),
  );
  assert.equal(normalize({ ...good(), golden: "x\ud800" }).golden, "x\ufffd");
  // A list keeps one item per line, as the editor shows it, so opening a
  // saved task never shows unsaved changes.
  assert.deepEqual(normalize({ ...good(), skills: ["a\r\nb ", " c"] }).skills, [
    "a",
    "b",
    "c",
  ]);
});

test("overLimit names what the editor can't stop and the server refuses", () => {
  assert.equal(overLimit(good()), null);
  const lines = (n: number, size = 5) => Array(n).fill("x".repeat(size));
  assert.equal(overLimit({ ...good(), tasks: lines(LIMITS.lines) }), null);
  assert.equal(
    overLimit({ ...good(), tasks: lines(LIMITS.lines + 1) })?.field,
    "tasks",
  );
  assert.equal(
    overLimit({ ...good(), skills: lines(1, LIMITS.line + 1) })?.field,
    "skills",
  );
  assert.equal(
    overLimit({ ...good(), effort: LIMITS.effort + 0.5 })?.field,
    "effort",
  );
  // Everything overLimit lets through, the server reads.
  const edge = {
    ...good(),
    tasks: lines(LIMITS.lines, LIMITS.line),
    effort: LIMITS.effort,
  };
  assert.equal(overLimit(edge), null);
  assert.ok(readTask(JSON.stringify(edge)));
  assert.equal(readTask(JSON.stringify({ ...edge, effort: 1000.5 })), null);
});

test("parseCriteria reads pasted lists and spreadsheet rows", () => {
  const read = (text: string) =>
    parseCriteria(text).map((x) => [x.weight, x.text]);
  assert.deepEqual(
    read(
      [
        "+5 States the total overcharge",
        "(-3) Invents a fee",
        "[4] Names the carrier",
        "−4: Uses the wrong rate",
        "- Lists each disputed charge",
        "• Keeps a neutral tone",
        "2. Gives the invoice numbers",
        "1) Ends with a recommendation",
        "+2 points: Mentions the deadline",
        "A line without points",
        "",
        "   ",
      ].join("\r\n"),
    ),
    [
      [5, "States the total overcharge"],
      [-3, "Invents a fee"],
      [4, "Names the carrier"],
      [-4, "Uses the wrong rate"],
      [3, "Lists each disputed charge"],
      [3, "Keeps a neutral tone"],
      [3, "Gives the invoice numbers"],
      [3, "Ends with a recommendation"],
      [2, "Mentions the deadline"],
      [3, "A line without points"],
    ],
  );
  // Points outside the weights move to the nearest one; 0 means +3.
  assert.deepEqual(read("+9 Too many\n-1 Too small\n-9 Too big\n+0 Zero"), [
    [5, "Too many"],
    [-3, "Too small"],
    [-5, "Too big"],
    [3, "Zero"],
  ]);
  // Figures at the start are text, not points.
  assert.deepEqual(
    read("-5% discount is applied\n+3.5 hours of detention\n5 invoices"),
    [
      [3, "-5% discount is applied"],
      [3, "+3.5 hours of detention"],
      [3, "5 invoices"],
    ],
  );
  assert.deepEqual(read("+5 pointless detail"), [[5, "pointless detail"]]);
  // Spreadsheet rows: a signed number wins, else the last number, and the
  // text is the longest other cell. A row of only numbers is skipped.
  assert.deepEqual(
    read(
      [
        "States the total\t5",
        "1\tNames the carrier\t4",
        "2\t-4\tMakes up a fee",
        "3\t3",
        "\t\t",
      ].join("\n"),
    ),
    [
      [5, "States the total"],
      [4, "Names the carrier"],
      [-4, "Makes up a fee"],
    ],
  );
  const long = parseCriteria("+3 " + "x".repeat(LIMITS.criterion + 50));
  assert.equal(long[0].text.length, LIMITS.criterion);
  assert.deepEqual(parseCriteria(""), []);
  assert.equal(points(5), "+5");
  assert.equal(points(-3), "−3");
});

test("readTask accepts the editor's shape and nothing else", () => {
  const json = JSON.stringify(good());
  assert.deepEqual(readTask(json), normalize(good()));
  const bad = (change: Record<string, unknown>) =>
    readTask(JSON.stringify({ ...good(), ...change }));
  assert.equal(readTask("not json"), null);
  assert.equal(readTask("null"), null);
  assert.equal(bad({ title: 5 }), null);
  assert.equal(bad({ prompt: "x".repeat(LIMITS.prompt + 1) }), null);
  assert.equal(bad({ effort: "3" }), null);
  assert.equal(bad({ tasks: Array(LIMITS.lines + 1).fill("x") }), null);
  for (const weight of [0, 6, -1, -6, 2.5])
    assert.equal(bad({ criteria: [c("crit0001", weight, "x", null)] }), null);
  assert.equal(bad({ criteria: [c("BAD ID", 5, "x", null)] }), null);
  // An ask and a criterion may not share an ID.
  assert.equal(bad({ criteria: [c("askwrong", 5, "x", null)] }), null);
  assert.equal(
    bad({
      criteria: Array.from({ length: 51 }, (_, i) =>
        c("id" + (1000 + i), 1, "x", null),
      ),
    }),
    null,
  );
  assert.equal(readTask(" ".repeat(500_001)), null);
  // Fields it doesn't know are dropped.
  const extra = readTask(JSON.stringify({ ...good(), owner: "someone" }));
  assert.ok(extra && !("owner" in extra));
});

test("scores: solved only at 100%, negatives subtract, never below 0", () => {
  const list = [
    c("aaaa", 5, "", null),
    c("bbbb", 3, "", null),
    c("cccc", -4, "", null),
  ];
  assert.deepEqual(scoreTicks(list, { aaaa: true, bbbb: true }), {
    score: 1,
    solved: true,
    missed: [],
    fired: [],
  });
  const one = scoreTicks(list, { aaaa: true });
  assert.equal(one.score, 5 / 8);
  assert.equal(one.solved, false);
  assert.deepEqual(one.missed, ["bbbb"]);
  const fired = scoreTicks(list, { aaaa: true, bbbb: true, cccc: true });
  assert.equal(fired.score, 4 / 8);
  assert.equal(fired.solved, false);
  assert.deepEqual(fired.fired, ["cccc"]);
  assert.equal(scoreTicks(list, { cccc: true }).score, 0);
  // Ticks for criteria it doesn't have, or that aren't true, count for nothing.
  assert.equal(scoreTicks(list, { zzzz: true, aaaa: "yes" as never }).score, 0);
  assert.deepEqual(scoreTicks([c("cccc", -4, "", null)], {}), {
    score: 0,
    solved: false,
    missed: [],
    fired: [],
  });
  assert.equal(percent(1), "100%");
  assert.equal(percent(0.978), "97.8%");
  assert.equal(percent(44 / 45), "97.7%");
  assert.equal(percent(0.99999), "99.9%");
  assert.equal(percent(0), "0%");
  assert.match(newId(), /^[a-z0-9]{14}$/);
  assert.notEqual(newId(), newId());
});

test("A1 blocks each missing form field", () => {
  const t = emptyTask();
  assert.deepEqual(
    issues(t, "A1").map(([, f]) => f),
    [
      "title",
      "sector",
      "occupation",
      "occupationTitle",
      "tasks",
      "skills",
      "effort",
      "asks",
      "golden",
    ],
  );
  assert.ok(issues(t, "A1").every(([level]) => level === "block"));
  assert.deepEqual(issues({ ...good(), occupation: "99-1111.00" }, "A1"), [
    ["block", "occupation"],
  ]);
  assert.deepEqual(issues({ ...good(), effort: 81 }, "A1"), [
    ["block", "effort"],
  ]);
  assert.deepEqual(
    issues({ ...good(), skills: Array(11).fill("Skill") }, "A1"),
    [["block", "skills"]],
  );
  assert.deepEqual(issues({ ...good(), effort: 0.5 }, "A1"), []);
});

test("A2 blocks a prompt outside 1,000–3,000 characters and warns on its shape", () => {
  assert.deepEqual(issues({ ...good(), prompt: "" }, "A2"), [
    ["block", "prompt"],
  ]);
  const short = "Too short.\n\nStill short.\n\nShort.";
  assert.deepEqual(issues({ ...good(), prompt: short }, "A2"), [
    ["block", "prompt"],
  ]);
  const long = good().prompt + "\n\n" + "A long paragraph. ".repeat(100);
  assert.deepEqual(issues({ ...good(), prompt: long }, "A2"), [
    ["block", "prompt"],
  ]);
  const two = good()
    .prompt.split("\n\n")
    .slice(0, 2)
    .join(" ")
    .padEnd(1100, " More.");
  assert.deepEqual(issues({ ...good(), prompt: two }, "A2"), [
    ["warn", "prompt"],
  ]);
  // Without blank lines, each line is a paragraph.
  assert.equal(paragraphs("one\ntwo\nthree").length, 3);
  assert.equal(paragraphs("one\n\ntwo\nstill two").length, 2);
});

test("A3 blocks a file answer and warns on a second output", () => {
  const p = (extra: string) => ({
    ...good(),
    prompt: good().prompt + " " + extra,
  });
  for (const ask of [
    "Prepare an Excel workbook with the corrections.",
    "Send me a two-page PDF with the findings.",
    "Please put together a short slide deck for the meeting.",
  ])
    assert.deepEqual(issues(p(ask), "A3"), [["block", "prompt"]], ask);
  for (const ask of [
    "I also need a short email to the vendor.",
    "Additionally, draft a cover letter for the file.",
    "Then write two memos, one per region.",
  ])
    assert.deepEqual(issues(p(ask), "A3"), [["warn", "prompt"]], ask);
  for (const fine of [
    "Write a memo that cites the PDF terms.",
    "Also include a table of the corrections in the memo.",
    "The spreadsheet we keep says the same.",
  ])
    assert.deepEqual(issues(p(fine), "A3"), [], fine);
});

test("A4 blocks a named or attached file, since text tasks have none", () => {
  const p = (extra: string) => ({
    ...good(),
    prompt: good().prompt + " " + extra,
  });
  for (const ref of [
    "The totals are in invoices_q3.xlsx.",
    "See the attached spreadsheet for the loads.",
    "The invoices are attached.",
    "I've attached the carrier's statement.",
    "Check the attachment before you start.",
  ])
    assert.ok(
      issues(p(ref), "A4").some(([l, f]) => l === "block" && f === "prompt"),
      ref,
    );
  for (const fine of [
    "The garage attached to the warehouse is ours too.",
    "Our version 2.10 rate applies.",
  ])
    assert.deepEqual(issues(p(fine), "A4"), [], fine);
});

test("A5 finds hidden characters, contact details, placeholders and banned words", () => {
  const golden = (extra: string) => ({
    ...good(),
    golden: GOLDEN + " " + extra,
  });
  const warn = [["warn", "golden"]];
  assert.deepEqual(issues(golden("Hidden\u200bspace."), "A5"), warn);
  assert.deepEqual(
    issues(golden("Write to ap.lead@carrier-co.com."), "A5"),
    warn,
  );
  assert.deepEqual(
    issues(golden("Write to ap@example.com or x@y.test."), "A5"),
    [],
  );
  assert.deepEqual(issues(golden("Call (415) 555-0134."), "A5"), warn);
  assert.deepEqual(issues(golden("Call +44 20 7946 0958."), "A5"), warn);
  assert.deepEqual(issues(golden("Dated [insert date]."), "A5"), warn);
  assert.deepEqual(issues(golden("TODO check this."), "A5"), warn);
  assert.deepEqual(issues(golden("A todo list."), "A5"), []);
  assert.deepEqual(issues(golden("Pay the the carrier."), "A5"), warn);
  assert.deepEqual(issues(golden("He said that that was fine."), "A5"), []);
  assert.deepEqual(
    issues(golden("Amounts: 10 000 000 and 1,128.40."), "A5"),
    [],
  );
  // A criterion's issue points at that criterion.
  const t = good();
  t.criteria[3] = { ...t.criteria[3], text: t.criteria[3].text + " {{name}}" };
  assert.deepEqual(issues(t, "A5"), [["warn", "criterion-crit0004"]]);
  const rules = { ...RULES, banned: ["Bluebird", "  "] };
  assert.deepEqual(
    issues({ ...good(), title: "Bluebird audit" }, "A5", rules),
    [["block", "title"]],
  );
  // Whole words only.
  assert.deepEqual(
    issues({ ...good(), title: "Bluebirds audit" }, "A5", rules),
    [],
  );
});

test("A6 scores generated-text tells and only warns", () => {
  const p = (prompt: string) => {
    const check = instantChecks({ ...good(), prompt }).checks.find(
      (x) => x.id === "A6",
    )!;
    assert.ok(check.issues.every((i) => i.level === "warn"));
    return {
      score: check.score,
      count: check.issues.length,
      status: check.status,
    };
  };
  assert.deepEqual(only(good(), "A6").score, 0);
  assert.deepEqual(p(good().prompt), { score: 0, count: 0, status: "pass" });
  const template = "Your task is to review the invoice. " + good().prompt;
  assert.deepEqual(p(template), { score: 20, count: 1, status: "warn" });
  const steps = good().prompt + "\n\n1. Check the rates.\n2. Check the totals.";
  assert.equal(p(steps).score, 25);
  const bullets = good().prompt + "\n\n- rates\n- totals\n- fees";
  assert.equal(p(bullets).score, 15);
  const dashes = good().prompt.replace(/, and /g, " — and ");
  assert.equal(p(dashes).score, 10);
  const same = good().prompt.replace(
    "Most of the invoice looks right to me, but four lines bother me.",
    "Load lines matter. Load notes matter.",
  );
  assert.equal(p(same).score, 15);
  // Twelve sentences of twelve words each.
  const even = "Our The Each Every This That One Some Many Few Two Three"
    .split(" ")
    .map((w) => w + " line of the bill has a small error in it today.")
    .join(" ");
  assert.equal(p(even).score, 15);
  const many = [
    "Your task is to delve into the tapestry.",
    "In this task, act as a clerk.",
    "Make sure to embark on it. Ensure that it is a testament to care.",
    good().prompt,
    "1. Check.\n2. Pay.",
  ].join("\n");
  assert.equal(p(many).score, 100);
  assert.equal(sentences("One. Two! Three? 4 items.\nFive").length, 5);
});

test("A7 blocks rubric ranges and warns on wording", () => {
  const t = good();
  const at = (i: number, text: string, weight = t.criteria[i].weight) => {
    const x = good();
    x.criteria[i] = { ...x.criteria[i], text, weight };
    return issues(x, "A7");
  };
  // 14 criteria, keeping both negatives.
  const fourteen = [...t.criteria.slice(0, 12), ...t.criteria.slice(14)];
  assert.deepEqual(issues({ ...t, criteria: fourteen }, "A7"), [
    ["block", "criteria"],
  ]);
  const many = Array.from({ length: 41 }, (_, i) =>
    c(
      "many" + (1000 + i),
      1,
      `Unique point number ${i} about item ${"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO"[i]}x.`,
      null,
    ),
  );
  assert.ok(
    issues({ ...t, criteria: many }, "A7").some(
      ([l, f]) => l === "block" && f === "criteria",
    ),
  );
  assert.deepEqual(issues({ ...t, criteria: [] }, "A7"), [
    ["block", "criteria"],
  ]);
  const one = (field: string, level = "warn") => [
    [level, "criterion-" + field],
  ];
  assert.deepEqual(at(0, ""), one("crit0001", "block"));
  assert.deepEqual(
    at(0, "Flags the duplicate " + "x".repeat(500)),
    one("crit0001", "block"),
  );
  assert.deepEqual(
    at(0, "(+5) Flags the duplicate billing of load 4471."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Flags the duplicate billing, worth 5 points."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Penalize if the duplicate billing is missed."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(14, "Invents a charge the prompt never mentions."),
    one("crit0015"),
  );
  assert.deepEqual(
    at(0, "Flags the duplicate; names the supplement."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Flags the duplicate. Names the supplement."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Lists 768.18, 41.16 and 75 as the overcharges."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Puts the duplicate in column U of the summary."),
    one("crit0001"),
  );
  assert.deepEqual(
    at(0, "Names the duplicate in the first paragraph."),
    one("crit0001"),
  );
  // Dates and IDs are not figures.
  assert.deepEqual(at(0, "Flags INV-2207 from 2026-03-01 as a duplicate."), []);
  // Fewer than 2 negatives.
  const positive = good();
  positive.criteria[15] = { ...positive.criteria[15], weight: 1 };
  assert.deepEqual(issues(positive, "A7"), [["warn", "criteria"]]);
  // Style: more than half of the criteria, or over 25% of the points.
  const styled = good();
  styled.criteria = styled.criteria.map((x, i) =>
    i < 9 ? { ...x, aspect: "style" as const } : x,
  );
  assert.deepEqual(issues(styled, "A7"), [["warn", "criteria"]]);
  const heavy = good();
  heavy.criteria = heavy.criteria.map((x, i) =>
    i < 3 ? { ...x, aspect: "style" as const } : x,
  );
  assert.deepEqual(issues(heavy, "A7"), [["warn", "criteria"]]);
  // A near copy of criterion 11.
  assert.deepEqual(at(9, "States 884.34 as the total refund owed to us."), [
    ["warn", "criterion-crit0011"],
  ]);
  // At most 10 overlapping pairs are listed.
  const copies = good();
  copies.criteria = copies.criteria.map((x, i) =>
    i < 8 ? { ...x, text: "Flags the duplicate billing of load 4471." } : x,
  );
  assert.equal(issues(copies, "A7").length, 10);
});

test("A8 warns when an ask is unchecked or worth under 10%", () => {
  const t = good();
  t.asks.push({
    id: "asknone",
    text: "Suggest how to avoid this next quarter",
  });
  assert.deepEqual(issues(t, "A8"), [["warn", "ask-asknone"]]);
  const small = good();
  small.criteria = small.criteria.map((x) =>
    x.id === "crit0011"
      ? { ...x, weight: 1 }
      : x.id === "crit0012"
        ? { ...x, weight: 1 }
        : x,
  );
  // Ask 3 is now 2 of 42 points.
  const check = instantChecks(small).checks.find((x) => x.id === "A8")!;
  assert.deepEqual(
    check.issues.map((i) => [i.field, i.text]),
    [
      [
        "ask-asktotal",
        "It is worth 5% of the points. An answer could skip it and still score 95%.",
      ],
    ],
  );
  assert.deepEqual(instantChecks({ ...good(), criteria: [] }).shares, []);
});

test("the report counts every issue once", () => {
  const report = instantChecks(emptyTask());
  const all = report.checks.flatMap((x) => x.issues);
  assert.equal(report.blocking, all.filter((i) => i.level === "block").length);
  assert.equal(report.warnings, all.length - report.blocking);
  assert.ok(
    report.checks.every((x) => x.status !== "pass" || !x.issues.length),
  );
  assert.deepEqual(
    report.checks.map((x) => x.id),
    ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"],
  );
});

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("saving makes versions, skips unchanged text and refuses a tab that is behind", async () => {
  const { conn } = await fixture();
  const t = normalize(good());
  assert.deepEqual(await saveTask(conn, "alice", ID(1), 0, t), {
    id: ID(1),
    number: 1,
  });
  // A second click sends the same text again.
  assert.deepEqual(await saveTask(conn, "alice", ID(1), 0, t), {
    id: ID(1),
    number: 1,
    unchanged: true,
  });
  const changed = { ...t, title: "Freight invoice audit, Q3" };
  assert.deepEqual(await saveTask(conn, "alice", ID(1), 1, changed), {
    id: ID(1),
    number: 2,
  });
  // Another tab still on version 1.
  assert.deepEqual(
    await saveTask(conn, "alice", ID(1), 1, { ...t, title: "Other tab" }),
    { problem: "This task was saved in another tab as version 2.", head: 2 },
  );
  // Saving anyway, on top of version 2.
  assert.deepEqual(
    await saveTask(conn, "alice", ID(1), 2, { ...t, title: "Other tab" }),
    { id: ID(1), number: 3 },
  );
  const open = await openTask(conn, "alice", ID(1));
  assert.equal(open?.head, 3);
  assert.equal(open?.title, "Other tab");
  assert.equal(open?.version?.number, 3);
  assert.deepEqual(open?.version?.content, { ...t, title: "Other tab" });
  assert.deepEqual(
    open?.versions.map((v) => v.number),
    [3, 2, 1],
  );
  assert.match(open!.version!.createdAt, /^\d{4}-\d\d-\d\dT/);
  const first = await openTask(conn, "alice", ID(1), 1);
  assert.deepEqual(first?.version?.content, t);
  assert.equal((await openTask(conn, "alice", ID(1), 9))?.version, null);
  const [row] = await taskList(conn, "alice");
  assert.equal(row.id, ID(1));
  assert.equal(row.head, 3);
  assert.equal(row.blocking, 0);
  assert.equal(row.warnings, 0);
  assert.equal(row.answers, 0);
  assert.match(row.updatedAt, /^\d{4}-\d\d-\d\dT/);
  // The stored counts are the server's own checks.
  await saveTask(conn, "alice", ID(2), 0, normalize(emptyTask()));
  const empty = (await taskList(conn, "alice")).find((r) => r.id === ID(2))!;
  assert.equal(empty.blocking, instantChecks(normalize(emptyTask())).blocking);
});

test("an account can't see, change or delete another account's task", async () => {
  const { conn } = await fixture();
  const t = normalize(good());
  await saveTask(conn, "alice", ID(1), 0, t);
  assert.equal(await openTask(conn, "bob", ID(1)), null);
  assert.deepEqual(await taskList(conn, "bob"), []);
  assert.deepEqual(await saveTask(conn, "bob", ID(1), 1, t), {
    problem:
      "This task was deleted. Copy anything you want to keep before leaving the page.",
  });
  // A new task can't take an ID that is already used.
  assert.deepEqual(await saveTask(conn, "bob", ID(1), 0, t), {
    problem: "Refresh the page and try again.",
  });
  assert.equal(await deleteTask(conn, "bob", ID(1)), false);
  assert.equal((await openTask(conn, "alice", ID(1)))?.head, 1);
  assert.deepEqual(await taskList(conn, "bob"), []);
});

test("limits: tasks per account, versions per task and writes per day", async () => {
  const { conn, pg } = await fixture();
  const t = normalize(good());
  for (let i = 1; i <= MAX_TASKS; i++)
    assert.ok("id" in (await saveTask(conn, "alice", ID(i), 0, t)));
  assert.deepEqual(await saveTask(conn, "alice", ID(999), 0, t), {
    problem: `You can keep up to ${MAX_TASKS} tasks. Delete one to add another.`,
  });
  assert.ok(await deleteTask(conn, "alice", ID(MAX_TASKS)));
  assert.ok("id" in (await saveTask(conn, "alice", ID(999), 0, t)));
  // Versions: the oldest one without grades makes room.
  for (let n = 2; n <= MAX_VERSIONS; n++)
    await saveTask(conn, "alice", ID(1), n - 1, { ...t, effort: n });
  await saveGrade(conn, "alice", {
    task: ID(1),
    number: 1,
    source: "golden",
    label: "Golden answer",
    answer: null,
    ticks: {},
  });
  assert.deepEqual(
    await saveTask(conn, "alice", ID(1), MAX_VERSIONS, { ...t, effort: 70 }),
    { id: ID(1), number: MAX_VERSIONS + 1 },
  );
  const open = await openTask(conn, "alice", ID(1));
  const kept = open!.versions.map((v) => v.number);
  assert.equal(kept.length, MAX_VERSIONS);
  // Version 1 has a grade, so version 2 went instead.
  assert.ok(kept.includes(1) && !kept.includes(2));
  // Writes per day: the allowance is shared by saves and grades.
  const now = Date.UTC(2027, 0, 5, 12);
  const end = (Math.floor(now / 86_400_000) + 1) * 86_400;
  await pg.query(
    `insert into usage_limits ("key", used) values ($1, $2)
     on conflict ("key") do update set used = excluded.used`,
    ["tasks:" + end + ":alice", DAILY_WRITES - 1],
  );
  assert.ok(
    "id" in
      (await saveTask(conn, "alice", ID(1), 51, { ...t, effort: 71 }, now)),
  );
  const refused = `You can save tasks and grades ${DAILY_WRITES} times a day. Try again tomorrow.`;
  assert.deepEqual(
    await saveTask(conn, "alice", ID(1), 52, { ...t, effort: 72 }, now),
    { problem: refused },
  );
  assert.deepEqual(
    await saveGrade(
      conn,
      "alice",
      {
        task: ID(1),
        number: 52,
        source: "golden",
        label: "Golden answer",
        answer: null,
        ticks: {},
      },
      now,
    ),
    { problem: refused },
  );
  // A refused new task leaves nothing behind.
  await pg.query(`insert into usage_limits ("key", used) values ($1, $2)`, [
    "tasks:" + end + ":carol",
    DAILY_WRITES,
  ]);
  assert.deepEqual(await saveTask(conn, "carol", ID(5000), 0, t, now), {
    problem: refused,
  });
  assert.equal(await openTask(conn, "carol", ID(5000)), null);
  assert.deepEqual(await taskList(conn, "carol"), []);
  // The next day starts again; the old counters are swept once they end.
  const tomorrow = now + 86_400_000;
  assert.ok(
    "id" in
      (await saveTask(
        conn,
        "alice",
        ID(1),
        52,
        { ...t, effort: 72 },
        tomorrow,
      )),
  );
  await sweepTaskCounters(conn, tomorrow);
  const { rows } = await pg.query<{ key: string }>(
    `select "key" from usage_limits where "key" like 'tasks:%'`,
  );
  const second = Math.floor(tomorrow / 1000);
  assert.ok(rows.every((r) => Number(r.key.split(":")[1]) > second));
  assert.ok(rows.some((r) => r.key === "tasks:" + (end + 86_400) + ":alice"));
});

test("a version that can't make room refuses the save", async () => {
  const { conn } = await fixture();
  const t = normalize(good());
  await saveTask(conn, "alice", ID(1), 0, t);
  for (let n = 2; n <= MAX_VERSIONS; n++)
    await saveTask(conn, "alice", ID(1), n - 1, { ...t, effort: n });
  for (let n = 1; n < MAX_VERSIONS; n++)
    await saveGrade(conn, "alice", {
      task: ID(1),
      number: n,
      source: "golden",
      label: "Golden answer",
      answer: null,
      ticks: {},
    });
  // The newest version is never removed, so only it may lack a grade.
  assert.deepEqual(
    await saveTask(conn, "alice", ID(1), MAX_VERSIONS, { ...t, effort: 75 }),
    {
      problem: `This task keeps ${MAX_VERSIONS} versions, and each one has grades. Delete the grades on an old version to save a new one.`,
    },
  );
});

test("grades are scored from the stored rubric and kept per version", async () => {
  const { conn } = await fixture();
  const t = normalize(good());
  await saveTask(conn, "alice", ID(1), 0, t);
  const all = Object.fromEntries(t.criteria.map((x) => [x.id, x.weight > 0]));
  const grade = (ticks: Record<string, boolean>, extra = {}) =>
    saveGrade(conn, "alice", {
      task: ID(1),
      number: 1,
      source: "model",
      label: "A model in its app",
      answer: "The answer.",
      ticks,
      ...extra,
    });
  assert.deepEqual(await grade(all), { score: 1, solved: true });
  const missed = await grade({ ...all, crit0011: false });
  assert.deepEqual(missed, { score: 43 / 48, solved: false });
  assert.deepEqual(await grade({ ...all, made: true }), {
    problem: "The rubric changed. Refresh the page and grade again.",
  });
  assert.deepEqual(
    await saveGrade(conn, "bob", {
      task: ID(1),
      number: 1,
      source: "model",
      label: "x",
      answer: "x",
      ticks: {},
    }),
    { problem: "This version was removed. Refresh the page." },
  );
  assert.deepEqual(await grade(all, { number: 7 }), {
    problem: "This version was removed. Refresh the page.",
  });
  const open = await openTask(conn, "alice", ID(1));
  assert.equal(open!.grades.length, 2);
  const latest = open!.grades.find((g) => !g.solved)!;
  assert.equal(latest.score, Math.floor((43 / 48) * 10000) / 10000);
  assert.equal(open!.grades.find((g) => g.solved)?.score, 1);
  // Every criterion of the rubric is stored.
  assert.deepEqual(
    Object.keys(latest.ticks).sort(),
    t.criteria.map((x) => x.id).sort(),
  );
  assert.equal(latest.ticks.crit0015, false);
  assert.equal(latest.preview, "The answer.");
  assert.equal(open!.versions[0].grades, 2);
  const [row] = await taskList(conn, "alice");
  assert.deepEqual([row.answers, row.beaten], [2, 1]);
  // Golden grades don't count as model answers.
  await grade(all, { source: "golden", label: "Golden answer", answer: null });
  const [again] = await taskList(conn, "alice");
  assert.deepEqual([again.answers, again.beaten], [2, 1]);
  // At most MAX_GRADES per version.
  for (let i = 3; i < MAX_GRADES; i++) await grade(all);
  assert.deepEqual(await grade(all), {
    problem: `A version keeps up to ${MAX_GRADES} grades. Delete one to add another.`,
  });
  // Only the owner deletes a grade.
  assert.equal(await deleteGrade(conn, "bob", latest.id), false);
  assert.equal(await deleteGrade(conn, "alice", latest.id), true);
  assert.equal(await deleteGrade(conn, "alice", latest.id), false);
  // A rubric with no criteria can't be graded.
  await saveTask(conn, "alice", ID(2), 0, { ...t, criteria: [] });
  assert.deepEqual(
    await saveGrade(conn, "alice", {
      task: ID(2),
      number: 1,
      source: "golden",
      label: "Golden answer",
      answer: null,
      ticks: {},
    }),
    { problem: "Add criteria to the rubric first, then grade." },
  );
});

test("deleting a task removes its versions and grades", async () => {
  const { conn, pg } = await fixture();
  const t = normalize(good());
  await saveTask(conn, "alice", ID(1), 0, t);
  await saveTask(conn, "alice", ID(1), 1, { ...t, effort: 4 });
  await saveGrade(conn, "alice", {
    task: ID(1),
    number: 2,
    source: "golden",
    label: "Golden answer",
    answer: null,
    ticks: {},
  });
  assert.ok(await deleteTask(conn, "alice", ID(1)));
  assert.equal(await deleteTask(conn, "alice", ID(1)), false);
  for (const table of ["tasks", "task_versions", "practice_grades"]) {
    const { rows } = await pg.query<{ n: number }>(
      `select count(*)::int as n from ${table}`,
    );
    assert.equal(rows[0].n, 0, table);
  }
});
