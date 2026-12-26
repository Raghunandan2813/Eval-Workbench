import type { Measures, Run } from "./db/schema";
import { aiRunModel, aiRunModels, type AiProvider } from "./ai-models";
export const geminiModel = "gemini-3.5-flash-lite";
export const decisionModel = "gemini-decision-2";
export const models = [
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  geminiModel,
  decisionModel,
  ...aiRunModels.map((m) => m.id),
] as const;
export const providers = ["groq", "gemini", "anthropic", "openai"] as const;
export type Provider = (typeof providers)[number];
// OpenAI and Claude models only ever use a person's own key.
export type WorkspaceProvider = Exclude<Provider, AiProvider>;
export const providerLabel: Record<Provider, string> = {
  groq: "Groq",
  gemini: "Gemini",
  anthropic: "Anthropic",
  openai: "OpenAI",
};
// "a Groq key" or "an OpenAI key".
export const aKey = (provider: Provider) =>
  `${/^[AEIOU]/.test(providerLabel[provider]) ? "an" : "a"} ${providerLabel[provider]} key`;
export function supportsModel(model: string) {
  return models.some((id) => id === model);
}
export function providerFor(model: string): Provider {
  if (model === geminiModel || model === decisionModel) return "gemini";
  if (model === models[0] || model === models[1]) return "groq";
  const ai = aiRunModel(model);
  if (ai) return ai.provider;
  throw Error("Unsupported model.");
}
// A run that grades an uploaded output column stores "uploaded:<column>".
// It is created completed, so no worker ever claims it.
export const uploadedPrefix = "uploaded:";
export const isUploaded = (model: string) => model.startsWith(uploadedPrefix);
// A chatbot run stores "chatbot:<connection id>". Its page shows the
// connection name saved with the run.
export const chatbotPrefix = "chatbot:";
export const isChatbot = (model: string) => model.startsWith(chatbotPrefix);
export const chatbotModel = (connection: string) => chatbotPrefix + connection;
export const connectionOf = (model: string) =>
  model.slice(chatbotPrefix.length);
export const chatbotPattern =
  /^chatbot:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const modelLabel = (model: string) =>
  isUploaded(model)
    ? "Uploaded · " + model.slice(uploadedPrefix.length)
    : isChatbot(model)
      ? "Chatbot"
      : model === decisionModel
        ? "Gemini Decision 2"
        : model === geminiModel
          ? "Gemini 3.5 Flash-Lite"
          : (aiRunModel(model)?.name ??
            model.replace("openai/gpt-oss-", "GPT-OSS ").toUpperCase());
// The model a run's pages show. A chatbot run shows the connection name
// saved when it started, so renaming or deleting it later changes nothing.
export const runModelName = (r: Pick<Run, "model" | "settings">) =>
  isChatbot(r.model)
    ? "Chatbot · " + (r.settings?.connection?.name ?? "Deleted connection")
    : modelLabel(r.model);
export type KeyOptions = {
  enabled: boolean;
  // Only ever set for a WorkspaceProvider.
  workspace: Partial<Record<Provider, boolean>>;
  personal: Partial<Record<Provider, { id: string; saved: string }>>;
};
export const graders = {
  exact: "Exact match",
  contains: "Contains",
  json_valid: "Valid JSON",
};
// Graders for uploaded outputs: the model graders plus three that need
// no model. Kept here so forms don't load the grading code.
export const instantGraders = {
  ...graders,
  number: "Number within a tolerance",
  regex: "Regular expression",
  fuzzy: "Fuzzy match",
} as const;
export type InstantGrader = keyof typeof instantGraders;
export const instantGraderKinds = Object.keys(instantGraders) as [
  InstantGrader,
  ...InstantGrader[],
];
export type ModelRates = Record<Provider | "decision", number>;
export function modelRate(model: string, rates: ModelRates) {
  return model === decisionModel
    ? rates.decision
    : model === geminiModel
      ? rates.gemini
      : rates[aiRunModel(model)?.provider ?? "groq"];
}
export function grade(kind: string, output: string, expected: string | null) {
  if (kind === "json_valid") {
    try {
      JSON.parse(output);
      return true;
    } catch {
      return false;
    }
  }
  if (!expected?.trim()) return false;
  const a = output.trim().toLowerCase(),
    b = expected.trim().toLowerCase();
  return kind === "exact" ? a === b : kind === "contains" && a.includes(b);
}
export function totalsFor(rows: Run["results"]) {
  const valid = rows.filter((r) => !r.error);
  return {
    completed: rows.length,
    passed: valid.filter((r) => r.passed).length,
    answered: valid.length,
    totalLatency: valid.reduce((s, r) => s + r.latency, 0),
    tokens: rows.reduce((s, r) => s + r.tokensIn + r.tokensOut, 0),
  };
}
export function stats(run: Run) {
  const { completed, passed, answered, totalLatency, tokens } =
    run.totals ?? totalsFor(run.results);
  return {
    completed,
    passed,
    answered,
    tokens,
    errors: completed - answered,
    accuracy: answered ? Math.round((passed * 100) / answered) : null,
    rate: completed ? Math.round((passed * 100) / completed) : 0,
    latency: Math.round(totalLatency / (answered || 1)),
  };
}
// The value that a share p of the sorted values are at or below. Matches
// PostgreSQL's percentile_disc, which workspace() uses, so a page shows the
// same number with or without a database.
function percentile(sorted: number[], p: number) {
  if (!sorted.length) return null;
  return sorted[Math.max(1, Math.ceil(p * sorted.length)) - 1];
}
// The run page lists this many of the most common request errors.
export const ERROR_GROUPS = 5;
export function measuresFor(rows: Run["results"]): Measures {
  const latencies: number[] = [];
  const counts = new Map<string, number>();
  let tokensIn = 0,
    tokensOut = 0;
  for (const row of rows) {
    tokensIn += row.tokensIn;
    tokensOut += row.tokensOut;
    if (row.error) counts.set(row.error, (counts.get(row.error) ?? 0) + 1);
    else latencies.push(row.latency);
  }
  latencies.sort((a, b) => a - b);
  return {
    median: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    tokensIn,
    tokensOut,
    // Most frequent first. Ties in code point order, like collate "C".
    errors: [...counts]
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, ERROR_GROUPS)
      .map(([message, count]) => ({ message, count })),
  };
}
// Loaded with the run, or worked out from its results when it carries all
// of them, like the samples. Null where a page didn't load them: lists.
export function measures(run: Run): Measures | null {
  return run.measures ?? (run.totals ? null : measuresFor(run.results));
}
const price = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
// The estimated cost in US dollars, from the token counts and the prices
// saved with the run. Null without a price or token counts.
export function runCost(run: Run, m: Measures | null) {
  const { price: own, connection: c } = run.settings ?? {};
  const input = price(own?.input ?? c?.priceIn),
    output = price(own?.output ?? c?.priceOut);
  if (!m || (input === null && output === null)) return null;
  if (!m.tokensIn && !m.tokensOut) return null;
  return (m.tokensIn * (input ?? 0) + m.tokensOut * (output ?? 0)) / 1e6;
}
// Cents, or two significant digits below one cent: $1.25, $0.0042.
export function formatCost(usd: number) {
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    ...(usd > 0 && usd < 0.01
      ? { maximumSignificantDigits: 2 }
      : { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  });
}
// A version label, such as "v2" or "new-prompt", shown instead of the run
// ID. Control and text direction characters could disguise a label, so
// they're refused. The trimmed label, "" for none, or null if unusable.
export const MAX_LABEL_LENGTH = 40;
const disguise = /[\0-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
export function cleanLabel(value: unknown): string | null {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label.length <= MAX_LABEL_LENGTH && !disguise.test(label)
    ? label
    : null;
}
export type ChangeCounts = Record<
  "Fixed" | "Broken" | "Unchanged" | "Error",
  number
>;
export type Verdict = {
  tone: "bad" | "warn" | "good" | "same";
  title: string;
  text: string;
};
// What a comparison found, in plain words. A broken answer passed in the
// run before and fails in the run after: a regression.
export function verdict(
  c: ChangeCounts,
  before: string,
  after: string,
): Verdict {
  const n = (k: number) => k.toLocaleString("en-US");
  const fixed =
    c.Fixed === 1 ? "1 answer was fixed" : `${n(c.Fixed)} answers were fixed`;
  const errors =
    c.Error === 1
      ? "1 row has a request error"
      : `${n(c.Error)} rows have request errors`;
  if (c.Broken)
    return {
      tone: "bad",
      title: "Regression",
      text:
        (c.Broken === 1
          ? `1 answer that passed in ${before} fails in ${after}.`
          : `${n(c.Broken)} answers that passed in ${before} fail in ${after}.`) +
        (c.Fixed ? ` ${fixed}.` : "") +
        (c.Error
          ? ` ${errors} and ${c.Error === 1 ? "is" : "are"} not counted.`
          : ""),
    };
  if (c.Error)
    return {
      tone: "warn",
      title: "Check the errors",
      text: `${c.Fixed ? fixed + " and none broke" : "No answer broke"}, but ${errors} and could not be compared.`,
    };
  if (c.Fixed)
    return {
      tone: "good",
      title: "No regressions",
      text: `${fixed} in ${after}, and none broke.`,
    };
  return {
    tone: "same",
    title: "No changes",
    text: "Every answer has the same result in both runs.",
  };
}
export function countChanges(rows: ReturnType<typeof compare>): ChangeCounts {
  const totals = { Fixed: 0, Broken: 0, Unchanged: 0, Error: 0 };
  for (const { change } of rows) totals[change]++;
  return totals;
}
export function compare(a: Run, b: Run) {
  if (a.datasetId !== b.datasetId)
    throw Error("Choose runs from the same dataset.");
  const after = new Map(b.results.map((row) => [row.caseId, row]));
  return a.results
    .map((x) => {
      const y = after.get(x.caseId);
      const change: keyof ChangeCounts =
        !y || x.error || y.error
          ? "Error"
          : x.passed === y.passed
            ? "Unchanged"
            : x.passed
              ? "Broken"
              : "Fixed";
      return { x, y, change };
    })
    .sort((a, b) => a.change.localeCompare(b.change));
}
