import { APICallError, generateText, Output } from "ai";
import { z } from "zod";
import { createGroq } from "@ai-sdk/groq";
import { groupedSchema, requestTimeoutMs } from "./grouped";
import {
  decisionBody,
  decisionText,
  readDecision,
  resultGrader,
} from "./decisions";
import { workspaceKey } from "./db/provider-keys";
import { compilePrompt } from "./prompt";
import { isAiProvider } from "./ai-models";
import {
  geminiModel,
  decisionModel,
  providerFor,
  providerLabel,
  supportsModel,
} from "./eval";
import type { Dataset, Run } from "./db/schema";

// Only the sanitized error is saved. Never expose provider messages or headers.
export type Evaluation = Run["results"][number] & {
  retryAfterSeconds?: number;
  transient?: boolean;
  stopRun?: boolean;
};

// Google can use HTTP 400 for both request validation and API key errors.
// Its response may echo credentials or user content. Only fixed messages
// from this function can reach the database or the browser.
class GeminiRejected extends Error {}

async function geminiRejection(response: Response) {
  const body = await response.json().catch(() => null);
  const error = body?.error;
  const message = typeof error?.message === "string" ? error.message : "";
  const reasons = new Set<unknown>([error?.status, error?.code]);
  if (Array.isArray(error?.details)) {
    for (const detail of error.details) reasons.add(detail?.reason);
  }
  const has = (...names: string[]) => names.some((name) => reasons.has(name));
  const http = `(HTTP ${response.status})`;
  if (
    has(
      "safety",
      "prohibited_content",
      "blocklist",
      "image_safety",
      "content_blocked",
    )
  )
    return `Gemini blocked this input during safety checks ${http}. Review the input before retrying.`;
  if (/key.*(?:reported as leaked|has been leaked)/i.test(message))
    return `Gemini blocked a leaked key ${http}. Revoke it and create a replacement in Google AI Studio.`;
  if (
    has(
      "API_KEY_INVALID",
      "API_KEY_EXPIRED",
      "API_KEY_NOT_FOUND",
      "authentication",
    ) ||
    /api key (?:is )?(?:not valid|invalid|expired)|invalid api key/i.test(
      message,
    )
  )
    return `Gemini rejected the API key ${http}. Check the key in Google AI Studio and replace it in WorkBench.`;
  if (
    has(
      "API_KEY_SERVICE_BLOCKED",
      "API_KEY_HTTP_REFERRER_BLOCKED",
      "API_KEY_IP_ADDRESS_BLOCKED",
      "API_KEY_ANDROID_APP_BLOCKED",
      "API_KEY_IOS_APP_BLOCKED",
    ) ||
    /unrestricted (?:standard )?(?:api )?key|requests? from .*? (?:is|are) blocked/i.test(
      message,
    )
  )
    return `Gemini blocked this key's use ${http}. Check that its restrictions allow the worker to call the Generative Language API.`;
  if (has("SERVICE_DISABLED"))
    return `Gemini API is disabled ${http}. Check the Generative Language API in the key's Google Cloud project.`;
  if (/free tier.*not available/i.test(message))
    return `Gemini's free tier is unavailable for this location ${http}. Check project eligibility in Google AI Studio.`;
  if (
    /user location is not supported|unsupported (?:location|region)/i.test(
      message,
    )
  )
    return `Gemini is unavailable in the worker's location ${http}. Check Google's supported regions.`;
  if (
    has("BILLING_DISABLED") ||
    /billing (?:must be|is not|is disabled)/i.test(message)
  )
    return `Gemini requires billing for this project or model ${http}. Check billing in Google AI Studio.`;
  if (has("FAILED_PRECONDITION", "failed_precondition"))
    return `Gemini project requirements are unmet ${http}. Check project access and billing in Google AI Studio.`;
  if (has("INVALID_ARGUMENT", "invalid_request", "parameter_unknown"))
    return `Gemini rejected a request parameter ${http}. Check the model, input and generation settings.`;
  if (response.status === 401) return "Gemini rejected the API key (HTTP 401).";
  if (response.status === 403) return "Check Gemini model access (HTTP 403).";
  return "Gemini rejected the request (HTTP 400). The cause could not be identified.";
}

export function providerFailure(
  error: unknown,
  name: string = "Groq",
): Pick<Evaluation, "error" | "retryAfterSeconds" | "stopRun" | "transient"> {
  if (error instanceof GeminiRejected)
    return { error: error.message, stopRun: true };
  if (!APICallError.isInstance(error)) {
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError"].includes(error.name)
    )
      return { error: `${name} request timed out.`, transient: true };
    return {
      error: `${name} request failed before a response was available.`,
      transient: true,
    };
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
        ? `${name} rate limit reached (HTTP 429). Check your model limits.`
        : `${name} temporarily unavailable (HTTP ${status}).`;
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
    return { error: `${name} rejected the API key (HTTP 401).`, stopRun: true };
  if (status === 403 || status === 404)
    return {
      error: `Check ${name} model access (HTTP ${status}).`,
      stopRun: true,
    };
  return {
    transient: !status || status === 408 || status >= 500,
    error: status
      ? `${name} request failed (HTTP ${status}).`
      : `Could not connect to ${name}.`,
  };
}

// Retry only failed requests. An incorrect model answer is a graded result.
export function retryPlan(row: Evaluation, previousAttempts: number) {
  const backoff = 5 * 2 ** Math.min(2, previousAttempts);
  const cooldown = row.retryAfterSeconds
    ? Math.max(backoff, row.retryAfterSeconds)
    : 0;
  const exhausted = previousAttempts >= 2;
  const stop = !!row.stopRun || (exhausted && cooldown > 0);
  const delay =
    stop || exhausted ? 0 : cooldown || (row.transient ? backoff : 0);
  return { cooldown, delay, stop };
}

// Provider metadata is optional and can be malformed even on a valid answer.
// Every token counter must fit its PostgreSQL integer column.
function tokenCount(value: unknown) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2147483647
    ? value
    : 0;
}

export const { $schema: _dialect, ...answerSchema } =
  z.toJSONSchema(groupedSchema);

async function postGemini(
  model: typeof geminiModel | typeof decisionModel,
  apiKey: string,
  signal: AbortSignal,
  body: object,
) {
  // Fixed provider endpoint only. Never put credentials in the URL or
  // forward them to a redirect. Ignore internal reasoning parts.
  const url =
    "https://generativelanguage.googleapis.com/v1beta/" +
    (model === decisionModel
      ? "decisions"
      : "models/" + geminiModel + ":generateContent");
  const response = await fetch(url, {
    method: "POST",
    signal,
    redirect: "error",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    if ([400, 401, 403].includes(response.status))
      throw new GeminiRejected(await geminiRejection(response));
    await response.body?.cancel();
    throw new APICallError({
      message: "Gemini request failed",
      url,
      requestBodyValues: {},
      statusCode: response.status,
      responseHeaders: {
        "retry-after": response.headers.get("retry-after") ?? "",
      },
    });
  }
  return response;
}

async function generateDecisions(
  prompt: string,
  rows: Dataset["cases"],
  placeholders: string[] | undefined,
  apiKey: string,
  signal: AbortSignal,
) {
  const d = readDecision(prompt);
  if (!d)
    throw new GeminiRejected("Invalid Decision 2 settings. Create a new run.");
  const question = compilePrompt(d.prompt, placeholders);
  const response = await postGemini(
    decisionModel,
    apiKey,
    signal,
    decisionBody(d, rows.map(question.render)),
  );
  const data = (await response.json()) as {
    answers?: Record<string, unknown>;
    usage?: { total_input_tokens?: number; total_tokens?: number };
  };
  return {
    text: decisionText(d, data.answers, rows.length),
    usage: {
      inputTokens: tokenCount(
        data.usage?.total_input_tokens ?? data.usage?.total_tokens,
      ),
      outputTokens: 0,
    },
  };
}

async function generateGemini(
  prompt: string,
  apiKey: string,
  signal: AbortSignal,
  groupSize: number,
) {
  const response = await postGemini(geminiModel, apiKey, signal, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig:
      groupSize > 1
        ? {
            maxOutputTokens: groupedTokens(groupSize),
            responseMimeType: "application/json",
            responseJsonSchema: answerSchema,
          }
        : { maxOutputTokens: 1024 },
  });
  const data = (await response.json()) as {
    candidates?: {
      content?: { parts?: { text?: string; thought?: boolean }[] };
    }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
    };
  };
  const text =
    data.candidates?.[0]?.content?.parts
      ?.filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("") ?? "";
  const usage = data.usageMetadata;
  return {
    text,
    usage: {
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens:
        tokenCount(usage?.candidatesTokenCount) +
        tokenCount(usage?.thoughtsTokenCount),
    },
  };
}

// Reserve space for the answer, its ID, JSON framing and reasoning.
// The response limit is a ceiling, not a target output length.
function groupedTokens(size: number) {
  return Math.min(24000, Math.max(4096, size * 48));
}

export async function evaluate(
  r: Run,
  c: Dataset["cases"][number],
  remaining = 20000,
  personal?: string | null,
  groupSize = 1,
  decisionRows?: Dataset["cases"],
): Promise<Evaluation> {
  const grouped = groupSize > 1;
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
  // A queued job may have outlived its model. Finish the lease without
  // sending data to another model or retrying a permanent error. OpenAI and
  // Claude rows never get here: db/ai-runs.ts answers them.
  const provider = supportsModel(r.model) ? providerFor(r.model) : null;
  if (!provider || isAiProvider(provider))
    return {
      ...row,
      stopRun: true,
      error:
        "This model is no longer available. Choose a supported model and start a new run.",
    };
  const name = providerLabel[provider];
  const key = r.providerKeyId != null ? personal : workspaceKey(provider);
  if (!key)
    return {
      ...row,
      stopRun: true,
      error:
        r.providerKeyId != null
          ? `Your ${name} key is no longer available. Check API keys and start a new run.`
          : `The workspace ${name} key is unavailable. Contact your administrator.`,
    };
  try {
    if (remaining <= 0) throw Error();
    const signal = AbortSignal.timeout(
      Math.min(requestTimeoutMs(groupSize), remaining),
    );
    const prompt =
      r.model === decisionModel
        ? r.prompt
        : compilePrompt(r.prompt, r.placeholders).render(c);
    const response =
      r.model === decisionModel
        ? await generateDecisions(
            prompt,
            decisionRows ?? [c],
            r.placeholders,
            key,
            signal,
          )
        : provider === "gemini"
          ? await generateGemini(prompt, key, signal, groupSize)
          : await generateText({
              model: createGroq({
                apiKey: key,
                fetch: (url, init) =>
                  fetch(url, { ...init, redirect: "error" }),
              })(r.model),
              prompt,
              maxRetries: 0,
              maxOutputTokens: grouped ? groupedTokens(groupSize) : 1024,
              ...(grouped
                ? {
                    output: Output.object({ schema: groupedSchema }),
                    providerOptions: {
                      groq: {
                        reasoningEffort: "low",
                        structuredOutputs: true,
                        strictJsonSchema: true,
                      },
                    },
                  }
                : {}),
              abortSignal: signal,
            });
    if (!response.text.trim())
      return {
        ...row,
        error: `${name} returned no answer.`,
        transient: grouped || r.model === decisionModel,
        latency: Date.now() - start,
      };
    row.output = response.text.replaceAll("\0", "");
    row.tokensIn = tokenCount(response.usage.inputTokens);
    row.tokensOut = tokenCount(response.usage.outputTokens);
    if (!grouped) row.passed = resultGrader(r)(row.output, c);
  } catch (error) {
    const failure =
      remaining <= 0
        ? { error: "Run time limit reached", stopRun: true }
        : providerFailure(error, name);
    // A provider may reject the entire request at its account size limit.
    // Only retry this error where the scheduler will split the request.
    if (
      r.mode === "large" &&
      grouped &&
      APICallError.isInstance(error) &&
      error.statusCode === 413
    )
      failure.transient = true;
    return { ...row, ...failure, latency: Date.now() - start };
  }
  row.latency = Date.now() - start;
  return row;
}
