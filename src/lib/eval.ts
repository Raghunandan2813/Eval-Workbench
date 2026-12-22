import type { Run } from "./db/schema";
export const geminiModel = "gemini-3.5-flash-lite";
export const decisionModel = "gemini-decision-2";
export const models = [
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  geminiModel,
  decisionModel,
] as const;
export const providers = ["groq", "gemini"] as const;
export type Provider = (typeof providers)[number];
export const providerLabel = { groq: "Groq", gemini: "Gemini" };
export function supportsModel(model: string) {
  return models.some((id) => id === model);
}
export function providerFor(model: string): Provider {
  if (model === geminiModel || model === decisionModel) return "gemini";
  if (model === models[0] || model === models[1]) return "groq";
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
          : model.replace("openai/gpt-oss-", "GPT-OSS ").toUpperCase();
export type KeyOptions = {
  enabled: boolean;
  workspace: Record<Provider, boolean>;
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
      : rates.groq;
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
export type ChangeCounts = Record<
  "Fixed" | "Broken" | "Unchanged" | "Error",
  number
>;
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
