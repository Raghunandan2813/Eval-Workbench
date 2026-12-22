// A linear-time regular expression engine for answer patterns.
//
// JavaScript's RegExp backtracks and can take exponential time on patterns
// such as (a+)+$, so one uploaded row could stall the server. This engine
// follows every possible match at the same time (Thompson's construction).
// Its work grows with text length × pattern size and never backtracks.
// Matching ignores case and searches anywhere in the text, like /pattern/is.

export class PatternError extends Error {}
// Thrown when a shared work budget runs out.
export class WorkLimit extends Error {}
export type Budget = { left: number };

export const MAX_STATES = 5000;
export const MAX_REPEAT = 1000;
const MAX_DEPTH = 100;

type Test = (c: number) => boolean;
type Node =
  // A literal code point (cp >= 0), or a class with a test (cp = -1).
  | { kind: "char"; cp: number; test: Test | null; negated: boolean }
  | { kind: "assert"; type: number }
  | { kind: "seq"; items: Node[] }
  | { kind: "alt"; items: Node[] }
  | { kind: "repeat"; item: Node; min: number; max: number };

const CHAR = 0,
  SPLIT = 1,
  ASSERT = 2,
  MATCH = 3;
const START = 0,
  END = 1,
  WORD = 2,
  NOT_WORD = 3;

const isDigit: Test = (c) => c >= 48 && c <= 57;
const isWord: Test = (c) =>
  (c >= 48 && c <= 57) ||
  (c >= 65 && c <= 90) ||
  (c >= 97 && c <= 122) ||
  c === 95;
const isSpace: Test = (c) =>
  c === 32 ||
  (c >= 9 && c <= 13) ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000 ||
  c === 0xfeff;
const any: Test = () => true;
const not =
  (t: Test): Test =>
  (c) =>
    !t(c);

const notDigit = not(isDigit),
  notWord = not(isWord),
  notSpace = not(isSpace);

// Parser state. Parsing is synchronous, so two calls never overlap.
// Plain functions instead of closures keep compiling cheap when a
// dataset has thousands of different patterns.
let p: string[] = [],
  i = 0,
  depth = 0;

function parse(source: string): Node {
  p = Array.from(source);
  i = 0;
  depth = 0;
  const root = alternation();
  if (i < p.length) fail("Unmatched )");
  return root;
}
function fail(message: string): never {
  throw new PatternError(message);
}
// A literal keeps its code point, so matching it needs no function call.
const literal = (cp: number): Node => ({
  kind: "char",
  cp,
  test: null,
  negated: false,
});
const charTest = (test: Test, negated = false): Node => ({
  kind: "char",
  cp: -1,
  test,
  negated,
});
const isDigitChar = (s: string | undefined) => !!s && s >= "0" && s <= "9";
const HEX = /^[0-9a-fA-F]*$/;

function alternation(): Node {
  const items = [sequence()];
  while (p[i] === "|") {
    i++;
    items.push(sequence());
  }
  return items.length === 1 ? items[0] : { kind: "alt", items };
}
function sequence(): Node {
  const items: Node[] = [];
  while (i < p.length && p[i] !== "|" && p[i] !== ")") items.push(quantified());
  return items.length === 1 ? items[0] : { kind: "seq", items };
}
// {n}, {n,} or {n,m} at position i, without consuming it.
function braces() {
  let j = i + 1,
    a = "",
    b = "",
    comma = false;
  while (isDigitChar(p[j])) a += p[j++];
  if (!a) return null;
  if (p[j] === ",") {
    comma = true;
    j++;
    while (isDigitChar(p[j])) b += p[j++];
  }
  if (p[j] !== "}") return null;
  const min = Number(a);
  return { min, max: comma ? (b ? Number(b) : Infinity) : min, end: j + 1 };
}
function quantifier() {
  const c = p[i];
  if (c === "*" || c === "+" || c === "?") {
    i++;
    return { min: c === "+" ? 1 : 0, max: c === "?" ? 1 : Infinity };
  }
  const b = c === "{" ? braces() : null;
  if (!b) return null;
  if (b.min > b.max) fail("Numbers out of order in a {} quantifier");
  if (b.min > MAX_REPEAT || (b.max !== Infinity && b.max > MAX_REPEAT))
    fail(`Repeat counts can be at most ${MAX_REPEAT}`);
  i = b.end;
  return b;
}
const quantifierAhead = () =>
  p[i] === "*" || p[i] === "+" || p[i] === "?" || (p[i] === "{" && !!braces());
function quantified(): Node {
  const node = atom();
  const q = quantifier();
  if (!q) return node;
  if (node.kind === "assert") fail("Nothing to repeat");
  // A lazy quantifier gives the same yes/no answer.
  if (p[i] === "?") i++;
  if (quantifierAhead()) fail("Nothing to repeat");
  return { kind: "repeat", item: node, min: q.min, max: q.max };
}
function atom(): Node {
  const c = p[i];
  if (c === "(") {
    if (++depth > MAX_DEPTH) fail("Too many nested groups");
    i++;
    if (p[i] === "?") {
      if (p[i + 1] !== ":")
        fail("Lookarounds and named groups aren't supported");
      i += 2;
    }
    const inner = alternation();
    if (p[i] !== ")") fail("Missing )");
    i++;
    depth--;
    // Wrap the group so a quantifier applies to all of it.
    return { kind: "seq", items: [inner] };
  }
  if (c === "[") return charClass();
  if (c === ".") {
    i++;
    return charTest(any);
  }
  if (c === "^" || c === "$") {
    i++;
    return { kind: "assert", type: c === "^" ? START : END };
  }
  if (c === "\\") return escape();
  if (c === "*" || c === "+" || c === "?" || (c === "{" && braces()))
    fail("Nothing to repeat");
  i++;
  return literal(c.codePointAt(0)!);
}
function hex(n: number) {
  const digits = p.slice(i, i + n).join("");
  if (digits.length !== n || !HEX.test(digits)) fail("Invalid escape");
  i += n;
  return parseInt(digits, 16);
}
// The character after a backslash, outside class escapes.
function escapedChar(c: string): number {
  switch (c) {
    case "n":
      return 10;
    case "r":
      return 13;
    case "t":
      return 9;
    case "f":
      return 12;
    case "v":
      return 11;
    case "0":
      if (isDigitChar(p[i])) fail("Backreferences aren't supported");
      return 0;
    case "x":
      return hex(2);
    case "u":
      return hex(4);
    case "c":
      return fail("Control character escapes aren't supported");
    case "p":
    case "P":
      return fail("Unicode property escapes aren't supported");
    case "k":
      return fail("Backreferences aren't supported");
  }
  if (c >= "1" && c <= "9") fail("Backreferences aren't supported");
  // An identity escape such as \. \( \\ or \/.
  return c.codePointAt(0)!;
}
function classEscape(c: string): Test | null {
  switch (c) {
    case "d":
      return isDigit;
    case "D":
      return notDigit;
    case "w":
      return isWord;
    case "W":
      return notWord;
    case "s":
      return isSpace;
    case "S":
      return notSpace;
  }
  return null;
}
function escape(): Node {
  i++;
  if (i >= p.length) fail("\\ at end of pattern");
  const c = p[i++];
  const test = classEscape(c);
  if (test) return charTest(test);
  if (c === "b" || c === "B")
    return { kind: "assert", type: c === "b" ? WORD : NOT_WORD };
  return literal(escapedChar(c));
}
function classAtom(): number | Test {
  const c = p[i++];
  if (c !== "\\") return c.codePointAt(0)!;
  if (i >= p.length) fail("\\ at end of pattern");
  const e = p[i++];
  // Inside a class, \b is a backspace.
  if (e === "b") return 8;
  return classEscape(e) ?? escapedChar(e);
}
function charClass(): Node {
  i++;
  let negated = false;
  if (p[i] === "^") {
    negated = true;
    i++;
  }
  const ranges: number[] = [];
  const tests: Test[] = [];
  const add = (a: number | Test) =>
    typeof a === "number" ? ranges.push(a, a) : tests.push(a);
  for (;;) {
    if (i >= p.length) fail("Missing ]");
    if (p[i] === "]") {
      i++;
      break;
    }
    const first = classAtom();
    if (p[i] === "-" && i + 1 < p.length && p[i + 1] !== "]") {
      i++;
      const last = classAtom();
      if (typeof first === "number" && typeof last === "number") {
        if (first > last) fail("Range out of order in a character class");
        ranges.push(first, last);
      } else {
        // Next to a class escape, the hyphen is literal.
        add(first);
        ranges.push(45, 45);
        add(last);
      }
      continue;
    }
    add(first);
  }
  const test: Test = (c) => {
    for (let k = 0; k < ranges.length; k += 2)
      if (c >= ranges[k] && c <= ranges[k + 1]) return true;
    for (const t of tests) if (t(c)) return true;
    return false;
  };
  return charTest(test, negated);
}

export type Pattern = {
  op: Uint8Array;
  out: Int32Array;
  alt: Int32Array;
  arg: Uint8Array;
  // The code point a CHAR state reads, or -1 to call its test instead.
  lit: Int32Array;
  tests: (Test | null)[];
  start: number;
  anchored: boolean;
  // Reused between calls. Matching is synchronous, so calls never overlap.
  seen: Int32Array;
  generation: number;
  current: Int32Array;
  next: Int32Array;
  stack: Int32Array;
};

function startsAnchored(node: Node): boolean {
  if (node.kind === "assert") return node.type === START;
  if (node.kind === "seq")
    return node.items.length > 0 && startsAnchored(node.items[0]);
  if (node.kind === "alt") return node.items.every(startsAnchored);
  return false;
}

export function compilePattern(source: string): Pattern {
  const root = parse(source);
  const op: number[] = [],
    out: number[] = [],
    alt: number[] = [],
    arg: number[] = [],
    lit: number[] = [],
    tests: (Test | null)[] = [];
  const state = (kind: number, test: Test | null = null, a = 0, cp = -1) => {
    if (op.length >= MAX_STATES)
      throw new PatternError("This pattern is too complex");
    op.push(kind);
    out.push(-1);
    alt.push(-1);
    arg.push(a);
    lit.push(cp);
    tests.push(test);
    return op.length - 1;
  };
  // A hole is a dangling edge: state * 2 for `out`, state * 2 + 1 for `alt`.
  type Fragment = { start: number; holes: number[] };
  const patch = (holes: number[], target: number) => {
    for (const h of holes) (h & 1 ? alt : out)[h >> 1] = target;
  };
  const empty = (): Fragment => {
    const s = state(SPLIT);
    return { start: s, holes: [s * 2] };
  };
  function build(node: Node): Fragment {
    switch (node.kind) {
      case "char": {
        // Negated classes are stored with arg 1 and checked after case folding.
        const s = state(CHAR, node.test, node.negated ? 1 : 0, node.cp);
        return { start: s, holes: [s * 2] };
      }
      case "assert": {
        const s = state(ASSERT, null, node.type);
        return { start: s, holes: [s * 2] };
      }
      case "seq": {
        if (!node.items.length) return empty();
        const first = build(node.items[0]);
        let holes = first.holes;
        for (let k = 1; k < node.items.length; k++) {
          const next = build(node.items[k]);
          patch(holes, next.start);
          holes = next.holes;
        }
        return { start: first.start, holes };
      }
      case "alt": {
        const parts = node.items.map(build);
        let { start } = parts[parts.length - 1];
        const holes = [...parts[parts.length - 1].holes];
        for (let k = parts.length - 2; k >= 0; k--) {
          const s = state(SPLIT);
          out[s] = parts[k].start;
          alt[s] = start;
          start = s;
          holes.push(...parts[k].holes);
        }
        return { start, holes };
      }
      case "repeat": {
        let start = -1,
          holes: number[] = [];
        const append = (f: Fragment) => {
          if (start < 0) start = f.start;
          else patch(holes, f.start);
          holes = f.holes;
        };
        for (let k = 0; k < node.min; k++) append(build(node.item));
        if (node.max === Infinity) {
          const s = state(SPLIT);
          const body = build(node.item);
          out[s] = body.start;
          patch(body.holes, s);
          append({ start: s, holes: [s * 2 + 1] });
        } else {
          const exits: number[] = [];
          for (let k = node.min; k < node.max; k++) {
            const s = state(SPLIT);
            const body = build(node.item);
            out[s] = body.start;
            append({ start: s, holes: body.holes });
            exits.push(s * 2 + 1);
          }
          holes = holes.concat(exits);
        }
        return start < 0 ? empty() : { start, holes };
      }
    }
  }
  const fragment = build(root);
  patch(fragment.holes, state(MATCH));
  const size = op.length;
  return {
    op: Uint8Array.from(op),
    out: Int32Array.from(out),
    alt: Int32Array.from(alt),
    arg: Uint8Array.from(arg),
    lit: Int32Array.from(lit),
    tests,
    start: fragment.start,
    anchored: startsAnchored(root),
    seen: new Int32Array(size),
    generation: 0,
    current: new Int32Array(size),
    next: new Int32Array(size),
    stack: new Int32Array(size * 2 + 2),
  };
}

// Single code point case mappings, so "ß" or "İ" never change length.
const lowerCache = new Map<number, number>(),
  upperCache = new Map<number, number>();
function fold(c: number, upper: boolean) {
  if (c < 128) {
    if (upper) return c >= 97 && c <= 122 ? c - 32 : c;
    return c >= 65 && c <= 90 ? c + 32 : c;
  }
  const cache = upper ? upperCache : lowerCache;
  let mapped = cache.get(c);
  if (mapped === undefined) {
    const s = String.fromCodePoint(c);
    const t = upper ? s.toUpperCase() : s.toLowerCase();
    const d = t.codePointAt(0)!;
    mapped = t.length === (d > 0xffff ? 2 : 1) ? d : c;
    if (cache.size > 4096) cache.clear();
    cache.set(c, mapped);
  }
  return mapped;
}

export const codePoints = (text: string) =>
  Array.from(text, (ch) => ch.codePointAt(0)!);

// Split the text once with codePoints() when testing several patterns.
export function testPattern(
  pattern: Pattern,
  text: string | readonly number[],
  budget: Budget,
) {
  const { op, out, alt, arg, lit, tests, start, anchored, seen, stack } =
    pattern;
  let { current, next } = pattern;
  const chars = typeof text === "string" ? codePoints(text) : text;
  const n = chars.length;
  if (pattern.generation > 2e9) {
    seen.fill(0);
    pattern.generation = 0;
  }
  const wordAt = (k: number) => k >= 0 && k < n && isWord(chars[k]);
  // Follow empty transitions from s and collect the states that read a
  // character or accept. Each state is added once per position.
  const add = (list: Int32Array, count: number, s0: number, pos: number) => {
    const generation = pattern.generation;
    let top = 0;
    stack[top++] = s0;
    while (top) {
      const s = stack[--top];
      if (seen[s] === generation) continue;
      seen[s] = generation;
      if (--budget.left < 0) throw new WorkLimit();
      const kind = op[s];
      if (kind === SPLIT) {
        if (alt[s] >= 0) stack[top++] = alt[s];
        stack[top++] = out[s];
      } else if (kind === ASSERT) {
        const type = arg[s];
        const ok =
          type === START
            ? pos === 0
            : type === END
              ? pos === n
              : (wordAt(pos - 1) !== wordAt(pos)) === (type === WORD);
        if (ok) stack[top++] = out[s];
      } else list[count++] = s;
    }
    return count;
  };
  pattern.generation++;
  let count = add(current, 0, start, 0);
  for (let pos = 0; ; pos++) {
    for (let k = 0; k < count; k++) if (op[current[k]] === MATCH) return true;
    if (pos === n) return false;
    const c = chars[pos],
      lower = fold(c, false),
      upper = fold(c, true);
    pattern.generation++;
    let nextCount = 0;
    for (let k = 0; k < count; k++) {
      const s = current[k];
      if (op[s] !== CHAR) continue;
      if (--budget.left < 0) throw new WorkLimit();
      const cp = lit[s];
      let hit: boolean;
      if (cp >= 0) hit = c === cp || lower === cp || upper === cp;
      else {
        const t = tests[s]!;
        hit = t(c) || (lower !== c && t(lower)) || (upper !== c && t(upper));
      }
      if (hit !== (arg[s] === 1))
        nextCount = add(next, nextCount, out[s], pos + 1);
    }
    // Searching: a match may also start at the next position.
    if (!anchored) nextCount = add(next, nextCount, start, pos + 1);
    else if (!nextCount) return false;
    const done = current;
    current = next;
    next = done;
    count = nextCount;
  }
}
