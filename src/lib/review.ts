// Review task: free checks of a frozen version of a task. No AI is asked and
// nothing is charged. Checks of the texts run at once. The worker opens the
// files and works the answer out again (db/review-worker.ts).
// No SDK, reader or database imports, so pages can load it.
import { extension, FILE_TYPES, type FileInfo } from "./files";
import { MAX_DELIVERABLE } from "./limits";
import { retailInventory } from "./retail-inventory";
import { readRubric, taskProblem, type TaskText } from "./task";

// What a check found out. Only one that ran to its end can say more than
// "untested".
export type Conclusion = "pass" | "fail" | "review" | "untested";
// If it ran. "unsupported": WorkBench can't check this yet, or not this file.
export type Execution = "waiting" | "done" | "failed" | "unsupported";
// The four conclusions about a task, which are never added up.
export type Part = "ready" | "answer" | "similar" | "hard";
export type Rule = {
  id: string;
  title: string;
  part: Part;
  severity: "critical" | "major" | "minor";
  // Without its evidence, its part has no good conclusion.
  required: boolean;
};
export type Example = [where: string, expected: string, found: string];
export type Found = {
  rule: string;
  // The file it is about, when a rule has one result for each file.
  place?: string;
  execution?: Execution;
  conclusion: Conclusion;
  reason: string;
  suggestion?: string;
  examples?: Example[];
  // Of all examples, when only the first ones are kept.
  count?: number;
};

// What the author says about a task before its review.
export type Spec = {
  // What has to be handed in.
  deliverable: string;
  // A rule set, chosen by hand. "" for none.
  rules: string;
  // Only for a rule set: which file is what, where goods may move from and to,
  // and if the task asks the workbook to pair records again by itself.
  roles: Record<string, string>;
  directions: [string, string][];
  repair: boolean;
  // For each rubric line, the rule that proves it. "": a person judges it.
  proof: string[];
};
export const ruleSets = [retailInventory];
export const ruleSet = (id: string) => ruleSets.find((r) => r.id === id);
export type Frozen = Omit<TaskText, "title"> & {
  spec: Spec;
  files: (FileInfo & { hash: string })[];
};

// "RESERVE > SHELF", one direction in each line. Null if one can't be read.
export function readDirections(text: string) {
  const lines = text.split("\n").filter((line) => line.trim());
  const ways = lines.map((line) =>
    line.split(/\s*(?:->|→|>)\s*|\s+to\s+/i).map((s) => s.trim().toUpperCase()),
  );
  return lines.length <= 20 &&
    ways.every((w) => w.length === 2 && w.every((s) => s && s.length <= 60))
    ? (ways as [string, string][])
    : null;
}
// What the form sent, without anything that doesn't belong to the task. The
// same choices always give the same spec, so they give the same version too.
export function cleanSpec(
  sent: Spec,
  { rubric, files }: { rubric: string; files: FileInfo[] },
): Spec {
  const set = ruleSet(sent.rules);
  const slotOf = (f: FileInfo) =>
    set?.slots.find((s) => s.id === sent.roles[f.name] && s.golden === f.golden)
      ?.id;
  return {
    deliverable: sent.deliverable,
    rules: set?.id ?? "",
    roles: Object.fromEntries(
      files.flatMap((f) => (slotOf(f) ? [[f.name, slotOf(f)!]] : [])),
    ),
    directions: set ? sent.directions : [],
    repair: !!set && sent.repair,
    proof: readRubric(rubric).lines.map((_, i) =>
      set?.rules.some((r) => r.id === sent.proof[i]) ? sent.proof[i] : "",
    ),
  };
}
// Why a review can't start with this spec, or "".
export function specProblem(spec: Spec) {
  const { deliverable, rules, roles } = spec;
  if (JSON.stringify(spec).includes("\\u0000"))
    return "The text has an unreadable character. Type it again without it.";
  if (deliverable.length > MAX_DELIVERABLE)
    return `Say what to hand in with up to ${MAX_DELIVERABLE} characters.`;
  const twice = ruleSet(rules)?.slots.find(
    (s) => Object.values(roles).filter((role) => role === s.id).length > 1,
  );
  return twice ? `Choose only one file as “${twice.name}”.` : "";
}

// The version of each group of checks. A result is only used again for the
// same version and the same input.
const TEXTS = 2;
const FILES = 1;
const rule = (
  id: string,
  title: string,
  severity: Rule["severity"] = "major",
  part: Part = "ready",
): Rule => ({ id, title, severity, part, required: true });
const texts = [
  rule("T-01", "The task, answer and rubric are complete", "critical"),
  rule("T-02", "The task says what to hand in", "critical"),
  rule("T-03", "No unfinished text", "minor"),
  rule("T-04", "The files that the task names are there"),
  rule("R-01", "No rubric line counts twice"),
  rule("R-02", "Rubric lines that you judge yourself", "minor"),
];
const roles = rule("F-02", "Each file has its place in the rule set");
const opens = rule("F-01", "The file opens", "critical");
// Not built yet. They are planned all the same, so nobody takes a gap in the
// evidence for a pass.
const later: [Rule, string][] = [
  [
    rule("Q-01", "The task is clear and complete"),
    "WorkBench can’t judge the wording yet.",
  ],
  [
    rule("P-01", "No private data", "critical"),
    "WorkBench can’t search for private data yet. Look through the texts and files yourself before anyone else or an AI gets them.",
  ],
  [
    rule("S-01", "The files lead to one answer"),
    "WorkBench can’t tell yet if a task has one answer, several or none.",
  ],
  [
    rule("E-01", "The rubric catches known mistakes"),
    "WorkBench can’t try out wrong answers on the rubric yet.",
  ],
  [
    rule("U-01", "Not a copy of another task", "major", "similar"),
    "There is no collection to compare with yet, and WorkBench never searches the internet for this.",
  ],
  [
    rule("D-01", "Hard for AI", "major", "hard"),
    "This needs several tries by each model under the same conditions. WorkBench can’t run such a test yet.",
  ],
];

type Planned = Rule & {
  place: string;
  version: number;
  // Everything its result depends on.
  input: unknown;
  // Known without the worker.
  result?: Found;
};
// Every check of a version, before the first one runs. So a check that never
// gets a result still shows as untested.
export function plan(task: Frozen): Planned[] {
  const set = ruleSet(task.spec.rules);
  const known = checkTexts(task);
  const { directions, repair } = task.spec;
  const used = slotsOf(task).map(({ slot, file }) => [
    slot.id,
    file?.name,
    file?.hash,
  ]);
  const missing = known.find(
    (f) => f.rule === "F-02" && f.conclusion !== "pass",
  );
  return [
    ...[...texts, ...(set ? [roles] : [])].map((r) => ({
      ...{ ...r, place: "", version: TEXTS, input: known },
      result: known.find((f) => f.rule === r.id),
    })),
    ...task.files.map(({ name, hash }) => ({
      ...{ ...opens, place: name, version: FILES, input: [name, hash] },
      result: canOpen(name)
        ? undefined
        : unsupported(
            `WorkBench can’t open ${extension(name).toUpperCase()} files for these checks yet.`,
          ),
    })),
    ...(set?.rules ?? []).map((r) => ({
      ...{ ...r, place: "", version: set!.version },
      input: [set!.id, used, directions, repair],
      result:
        missing &&
        unsupported("It needs every file of the rule set: see F-02."),
    })),
    ...later.map(([r, reason]) => ({
      ...{ ...r, place: "", version: TEXTS, input: null },
      result: unsupported(reason),
    })),
  ];
}
const unsupported = (reason: string): Found => ({
  ...{ rule: "", execution: "unsupported", conclusion: "untested", reason },
});
// Pictures, PDFs and slides have no reader here yet.
const canOpen = (name: string) =>
  !/^(pdf|pptx|png|jpe?g|webp)$/.test(extension(name));
// The files a rule set works with.
export const slotsOf = ({ spec, files }: Pick<Frozen, "spec" | "files">) =>
  (ruleSet(spec.rules)?.slots ?? []).map((slot) => ({
    slot,
    file: files.find(
      (f) => spec.roles[f.name] === slot.id && f.golden === slot.golden,
    ),
  }));

// Case, spaces and the punctuation after a word don't make another line. A
// sign does: "x + y" isn't "x - y".
const same = (text: string) =>
  text
    .toLowerCase()
    .replace(/[.,;:]*(\s+|$)/g, " ")
    .trim();
const TODO =
  /\b(?:TODO|TBD|FIXME|XXX)\b|\?\?\?|[[<](?:insert|add|your)\b[^\]>\n]*[\]>]|lorem ipsum/i;

// The checks that only need the texts.
function checkTexts(task: Frozen): Found[] {
  const { spec, files, prompt, golden, rubric } = task;
  const found = (
    rule: string,
    conclusion: Conclusion,
    reason: string,
    suggestion = "",
    examples: Example[] = [],
  ): Found => ({
    ...{ rule, conclusion, reason, examples, count: examples.length },
    suggestion: conclusion === "pass" ? "" : suggestion,
  });
  const { lines } = readRubric(rubric);
  const problem = taskProblem({ ...task, title: "-" }, true, files);
  const unfinished = Object.entries({ Task: prompt, golden, Rubric: rubric })
    .map(
      ([where, text]): Example => [
        where === "golden" ? "Golden answer" : where,
        "finished text",
        TODO.exec(text)?.[0] ?? "",
      ],
    )
    .filter(([, , place]) => place);
  const spaced = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
  const asked = spaced(prompt);
  const kinds = [...FILE_TYPES].join("|");
  const named = [
    ...asked.matchAll(
      new RegExp(`[^\\s"“”'‘’\`,;:()<>|*?\\\\/]+\\.(?:${kinds})\\b`, "g"),
    ),
  ];
  const known = files.map((f) => spaced(f.name));
  // A name can have spaces, so the words before it count too: a "closing
  // count.csv" isn't the "opening count.csv" the task asks for.
  const absent = named.flatMap(({ 0: name, index }) =>
    known.some(
      (k) => k.length >= name.length && asked.endsWith(k, index + name.length),
    ) || spec.deliverable.toLowerCase().includes(name)
      ? []
      : [name],
  );
  const twice = lines.filter(
    (l, i) => lines.findIndex((x) => same(x.text) === same(l.text)) < i,
  );
  const own = lines.filter((_, i) => !spec.proof[i]);
  const gaps = slotsOf(task).filter(({ file }) => !file);
  return [
    found(
      "T-01",
      problem ? "fail" : "pass",
      problem || "The task, the golden answer and the rubric are there.",
      "Complete the task above, save it and review it again.",
    ),
    found(
      "T-02",
      spec.deliverable ? "pass" : "fail",
      spec.deliverable
        ? `To hand in: ${spec.deliverable}`
        : "Nobody can tell what has to be handed in.",
      "Say what the finished work is, such as “an Excel workbook with one row per order”.",
    ),
    found(
      "T-03",
      unfinished.length ? "review" : "pass",
      unfinished.length
        ? "Some text looks unfinished."
        : "No placeholders such as TODO or [insert …].",
      "Finish these places.",
      unfinished,
    ),
    found(
      "T-04",
      absent.length ? "review" : "pass",
      absent.length
        ? "The task names files that it doesn’t have."
        : named.length
          ? "Every file that the task names is there."
          : "The task names no files.",
      "Add the file, or correct its name in the task.",
      [...new Set(absent)].map((name) => [
        "Task",
        "a file called " + name,
        "no such file",
      ]),
    ),
    found(
      "R-01",
      twice.length ? "fail" : "pass",
      twice.length
        ? "The same line is there more than once, so it counts more than once."
        : `${lines.length} different lines.`,
      "Keep one of them.",
      twice.map((l) => ["Rubric", "each line once", l.text]),
    ),
    found(
      "R-02",
      own.length ? "review" : "pass",
      own.length
        ? `No program checks ${own.length} of ${lines.length} rubric lines. An AI’s grade shows an opinion, not proof.`
        : "Each rubric line has a check that proves it.",
      "Compare each of these lines with your golden answer yourself. Then write down how you did it and accept.",
      own.map((l) => ["Rubric", "evidence from a person", l.text]),
    ),
    ...(ruleSet(spec.rules)
      ? [
          found(
            "F-02",
            gaps.length ? "fail" : "pass",
            gaps.length
              ? "The rule set can’t run without these files."
              : "Every file that the rule set needs is chosen.",
            "Choose a file for each of them. Only the golden workbook comes from your golden files.",
            gaps.map(({ slot }) => [
              slot.name,
              slot.golden ? "a golden file" : "an input file",
              "none",
            ]),
          ),
        ]
      : []),
  ];
}

// What is kept of a result: the first examples, and no text that is endless or
// that the database can't store. A file can contain anything.
const MAX_EXAMPLES = 10;
export function kept({ examples = [], ...f }: Found) {
  const clip = (text: string, most: number) =>
    (text.length > most ? text.slice(0, most - 1) + "…" : text)
      .toWellFormed()
      .replaceAll("\0", "");
  return {
    execution: f.execution ?? ("done" as const),
    conclusion: f.conclusion,
    reason: clip(f.reason, 600),
    suggestion: clip(f.suggestion ?? "", 600),
    examples: examples
      .slice(0, MAX_EXAMPLES)
      .map((e) => e.map((text) => clip(text, 200)) as Example),
    count: f.count ?? examples.length,
  };
}

// One planned check with what it found, as it is saved.
export type Finding = Rule & {
  place: string;
  version: number;
  execution: Execution;
  conclusion: Conclusion;
  reason: string;
  suggestion: string;
  examples: Example[];
  count: number;
  acceptedAt: string | null;
  acceptedNote: string | null;
};
export type State = Conclusion | "checking" | "accepted";
export const states: Record<State, string> = {
  checking: "Checking",
  fail: "Fail",
  untested: "Untested",
  review: "Needs review",
  accepted: "Accepted by you",
  pass: "Pass",
};
export const stateOf = (f: Finding): State =>
  f.execution === "waiting"
    ? "checking"
    : f.acceptedAt
      ? "accepted"
      : f.conclusion;
// What several findings add up to: the first of these that any of them has.
// Missing evidence never adds up to a pass, and an accepted finding is no pass
// either.
export function conclude(findings: Finding[]): State {
  const has = (state: State) =>
    findings.some(
      (f) => stateOf(f) === state && (f.required || state !== "untested"),
    );
  const order = ["checking", "fail", "untested", "review", "accepted"] as const;
  return findings.length ? (order.find(has) ?? "pass") : "untested";
}
// Only an open question that isn't critical. Never a failed check, and never
// one without a result.
export const canAccept = (f: Finding) =>
  stateOf(f) === "review" && f.severity !== "critical";
// "?revision=2". No version has the number -1.
export const revisionNumber = (value: string) =>
  /^[1-9]\d{0,3}$/.test(value) ? Number(value) : -1;
