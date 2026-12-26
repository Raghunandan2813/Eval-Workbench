// Server and worker only. Sends one question to Claude or OpenAI with the
// person's own key. Errors become fixed sentences: provider messages can
// echo the question or part of the key, so they never reach a page or log.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  aiModels,
  costUsd,
  keyLabel,
  type AiProvider,
  type Effort,
  type Usage,
} from "./ai-test";

export type Ask = {
  question: string;
  effort: Effort;
  // The output limit, thinking included, so it also caps the cost.
  maxTokens: number;
  // For the whole reply, however long the model thinks.
  timeoutMs: number;
  signal?: AbortSignal;
};
export type Finish = "done" | "cut_off" | "refused";
export type Reply =
  | {
      ok: true;
      answer: string;
      finish: Finish;
      usage: Usage;
      costUsd: number;
      ms: number;
    }
  | { ok: false; error: string; retry: boolean; ms: number };
type Answer = { answer: string; finish: Finish; usage: Usage };
class Unusable extends Error {}

// Provider numbers can be missing or malformed even on a good reply.
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;

export async function askModel(
  provider: AiProvider,
  apiKey: string,
  ask: Ask,
  send: typeof fetch = fetch,
): Promise<Reply> {
  const start = Date.now();
  const deadline = AbortSignal.timeout(ask.timeoutMs);
  const signal = ask.signal
    ? AbortSignal.any([ask.signal, deadline])
    : deadline;
  // Pinned, so environment variables can't send the key elsewhere, swap in
  // another account or log the question. No SDK retries: the caller
  // decides. A redirect fails rather than carry the key.
  const shared = {
    apiKey,
    maxRetries: 0,
    timeout: ask.timeoutMs + 5000,
    logLevel: "off" as const,
    fetch: ((url, init) => {
      // The SDKs add *_CUSTOM_HEADERS settings after the key, so the key is
      // set again here, last, and no other account header goes out.
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${apiKey}`);
      for (const name of ["x-api-key", "openai-organization", "openai-project"])
        headers.delete(name);
      return send(url, { ...init, headers, redirect: "error" });
    }) as typeof fetch,
  };
  try {
    const reply =
      provider === "anthropic"
        ? await claude(
            new Anthropic({ ...shared, baseURL: "https://api.anthropic.com" }),
            ask,
            signal,
          )
        : await gpt(
            new OpenAI({
              ...shared,
              baseURL: "https://api.openai.com/v1",
              adminAPIKey: null,
              organization: null,
              project: null,
            }),
            ask,
            signal,
          );
    const ms = Date.now() - start;
    return { ok: true, ...reply, costUsd: costUsd(provider, reply.usage), ms };
  } catch (error) {
    const ms = Date.now() - start;
    return { ok: false, ...failure(provider, error, deadline.aborted), ms };
  }
}

// Streamed, so the same call works for a long answer: Anthropic asks for
// streaming when a reply can take minutes.
async function claude(
  client: Anthropic,
  ask: Ask,
  signal: AbortSignal,
): Promise<Answer> {
  const m = await client.messages
    .stream(
      {
        model: aiModels.anthropic.id,
        max_tokens: ask.maxTokens,
        // Thinking is always on for this model. Effort sets how much.
        output_config: { effort: ask.effort },
        messages: [{ role: "user", content: ask.question }],
      },
      { signal },
    )
    .finalMessage();
  const u = m.usage;
  const stop = m.stop_reason;
  return {
    // Thinking blocks are left out: only the written answer counts.
    answer: m.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join(""),
    finish:
      stop === "refusal"
        ? "refused"
        : stop === "max_tokens" || stop === "model_context_window_exceeded"
          ? "cut_off"
          : "done",
    usage: {
      input: count(u.input_tokens),
      cached: count(u.cache_read_input_tokens),
      cacheWrite: count(u.cache_creation_input_tokens),
      output: count(u.output_tokens),
    },
  };
}

async function gpt(
  client: OpenAI,
  ask: Ask,
  signal: AbortSignal,
): Promise<Answer> {
  const r = await client.responses.create(
    {
      model: aiModels.openai.id,
      input: ask.question,
      reasoning: { effort: ask.effort },
      max_output_tokens: ask.maxTokens,
      // Not kept on OpenAI's side for later lookups.
      store: false,
    },
    { signal },
  );
  if (r.status !== "completed" && r.status !== "incomplete")
    throw new Unusable();
  const messages = r.output.filter((item) => item.type === "message");
  // A reply can add commentary before its final answer. Only the answer
  // counts, which is why this doesn't use the SDK's output_text.
  const finals = messages.filter((m) => m.phase === "final_answer");
  const parts = (finals.length ? finals : messages).flatMap((m) => m.content);
  const answer = parts
    .flatMap((c) => (c.type === "output_text" ? [c.text] : []))
    .join("");
  const u = r.usage;
  const cached = count(u?.input_tokens_details?.cached_tokens);
  const cacheWrite = count(u?.input_tokens_details?.cache_write_tokens);
  return {
    answer,
    finish:
      r.incomplete_details?.reason === "content_filter" ||
      (!answer && parts.some((c) => c.type === "refusal"))
        ? "refused"
        : r.status === "incomplete"
          ? "cut_off"
          : "done",
    usage: {
      // OpenAI counts cached and cache-write tokens inside input_tokens.
      input: Math.max(0, count(u?.input_tokens) - cached - cacheWrite),
      cached,
      cacheWrite,
      output: count(u?.output_tokens),
    },
  };
}

function failure(provider: AiProvider, error: unknown, timedOut: boolean) {
  const name = keyLabel[provider];
  const model = aiModels[provider].name;
  const say = (text: string, retry = false) => ({ error: text, retry });
  if (timedOut)
    return say(`${model} didn't finish within the time limit.`, true);
  if (error instanceof Unusable)
    return say(`${name} returned no usable reply.`, true);
  if (
    !(error instanceof Anthropic.APIError || error instanceof OpenAI.APIError)
  )
    return say(`Couldn't reach ${name}.`, true);
  const { status } = error;
  if (status === undefined) {
    if (
      error instanceof Anthropic.APIUserAbortError ||
      error instanceof OpenAI.APIUserAbortError
    )
      return say("Stopped before an answer arrived.");
    if (
      error instanceof Anthropic.APIConnectionTimeoutError ||
      error instanceof OpenAI.APIConnectionTimeoutError
    )
      return say(`${model} took too long to answer.`, true);
    // An error event partway through a streamed reply has no HTTP status.
    return say(
      error.type
        ? `${name} stopped partway with an error. Try again later.`
        : `Couldn't reach ${name}.`,
      true,
    );
  }
  const code =
    (error instanceof Anthropic.APIError ? error.errorCode : error.code) ?? "";
  const http = `(HTTP ${status})`;
  if (status === 401)
    return say(`${name} rejected the API key ${http}. Check it or replace it.`);
  if (status === 402)
    return say(
      `${name} reported a billing problem ${http}. Check your credit.`,
    );
  if (status === 403)
    return say(
      `${name} refused access ${http}. Check the key's permissions and that ${name} serves your country.`,
    );
  if (status === 404) return say(`This key can't use ${model} ${http}.`);
  if (status === 429) {
    // Checked first: a spend limit can come with OpenAI's quota type.
    if (code.includes("spend_limit"))
      return say(`Your ${name} spend limit has been reached ${http}.`);
    if (
      code === "credit_balance_exhausted" ||
      error.type === "insufficient_quota"
    )
      return say(`Your ${name} account has no credit left ${http}.`);
    return say(
      `${name} rate limit reached ${http}. Try again in a minute.`,
      true,
    );
  }
  if (status >= 500)
    return say(
      `${name} is busy or having a problem ${http}. Try again later.`,
      true,
    );
  // Anthropic answers a request it won't bill with 400, such as when no
  // credit is left. WorkBench's own requests are fixed and valid.
  return say(
    provider === "anthropic" && status === 400
      ? `${name} refused the request ${http}. Check your credit balance and spend limits.`
      : `${name} refused the request ${http}.`,
  );
}
