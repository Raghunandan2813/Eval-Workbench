// The instant checks, A1–A8: rules that need no model. They run in the
// editor as the expert types and again on the server when a version is
// saved. Each issue says where it is and what to do. "block" must be fixed
// before a task is ready; "warn" is worth a look and may be fine.
import {
  RULES,
  SECTORS,
  occupationGroup,
  type Rules,
  type TaskContent,
} from "./task";

export type Level = "block" | "warn";
export type Issue = {
  level: Level;
  where: string;
  text: string;
  // The editor field to open: "prompt", "criterion-<id>" and so on.
  field?: string;
};
export type CheckId = "A1" | "A2" | "A3" | "A4" | "A5" | "A6" | "A7" | "A8";
export type Check = {
  id: CheckId;
  name: string;
  status: "pass" | Level;
  issues: Issue[];
  // A6 only: how strongly the prompt reads as generated, 0 (best) to 100.
  score?: number;
};
// A8: each ask's part of the positive points. ask is null for criteria
// that don't belong to one ask.
export type Share = {
  ask: string | null;
  label: string;
  points: number;
  share: number;
  criteria: number;
};
export type Report = {
  checks: Check[];
  blocking: number;
  warnings: number;
  shares: Share[];
};

export const CHECK_NAMES: Record<CheckId, string> = {
  A1: "Form complete",
  A2: "Prompt size",
  A3: "One deliverable",
  A4: "No missing files",
  A5: "Clean text",
  A6: "Reads as written by a person",
  A7: "Rubric mechanics",
  A8: "Weight balance",
};

const num = (x: number) => x.toLocaleString("en-US");
const count = (k: number, one: string, many = one + "s") =>
  num(k) + " " + (k === 1 ? one : many);
export function quote(s: string, max = 60) {
  const t = s.replace(/\s+/g, " ").trim();
  return '"' + (t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t) + '"';
}
const first = (re: RegExp, s: string) => re.exec(s)?.[0];

// Blocks separated by a blank line. A prompt without blank lines counts
// each line as a paragraph, as people often press Enter only once.
export function paragraphs(text: string) {
  const blocks = text.split(/\n\s*\n/);
  return (blocks.length > 1 ? blocks : text.split("\n"))
    .map((s) => s.trim())
    .filter(Boolean);
}
// Close enough for counting: a sentence ends at . ! or ? before a capital
// letter or a digit, or at a line break.
export function sentences(text: string) {
  return text
    .split(/\n+|(?<=[.!?]["”')\]]?)\s+(?=["“(]?[\p{Lu}\p{N}])/u)
    .map((s) => s.trim())
    .filter((s) => /\p{L}/u.test(s));
}

// A1: every form field the later checks and reviewers rely on.
function form(t: TaskContent, r: Rules): Issue[] {
  const issues: Issue[] = [];
  const need = (ok: boolean, where: string, field: string, text: string) => {
    if (!ok) issues.push({ level: "block", where, field, text });
  };
  need(t.title.length >= 3, "Title", "title", "Give the task a short title.");
  need(
    SECTORS.includes(t.sector),
    "Sector",
    "sector",
    "Choose the sector the work belongs to.",
  );
  need(
    !!occupationGroup(t.occupation),
    "Occupation",
    "occupation",
    "Enter the occupation's O*NET-SOC code, such as 13-2011.00.",
  );
  need(
    t.occupationTitle.length >= 3,
    "Occupation",
    "occupationTitle",
    "Enter the occupation's title, such as Accountants and Auditors.",
  );
  for (const [list, where, field] of [
    [t.tasks, "Tasks", "tasks"],
    [t.skills, "Skills", "skills"],
  ] as const)
    need(
      list.length >= 1 && list.length <= r.lines,
      where,
      field,
      `List 1–${r.lines} ${field} of this occupation that the work uses, one per line.` +
        (list.length ? ` You have ${num(list.length)}.` : ""),
    );
  const [low, high] = r.effort;
  need(
    t.effort >= low && t.effort <= high,
    "Effort",
    "effort",
    `Estimate the hours an expert would need, from ${low} to ${high}.`,
  );
  need(
    t.asks.some((a) => a.text),
    "Asks",
    "asks",
    "List what the prompt asks for, one item per line, so the rubric can be checked against it.",
  );
  need(
    t.golden.length > 0,
    "Golden answer",
    "golden",
    "Write the golden answer: the answer you would accept as perfect.",
  );
  return issues;
}

// A2: the prompt's length blocks; its shape only warns.
function size(t: TaskContent, r: Rules): Issue[] {
  const [low, high] = r.promptChars;
  const length = t.prompt.length;
  const where = "Prompt",
    field = "prompt";
  if (!length)
    return [{ level: "block", where, field, text: "Write the prompt." }];
  const issues: Issue[] = [];
  if (length < low || length > high)
    issues.push({
      level: "block",
      where,
      field,
      text: `The prompt has ${num(length)} characters. Write ${num(low)}–${num(high)}.`,
    });
  const [few, many] = r.paragraphs;
  const p = paragraphs(t.prompt).length;
  if (p < few || p > many)
    issues.push({
      level: "warn",
      where,
      field,
      text: `The prompt has ${count(p, "paragraph")}. Most clear prompts use ${few}–${many}: the situation, the facts, then the one thing to deliver.`,
    });
  return issues;
}

// A3: text tasks have one answer, written in the reply. Asking for a file
// blocks; a second output only warns, since the wording can be innocent.
const FILE_ANSWER =
  /\b(?:prepare|create|build|produce|make|deliver|send|submit|draft|write|return|provide|put together|export|save)(?:\s+(?:me|us|them|him|her))?\s+(?:an?|one)\s+(?:[\w-]+\s+){0,3}?(?:spreadsheet|workbook|xlsx|excel (?:file|workbook|sheet)|word (?:file|document)|docx|pdf|slide deck|powerpoint|pptx|csv file|zip file)\b/i;
const SECOND_ANSWER = [
  /\b(?:also|additionally|separately|as well)\b[^.?!\n]{0,40}?\b(?:need|want|like|prepare|draft|write|create|send|produce|provide|build|make|put together)(?:\s+(?:me|us|them))?\s+(?:an?|another|a second|a separate|one more)\s+(?:[\w-]+\s+){0,3}?(?:memo|email|e-mail|letter|report|summary|spreadsheet|workbook|deck|presentation|brief|plan|proposal|document|chart|script|policy|checklist|post|message|file)\b/i,
  /\b(?:two|three|both)\s+(?:separate\s+)?(?:memos|emails|letters|reports|documents|files|decks|spreadsheets|deliverables|outputs)\b/i,
];
function deliverable(t: TaskContent): Issue[] {
  const where = "Prompt",
    field = "prompt";
  const issues: Issue[] = [];
  const file = first(FILE_ANSWER, t.prompt);
  if (file)
    issues.push({
      level: "block",
      where,
      field,
      text: `${quote(file)} asks for a file. V2.0 grades text answers, so ask for the answer in the reply, such as a memo or a table.`,
    });
  for (const re of SECOND_ANSWER) {
    const second = first(re, t.prompt);
    if (second)
      issues.push({
        level: "warn",
        where,
        field,
        text: `${quote(second)} may ask for a second output. A task should have one deliverable.`,
      });
  }
  return issues;
}

// A4: text tasks have no input files, so a prompt that names one or
// mentions an attachment points at something no model will see.
const FILE_NAME =
  /(?<![\w.-])[\w()-]+\.(?:xlsx|xlsm|xls|csv|tsv|docx|docm|doc|pdf|pptx|ppt|txt|json|xml|ya?ml|md|zip|png|jpe?g|gif)\b/i;
const FILE_NOUNS =
  "file|files|document|documents|spreadsheet|workbook|sheet|pdf|report|invoice|invoices|contract|data|dataset|table|log|statement|statements|deck|slides|image|images|photo|photos|screenshot";
const ATTACHED = [
  new RegExp(
    `\\b(?:attached|enclosed)\\b(?:\\s+[\\w-]+){0,3}?\\s+(?:${FILE_NOUNS})\\b`,
    "i",
  ),
  new RegExp(
    `\\b(?:${FILE_NOUNS})\\s+(?:(?:is|are)\\s+)?(?:attached|enclosed)\\b`,
    "i",
  ),
  /\battachments?\b/i,
  /\b(?:i|we)(?:'ve|’ve| have|'m|’m| am)?\s+(?:attached|attaching|enclosed|enclosing|uploaded)\b/i,
];
function files(t: TaskContent): Issue[] {
  const where = "Prompt",
    field = "prompt";
  const issues: Issue[] = [];
  const name = first(FILE_NAME, t.prompt);
  if (name)
    issues.push({
      level: "block",
      where,
      field,
      text: `The prompt names ${quote(name)}, but text tasks have no files. Put the facts the answer needs in the prompt itself.`,
    });
  const attached = ATTACHED.map((re) => first(re, t.prompt)).find(Boolean);
  if (attached)
    issues.push({
      level: "block",
      where,
      field,
      text: `${quote(attached)} refers to a file, but text tasks have no files. Put its facts in the prompt itself.`,
    });
  return issues;
}

// A5: text that would embarrass a task in review.
const HIDDEN =
  /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const EMAIL = /[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g;
// Reserved for examples, so they can never reach a real person.
const SAFE_DOMAIN =
  /(?:^|\.)example\.(?:com|org|net)$|\.(?:example|test|invalid|localhost)$/i;
// A full stop or comma after a number ends it, unless a digit follows.
const PHONE = [
  /(?<![\w.])(?:\(\d{3}\)\s?|\d{3}[-.\s])\d{3}[-.\s]\d{4}(?!\w|[.,]\d)/,
  /(?<![\w.])\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,3}(?!\w|[.,]\d)/,
];
const PLACEHOLDER = [
  /\[(?:insert|add|enter|your|name|date|company|client|todo|tbd|placeholder)\b[^\]\n]{0,40}\]/i,
  /\{\{[^}\n]{0,40}\}\}/,
  /<(?:insert|your|name|date|placeholder)\b[^>\n]{0,40}>/i,
  /\b(?:TODO|TBD|FIXME|XXX)\b/,
  /\blorem ipsum\b/i,
];
const REPEATED = /(?<![\p{L}\p{N}])(\p{L}+)\s+\1(?![\p{L}\p{N}])/giu;
const FINE_TWICE = new Set(["that", "had", "is", "ha", "no", "bye"]);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function textFields(t: TaskContent) {
  return [
    ["Title", "title", t.title],
    ["Prompt", "prompt", t.prompt],
    ...t.asks.map((a, i) => [`Ask ${i + 1}`, "ask-" + a.id, a.text]),
    ["Golden answer", "golden", t.golden],
    ...t.criteria.map((c, i) => [
      `Criterion ${i + 1}`,
      "criterion-" + c.id,
      c.text,
    ]),
  ] as [string, string, string][];
}

function cleanText(t: TaskContent, r: Rules): Issue[] {
  const banned = r.banned
    .map((w) => w.trim())
    .filter(Boolean)
    .map((w) => ({
      word: w,
      re: new RegExp(`(?<![\\p{L}\\p{N}])${escape(w)}(?![\\p{L}\\p{N}])`, "iu"),
    }));
  const issues: Issue[] = [];
  for (const [where, field, text] of textFields(t)) {
    if (!text) continue;
    const add = (level: Level, message: string) =>
      issues.push({ level, where, field, text: message });
    for (const { word, re } of banned)
      if (re.test(text))
        add("block", `Remove "${word}": it is on the list of words to avoid.`);
    const hidden = text.match(HIDDEN)?.length ?? 0;
    if (hidden)
      add(
        "warn",
        `Remove ${count(hidden, "hidden character")}, such as zero-width spaces or direction marks. They can hide text from reviewers.`,
      );
    for (const [address, domain] of text.matchAll(EMAIL))
      if (!SAFE_DOMAIN.test(domain)) {
        add(
          "warn",
          `Remove the email address ${quote(address)}. Name a role instead, such as "the finance lead".`,
        );
        break;
      }
    const phone = PHONE.map((re) => first(re, text)).find(Boolean);
    if (phone) add("warn", `Remove the phone number ${quote(phone)}.`);
    const blank = PLACEHOLDER.map((re) => first(re, text)).find(Boolean);
    if (blank)
      add("warn", `Fill in or remove the placeholder ${quote(blank)}.`);
    for (const [pair, word] of text.matchAll(REPEATED))
      if (!FINE_TWICE.has(word.toLowerCase())) {
        add("warn", `Check the repeated word ${quote(pair)}.`);
        break;
      }
  }
  return issues;
}

// A6: phrasing that models use far more than people do. Each kind found
// adds to the score; the score only warns, since people write these too.
const TEMPLATE = [
  /\byour task is to\b/i,
  /\bin this task\b/i,
  /\bthe goal of this task\b/i,
  /^\s*you are an? [\p{L}-]+/imu,
  /\bact as an?\b/i,
  /\bimagine (?:that )?you are\b/i,
  /\bas an ai\b/i,
];
const DIRECTIVE = [
  /\bmake sure (?:to|that|you)\b/i,
  /\bensure that\b/i,
  /\bit(?:'|’)?s important to note\b|\bit is important to note\b/i,
  /\bplease provide\b/i,
];
const OVERUSED = [
  /\bdelve\b/i,
  /\btapestry\b/i,
  /\btestament to\b/i,
  /\bin today(?:'|’)s fast-paced\b/i,
  /\bin the realm of\b/i,
  /\ba myriad of\b/i,
  /\bnavigat(?:e|ing) the complexities\b/i,
  /\bever-evolving\b/i,
  /\bembark on\b/i,
];
function tells(t: TaskContent): { issues: Issue[]; score: number } {
  const where = "Prompt",
    field = "prompt";
  const issues: Issue[] = [];
  let score = 0;
  const add = (points: number, text: string) => {
    score += points;
    issues.push({ level: "warn", where, field, text });
  };
  const found = (list: RegExp[]) =>
    list.map((re) => first(re, t.prompt)).filter((m): m is string => !!m);
  for (const m of found(TEMPLATE).slice(0, 2))
    add(
      20,
      `${quote(m)} reads like a template. Say what you need in your own words.`,
    );
  for (const m of found(DIRECTIVE).slice(0, 2))
    add(
      10,
      `${quote(m)} tells the model how to behave. Describe the result you need instead.`,
    );
  for (const m of found(OVERUSED).slice(0, 3))
    add(10, `${quote(m)} is a phrase models overuse.`);
  const steps =
    t.prompt.match(/^\s*(?:step\s*\d+\b|\d+[.)]\s)/gim)?.length ?? 0;
  if (steps >= 2)
    add(
      25,
      "Numbered steps tell the model how to work. Describe the situation and the result you need instead.",
    );
  const bullets = t.prompt.match(/^\s*[-*•]\s/gm)?.length ?? 0;
  if (bullets >= 3)
    add(
      15,
      "A list of points to cover turns the task into a checklist. Write the facts in sentences, as you would to a colleague.",
    );
  const list = sentences(t.prompt);
  const openers = list.map((s) => s.match(/\p{L}+/u)?.[0].toLowerCase() ?? "");
  for (let i = 2; i < openers.length; i++)
    if (
      openers[i] &&
      openers[i] === openers[i - 1] &&
      openers[i] === openers[i - 2]
    ) {
      add(
        15,
        `Several sentences in a row start with "${list[i].match(/\p{L}+/u)?.[0]}". Vary how they begin.`,
      );
      break;
    }
  const lengths = list.map((s) => s.split(/\s+/).length).filter((n) => n >= 3);
  if (lengths.length >= 8) {
    const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length;
    const spread = Math.sqrt(
      lengths.reduce((a, b) => a + (b - mean) ** 2, 0) / lengths.length,
    );
    if (spread / mean < 0.25)
      add(
        15,
        "Most sentences are about the same length, which reads as generated. Mix short and long ones.",
      );
  }
  const dashes = t.prompt.match(/—/g)?.length ?? 0;
  if (dashes >= 4 && dashes * 400 >= t.prompt.length)
    add(
      10,
      `The prompt has ${num(dashes)} long dashes (—). Models use them far more than people do.`,
    );
  return { issues, score: Math.min(100, score) };
}

// A7: the rubric's counts, weights and wording.
const STOP = new Set(
  (
    "a an and are as at be by for from has have in into is it its of on or that the their this to was were will with which who than then there these those each every all any both not no nor but if when while also only more most such per via " +
    "answer response memo report model states state stated mentions mention includes include included correctly clearly identifies identify identified provides provide explains explain lists list notes note says shows show uses use gives give"
  ).split(" "),
);
function terms(s: string) {
  const words =
    s.toLowerCase().match(/[\p{L}\p{N}](?:[\p{L}\p{N}.,'-]*[\p{L}\p{N}])?/gu) ??
    [];
  return new Set(words.filter((w) => w.length > 2 && !STOP.has(w)));
}
function overlap(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}
const POINTS =
  /(?:^|[\s([])[+−-]?\d+(?:\.\d+)?\s*(?:pts?|points?|marks?)\b|^\s*[([][+−-]?\d+[)\]]|\bworth\s+[+−-]?\d+/i;
const SCORING =
  /\b(?:penali[sz]e[sd]?|deduct|award|give (?:full |partial )?(?:credit|points|marks)|full marks|partial credit)\b/i;
const COST =
  /\b(?:so|because|which|since|therefore|thus|leads? to|leading to|caus(?:es|ing)|results? in|resulting in|mean(?:s|ing)|making|risks?|could|would)\b/i;
const BUNDLED =
  /;|\bas well as\b|\band also\b|\bin addition\b|\bboth\b.{1,80}\band\b/i;
const FIGURE =
  /(?<![\p{L}\p{N}_-])[$€£]?\d[\d,]*(?:\.\d+)?%?(?![\p{L}\p{N}_-])/gu;
const POSITION =
  /\b(?:column|row|cell|line|page|slide|sheet|tab|paragraph|bullet|section)\s+(?:[A-Z]{1,3}\d{0,5}|\d{1,4})\b|\b(?:first|second|third|last|opening|final|top|bottom)\s+(?:paragraph|sentence|line|bullet|row|section)\b/i;

function mechanics(t: TaskContent, r: Rules): Issue[] {
  const [low, high] = r.criteria;
  const list = t.criteria;
  const issues: Issue[] = [];
  const block = (where: string, field: string, text: string) =>
    issues.push({ level: "block", where, field, text });
  const warn = (where: string, field: string, text: string) =>
    issues.push({ level: "warn", where, field, text });
  if (list.length < low || list.length > high)
    block(
      "Rubric",
      "criteria",
      list.length
        ? `The rubric has ${count(list.length, "criterion", "criteria")}. Write ${low}–${high}.`
        : `Add ${low}–${high} criteria: what a perfect answer must get right, and the serious mistakes it must avoid.`,
    );
  if (!list.length) return issues;
  const sets = list.map((c) => terms(c.text));
  let positive = 0,
    style = 0,
    styleCount = 0;
  for (const [i, c] of list.entries()) {
    const where = `Criterion ${i + 1}`,
      field = "criterion-" + c.id;
    if (c.weight > 0) positive += c.weight;
    if (c.aspect === "style") {
      styleCount++;
      if (c.weight > 0) style += c.weight;
    }
    if (!c.text) {
      block(where, field, "Write what the answer must do or must not do.");
      continue;
    }
    if (c.text.length > r.criterionChars)
      block(
        where,
        field,
        `It has ${num(c.text.length)} characters. Keep each criterion under ${num(r.criterionChars)}.`,
      );
    if (POINTS.test(c.text))
      warn(
        where,
        field,
        "Remove the points from the text. The weight already holds them.",
      );
    if (SCORING.test(c.text))
      warn(
        where,
        field,
        "Say what the answer does, not how to score it. The weight does the scoring.",
      );
    if (c.weight < 0 && !COST.test(c.text))
      warn(
        where,
        field,
        'Say what this mistake costs, such as "…, so the refund is too low".',
      );
    if (BUNDLED.test(c.text) || sentences(c.text).length > 1)
      warn(
        where,
        field,
        "It checks more than one thing. Split it, so each part can pass or fail alone.",
      );
    const figures = c.text.match(FIGURE)?.length ?? 0;
    if (figures >= 3)
      warn(
        where,
        field,
        `It checks ${num(figures)} figures at once. Give each figure its own criterion.`,
      );
    const position = first(POSITION, c.text);
    if (position)
      warn(
        where,
        field,
        `Grade what the answer says, not where it says it (${quote(position)}).`,
      );
  }
  const negatives = list.filter((c) => c.weight < 0).length;
  if (negatives < r.negatives)
    warn(
      "Rubric",
      "criteria",
      `Add at least ${r.negatives} negative criteria: serious mistakes an answer could make, and what each costs.`,
    );
  if (styleCount * 2 > list.length)
    warn(
      "Rubric",
      "criteria",
      `${num(styleCount)} of ${num(list.length)} criteria are about style. Keep it to half or fewer.`,
    );
  else if (positive && style * 4 > positive)
    warn(
      "Rubric",
      "criteria",
      `Style criteria are worth ${Math.round((style / positive) * 100)}% of the points. Keep them under 25%, so content decides the score.`,
    );
  // Every pair is compared, at most 50 × 49 ÷ 2 of them.
  let pairs = 0;
  for (let i = 0; i < list.length && pairs < 10; i++)
    for (let k = i + 1; k < list.length && pairs < 10; k++)
      if (overlap(sets[i], sets[k]) > 0.33) {
        pairs++;
        warn(
          `Criteria ${i + 1} and ${k + 1}`,
          "criterion-" + list[k].id,
          "They overlap a lot. Merge them, or make each one check a different thing.",
        );
      }
  return issues;
}

// A8: if an answer can skip an ask and keep 90% of the points, the rubric
// doesn't really test it.
export function shares(t: TaskContent): Share[] {
  const positive = t.criteria.filter((c) => c.weight > 0);
  const total = positive.reduce((sum, c) => sum + c.weight, 0);
  if (!total) return [];
  const asks = t.asks.filter((a) => a.text);
  const part = (ask: string | null, label: string): Share => {
    const mine = positive.filter((c) => c.ask === ask);
    const points = mine.reduce((sum, c) => sum + c.weight, 0);
    return { ask, label, points, share: points / total, criteria: mine.length };
  };
  const list = asks.map((a, i) => part(a.id, `Ask ${i + 1}`));
  const general = part(null, "General");
  return general.criteria ? [...list, general] : list;
}
function balance(t: TaskContent, list: Share[]): Issue[] {
  if (!list.length) return [];
  const issues: Issue[] = [];
  for (const s of list) {
    if (s.ask === null) continue;
    const where = s.label,
      field = "ask-" + s.ask;
    if (!s.criteria)
      issues.push({
        level: "warn",
        where,
        field,
        text: "No criterion checks this ask, so an answer could skip it.",
      });
    else if (s.share < 0.1) {
      const pct = Math.round(s.share * 100);
      issues.push({
        level: "warn",
        where,
        field,
        text: `It is worth ${pct}% of the points. An answer could skip it and still score ${100 - pct}%.`,
      });
    }
  }
  return issues;
}

export function instantChecks(t: TaskContent, r: Rules = RULES): Report {
  const tell = tells(t);
  const parts = shares(t);
  const found: [CheckId, Issue[], number?][] = [
    ["A1", form(t, r)],
    ["A2", size(t, r)],
    ["A3", deliverable(t)],
    ["A4", files(t)],
    ["A5", cleanText(t, r)],
    ["A6", tell.issues, tell.score],
    ["A7", mechanics(t, r)],
    ["A8", balance(t, parts)],
  ];
  let blocking = 0,
    warnings = 0;
  const checks = found.map(([id, issues, score]): Check => {
    const blocks = issues.filter((i) => i.level === "block").length;
    blocking += blocks;
    warnings += issues.length - blocks;
    return {
      id,
      name: CHECK_NAMES[id],
      status: blocks ? "block" : issues.length ? "warn" : "pass",
      issues,
      ...(score === undefined ? {} : { score }),
    };
  });
  return { checks, blocking, warnings, shares: parts };
}
