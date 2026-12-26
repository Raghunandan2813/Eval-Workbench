// Test against AI: finds the final answer in a model's reply and compares it
// with the expert's. Code decides only what it can prove: equal text, and
// numbers and fractions by exact value. Anything else is "unsure" and goes
// to a judge model or the expert. No imports, so the form can use it too.

export type Match = "same" | "different" | "unsure";

export const MAX_ANSWER = 2000;
// What a model is told to write when it couldn't work out an answer.
export const NO_ANSWER = "unknown";

// Models are asked to finish with "Answer: …". The last such line counts,
// with or without Markdown marks. Null when there is none.
const marker =
  /(?:^|\n)[ \t>#*_`-]*(?:the\s+)?(?:final\s+)?answer(?:\s+is)?[ \t*_`]*[:：][ \t*_`]*/gi;
export function finalAnswer(reply: string): string | null {
  const last = [...reply.matchAll(marker)].at(-1);
  if (!last) return null;
  // Cut first: a model can end in thousands of blank lines, and trimming
  // those with a pattern would take minutes.
  const rest = reply
    .slice(last.index + last[0].length)
    .trim()
    .slice(0, MAX_ANSWER);
  return rest.replace(/(?:\s|\*\*|__|`)+$/, "") || null;
}

// The same text without its wrapping: LaTeX delimiters, \boxed, a closing
// full stop and different kinds of minus and space.
function plain(text: string) {
  let s = text
    .replace(/[\u2010-\u2015\u2212\ufe63\uff0d]/g, "-")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]|\\[,;: ]/g, " ")
    .replace(/\{,\}/g, ",")
    .trim();
  for (let before = ""; before !== s; ) {
    before = s;
    s = s
      .replace(/^(\$\$?)([^$]*)\1$/, "$2")
      .replace(/^\\\(([^]*)\\\)$/, "$1")
      .replace(/^\\\[([^]*)\\\]$/, "$1")
      .replace(
        /^\\(?:boxed|text|textbf|mathrm|mathbf)\{((?:[^{}]|\{[^{}]*\})*)\}$/,
        "$1",
      )
      .replace(/([^.])\.$/, "$1")
      .trim();
  }
  return s.replace(/\s+/g, " ");
}

// An exact fraction n/d. `places` is set for decimals and powers of ten,
// which may be rounded: how many digits after the point were written.
type Num = { n: bigint; d: bigint; places: number | null; percent: boolean };

// 1,234,567 or 1 234 567, and the Indian grouping 12,34,567.
const grouped = /^\d{1,3}(?:(?:,\d{2,3})*,\d{3}|(?: \d{3})+)$/;
const size = String.raw`(\d[\d, ]*)?(?:\.(\d+))?`;
const written = new RegExp(`^${size}(?:e([+-]?\\d{1,4}))?$`, "i");
const powerOfTen = new RegExp(
  `^(?:${size}\\s*(?:[×x*·]|\\\\times|\\\\cdot)\\s*)?10\\s*\\^\\s*\\{?([+-]?\\d{1,4})\\}?$`,
  "i",
);

function decimal(text: string): Omit<Num, "percent"> | null {
  const s = text.trim();
  const power = powerOfTen.exec(s);
  const [, whole = power ? "" : undefined, part = "", exp = "0"] =
    power ?? written.exec(s) ?? [];
  // A power of ten alone, such as 10^6, counts as 1 × 10^6.
  const digits = whole || (part ? "0" : power ? "1" : "");
  if (!digits || !(/^\d+$/.test(digits.trim()) || grouped.test(digits.trim())))
    return null;
  const places = part.length - Number(exp);
  const n = BigInt(digits.replace(/[, ]/g, "") + part);
  const exact = !part && exp === "0" && !power;
  return places >= 0
    ? { n, d: 10n ** BigInt(places), places: exact ? null : places }
    : { n: n * 10n ** BigInt(-places), d: 1n, places };
}

// Reads 2,184,341, -0.5, 3/7, \frac{3}{7}, 5e3, 3 × 10^8 or 12%, also
// after "x =". Null for anything else, such as 0,5 or 1 1/2, which could
// mean two things.
export function readNumber(text: string): Num | null {
  if (text.length > MAX_ANSWER) return null;
  let s = plain(text).replace(/^[a-z](?:_\{?\w+\}?)?\s*=\s*/i, "");
  const percent = /\\?%$/.test(s);
  s = plain(s.replace(/\s*\\?%$/, ""));
  const negative = s.startsWith("-");
  s = s
    .replace(/^[+-]\s*/, "")
    .replace(/^\\[dt]?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}$/, "$1/$2");
  const parts = s.split("/");
  if (parts.length > 2) return null;
  const [top, bottom] = parts.map(decimal);
  if (!top || bottom === null || bottom?.n === 0n) return null;
  const n = (negative ? -top.n : top.n) * (bottom?.d ?? 1n);
  const d = top.d * (bottom?.n ?? 1n);
  return { n, d, places: bottom ? null : top.places, percent };
}

function compareNumbers(a: Num, b: Num): Match {
  // 50% is 0.5. Written without its sign, 50 may still mean 50%.
  const value = (x: Num, percent: boolean) =>
    percent
      ? { ...x, d: x.d * 100n, places: x.places === null ? null : x.places + 2 }
      : x;
  const compare = (x: Omit<Num, "percent">, y: Omit<Num, "percent">): Match => {
    const gap = x.n * y.d - y.n * x.d;
    if (!gap) return "same";
    // A rounded decimal can stand for the exact value: 0.3333 for 1/3. The
    // check is one step of the less precise one's last digit.
    const places = [x.places, y.places].filter((p) => p !== null);
    if (!places.length) return "different";
    const p = Math.min(...places);
    const scale = 10n ** BigInt(Math.abs(p));
    const size = (gap < 0n ? -gap : gap) * (p > 0 ? scale : 1n);
    return size < x.d * y.d * (p < 0 ? scale : 1n) ? "unsure" : "different";
  };
  const result = compare(value(a, a.percent), value(b, b.percent));
  return result === "different" &&
    a.percent !== b.percent &&
    compare(a, b) !== "different"
    ? "unsure"
    : result;
}

export function compareAnswers(expected: string, given: string): Match {
  const a = plain(expected);
  if (a && a === plain(given)) return "same";
  const x = readNumber(expected),
    y = x && readNumber(given);
  return x && y ? compareNumbers(x, y) : "unsure";
}

// `final` is what to show and send to a judge. Null when the model never
// named a final answer and its reply is too long to be one. The match is
// "none" when it says it has no answer.
const unanswered = (text: string) => plain(text).toLowerCase() === NO_ANSWER;
export function checkReply(expected: string, reply: string) {
  const text = reply.trim();
  const final = finalAnswer(text) ?? (text.length <= 200 ? text || null : null);
  return {
    final,
    match: !final
      ? ("unsure" as const)
      : unanswered(final) && !unanswered(expected)
        ? ("none" as const)
        : compareAnswers(expected, final),
  };
}
