import { APICallError, generateText } from "ai";
import { groq } from "@ai-sdk/groq";
import { grade } from "./eval";
import type { Dataset, Run } from "./db/schema";

// Only the sanitized error is saved. Never expose provider messages or headers.
export type Evaluation = Run["results"][number] & {
  retryAfterSeconds?: number;
  stopRun?: boolean;
};

export function providerFailure(
  error: unknown,
): Pick<Evaluation, "error" | "retryAfterSeconds" | "stopRun"> {
  if (!APICallError.isInstance(error)) {
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError"].includes(error.name)
    )
      return { error: "Groq request timed out." };
    return { error: "Groq request failed before a response was available." };
  }
  const status = error.statusCode;
  if (status === 429 || status === 503 || status === 498) {
    const raw = error.responseHeaders?.["retry-after"]?.trim();
    const seconds =
      raw && /^\d+(\.\d+)?$/.test(raw)
        ? Number(raw)
        : raw
          ? (Date.parse(raw) - Date.now()) / 1000
          : NaN;
    const fallback = status === 429 ? 60 : 10;
    const wait =
      Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : fallback;
    const message =
      status === 429
        ? "Groq rate limit reached (HTTP 429). Check your model limits."
        : `Groq temporarily unavailable (HTTP ${status}).`;
    // A long quota reset needs operator attention, not an unattended retry tomorrow.
    return wait > 300
      ? {
          error: message,
          stopRun: true,
          retryAfterSeconds: Math.min(wait, 86400),
        }
      : { error: message, retryAfterSeconds: wait };
  }
  if (status === 401)
    return { error: "Groq rejected the API key (HTTP 401).", stopRun: true };
  if (status === 403 || status === 404)
    return {
      error: `Check Groq model access (HTTP ${status}).`,
      stopRun: true,
    };
  return {
    error: status
      ? `Groq request failed (HTTP ${status}).`
      : "Could not connect to Groq.",
  };
}

export async function evaluate(
  r: Run,
  c: Dataset["cases"][number],
  remaining = 20000,
): Promise<Evaluation> {
  const start = Date.now();
  const row = {
    id: crypto.randomUUID(),
    runId: r.id,
    caseId: c.id,
    output: "",
    passed: false,
    error: null as string | null,
    tokensIn: 0,
    tokensOut: 0,
    latency: 0,
  };
  try {
    if (remaining <= 0) throw Error();
    const response = await generateText({
      model: groq(r.model),
      prompt: r.prompt.replaceAll("{{input}}", () => c.input),
      maxRetries: 0,
      maxOutputTokens: 1024,
      abortSignal: AbortSignal.timeout(Math.min(20000, remaining)),
    });
    row.output = response.text.replaceAll("\0", "");
    row.tokensIn = response.usage.inputTokens ?? 0;
    row.tokensOut = response.usage.outputTokens ?? 0;
    row.passed = grade(r.grader, row.output, c.expected);
  } catch (error) {
    const failure =
      remaining <= 0
        ? { error: "Run time limit reached", stopRun: true }
        : providerFailure(error);
    return { ...row, ...failure, latency: Date.now() - start };
  }
  row.latency = Date.now() - start;
  return row;
}
