// The OpenAI and Claude models WorkBench can ask, always with a person's own
// key: their names, prices and what a dataset row may use. No imports, so
// every page and the worker can load it.
export const aiProviders = ["anthropic", "openai"] as const;
export type AiProvider = (typeof aiProviders)[number];
export const isAiProvider = (p: string): p is AiProvider =>
  (aiProviders as readonly string[]).includes(p);

// All of these models accept them. Only some take "none".
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type AiModel = {
  id: string;
  provider: AiProvider;
  name: string;
  // Dollars per million tokens, from each company's price page on 26 Dec
  // 2026. Some charge more above 100,000 input tokens, but a prompt has at
  // most 84,000 characters, and a group of rows 90,000 bytes. Only a task's
  // files can be longer, up to 264,000 tokens, which GPT-6.2 Sol and Claude
  // Opus 5.6 take at these prices. WorkBench asks for a cache only when a
  // model runs code. Otherwise the cache prices only cover a company caching
  // on its own.
  price: { input: number; cached: number; cacheWrite: number; output: number };
};
export const luna: AiModel = {
  id: "gpt-6-luna",
  provider: "openai",
  name: "GPT-6 Luna",
  price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 },
};
export const sol: AiModel = {
  id: "gpt-6.2-sol",
  provider: "openai",
  name: "GPT-6.2 Sol",
  price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
};
export const haiku: AiModel = {
  id: "claude-haiku-5-5",
  provider: "anthropic",
  name: "Claude Haiku 5.5",
  price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 },
};
export const opus: AiModel = {
  id: "claude-opus-5-6",
  provider: "anthropic",
  name: "Claude Opus 5.6",
  price: { input: 4, cached: 0.2, cacheWrite: 5, output: 20 },
};
// The ones a dataset run can use, in the order the run form lists them.
export const aiRunModels = [luna, sol, haiku, opus];
export const aiRunModel = (id: string) => aiRunModels.find((m) => m.id === id);
// "GPT-6 Luna and GPT-6.2 Sol".
export const aiModelNames = (provider: AiProvider) =>
  aiRunModels
    .filter((m) => m.provider === provider)
    .map((m) => m.name)
    .join(" and ");

// One reply's tokens. `input` is the part billed at the full input price.
// `output` includes thinking, which both companies bill as output.
export type Usage = {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
};
export function costUsd({ price: p }: Pick<AiModel, "price">, u: Usage) {
  return (
    (u.input * p.input +
      u.cached * p.cached +
      u.cacheWrite * p.cacheWrite +
      u.output * p.output) /
    1e6
  );
}

// What a request for one row may use. Medium is both companies' own default.
// The tokens include thinking, so with the time limit they cap the cost.
export const rowLimits = {
  effort: "medium",
  maxTokens: 8000,
  timeoutMs: 180_000,
} as const satisfies { effort: Effort; maxTokens: number; timeoutMs: number };
// A group of rows shares one reply, so it gets more. Above 4 minutes, OpenAI
// would answer it in the background (ai-call.ts), which can start minutes late.
export const groupLimits = {
  ...rowLimits,
  maxTokens: 32_000,
  timeoutMs: 240_000,
};
export const requestLimits = (rows: number) =>
  rows > 1 ? groupLimits : rowLimits;
// The most a request can cost: every output token it may use, and at most
// one input token per byte of its prompt.
export const requestMostUsd = (
  model: AiModel,
  promptBytes: number,
  rows: number,
) =>
  costUsd(model, {
    input: 0,
    cached: 0,
    cacheWrite: promptBytes,
    output: requestLimits(rows).maxTokens,
  });
// A guess for a short question with a short answer, for the run form. The
// run's own page shows what it really used.
export const typicalRowUsd = (model: AiModel) =>
  costUsd(model, { input: 200, cached: 0, cacheWrite: 0, output: 400 });
