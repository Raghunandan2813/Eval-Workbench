// Test against AI: the models a question is tried on and what they cost.
// No SDK imports, so pages can load it. ai-call.ts makes the calls.
import { providerLabel, providers, type KeyProvider } from "./eval";

export const aiProviders = ["anthropic", "openai"] as const;
export type AiProvider = (typeof aiProviders)[number];
export const isAiProvider = (p: string): p is AiProvider =>
  (aiProviders as readonly string[]).includes(p);
// Every provider a personal key can be saved for.
export const keyProviders = [...providers, ...aiProviders] as const;
export const keyLabel: Record<KeyProvider, string> = {
  ...providerLabel,
  anthropic: "Anthropic",
  openai: "OpenAI",
};

// Both models accept these. Neither takes "none" or "minimal".
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// Dollars per million tokens, from each company's price page on 24 Dec 2026.
// OpenAI charges more above 272,000 input tokens; questions stay far below.
// WorkBench sets no cache: cache prices only cover a provider caching itself.
export const aiModels = {
  anthropic: {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    keysUrl: "https://platform.claude.com/keys/api-keys",
    price: { input: 4, cached: 0.2, cacheWrite: 5, output: 20 },
  },
  openai: {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    keysUrl: "https://platform.openai.com/settings/organization/api-keys",
    price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
  },
} as const;

// One reply's tokens. `input` is the part billed at the full input price.
// `output` includes thinking, which both companies bill as output.
export type Usage = {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
};

export function costUsd(provider: AiProvider, u: Usage) {
  const p = aiModels[provider].price;
  return (
    (u.input * p.input +
      u.cached * p.cached +
      u.cacheWrite * p.cacheWrite +
      u.output * p.output) /
    1e6
  );
}
