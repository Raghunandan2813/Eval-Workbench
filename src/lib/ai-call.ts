// Server and worker only. Sends one question to Claude or OpenAI with the
// person's own key. Errors become fixed sentences: provider messages can
// echo the question or part of the key, so they never reach a page or log.
import { setTimeout as wait } from "node:timers/promises";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  costUsd,
  type AiModel,
  type AiProvider,
  type Effort,
  type Usage,
} from "./ai-models";
import { aiModels, codeFee } from "./ai-test";
import { providerLabel } from "./eval";
import { extension, fileType, isPicture } from "./files";

export type Ask = {
  question: string;
  effort: Effort;
  // Another model of the same company. Left out: the one in aiModels.
  model?: AiModel;
  // The output limit, thinking included, so it also caps the cost.
  maxTokens: number;
  // For the whole reply, however long the model thinks.
  timeoutMs: number;
  // How many programs it may run, on the company's own computers, which have
  // no internet access. Left out: none.
  codeRuns?: number;
  // Files it can read. Its programs can open them too.
  files?: { name: string; data: Buffer }[];
  // The JSON its answer must be. Left out: any text.
  schema?: Record<string, unknown>;
  signal?: AbortSignal;
};
export type Finish = "done" | "cut_off" | "refused";
export type Reply =
  | {
      ok: true;
      // The text that holds the final answer.
      answer: string;
      // All it wrote and the code it ran, in order, for people to read.
      whole: string;
      codeRuns: number;
      finish: Finish;
      usage: Usage;
      costUsd: number;
      ms: number;
    }
  | {
      ok: false;
      error: string;
      // What asking again would do. "retry": it may work later. "skip": it
      // won't work for this question. "stop": nor for any other, until the
      // person fixes their key or account.
      next: "retry" | "skip" | "stop";
      // Only at a rate limit: how long the company asked to wait, if it did.
      retryAfter?: string | null;
      // 0 when the company refused it or couldn't be reached. Null when it
      // may have started: a stopped reply doesn't say what it used.
      costUsd: number | null;
      ms: number;
    };
type Answer = Omit<Extract<Reply, { ok: true }>, "ok" | "costUsd" | "ms">;
class Unusable extends Error {}

// Provider numbers can be missing or malformed even on a good reply.
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;

// The parts of a whole reply. A program can print far more than anyone needs,
// so only the end is kept, where the result or the error is.
const part = (title: string, text: unknown) =>
  typeof text === "string" && text.trim() ? [title + text.trim()] : [];
const ran = (code: unknown) => part("Ran this code:\n", code);
const printed = (text = "") => {
  const all = text.trim();
  const end = all.length > 2000 ? "… " + all.slice(-2000) : all;
  return part("It printed:\n", end);
};

export async function askModel(
  provider: AiProvider,
  apiKey: string,
  ask: Ask,
  send: typeof fetch = fetch,
): Promise<Reply> {
  const start = Date.now();
  const model = ask.model ?? aiModels[provider];
  let sent = false;
  let started = false;
  const onStart = () => {
    started = true;
  };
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
      // Not a file on its way to Anthropic, which is free.
      sent ||= /\/(messages|responses)$/.test(String(url));
      return send(url, { ...init, headers, redirect: "error" });
    }) as typeof fetch,
  };
  try {
    const reply =
      provider === "anthropic"
        ? await claude(
            new Anthropic({ ...shared, baseURL: "https://api.anthropic.com" }),
            model.id,
            ask,
            signal,
            onStart,
          )
        : await gpt(
            new OpenAI({
              ...shared,
              baseURL: "https://api.openai.com/v1",
              adminAPIKey: null,
              organization: null,
              project: null,
            }),
            model.id,
            ask,
            signal,
            onStart,
          );
    const fee = reply.codeRuns ? codeFee[provider] : 0;
    return {
      ok: true,
      ...reply,
      costUsd: costUsd(model, reply.usage) + fee,
      ms: Date.now() - start,
    };
  } catch (error) {
    return {
      ok: false,
      ...failure(
        providerLabel[provider],
        model.name,
        error,
        deadline.aborted,
        !!ask.files?.length,
      ),
      costUsd: started || (sent && signal.aborted) ? null : 0,
      ms: Date.now() - start,
    };
  }
}

// Streamed, because a reply can take many minutes. Anthropic sends a ping
// at least every 30 seconds, so the connection never looks dead.
async function claude(
  client: Anthropic,
  model: string,
  ask: Ask,
  signal: AbortSignal,
  onStart: () => void,
): Promise<Answer> {
  // Its programs can open every file. PDFs and pictures it also sees as they
  // are. Anthropic deletes them an hour later.
  const files = await Promise.all(
    (ask.files ?? []).map(async ({ name, data }) => {
      const file = await toFile(data, name, { type: fileType(name) });
      const { id: file_id } = await client.files.upload(
        { file, expires_in_seconds: 3600 },
        { signal },
      );
      const source = { type: "file", file_id } as const;
      const blocks: Anthropic.ContentBlockParam[] = [
        { type: "text", text: `File ${name}:` },
        { type: "container_upload", file_id },
      ];
      if (isPicture(name)) blocks.push({ type: "image", source });
      if (extension(name) === "pdf") blocks.push({ type: "document", source });
      return blocks;
    }),
  );
  const codeRuns = ask.codeRuns || (files.length ? 10 : 0);
  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: files.length
        ? [...files.flat(), { type: "text", text: ask.question }]
        : ask.question,
    },
  ];
  const content: Anthropic.ContentBlock[] = [];
  const usage = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  let container: string | undefined;
  let stop: Anthropic.StopReason | null = null;
  // Anthropic pauses a reply after 10 programs. Sent back unchanged, it goes
  // on, so this is also the only way to limit them.
  for (let left = Math.max(10, codeRuns); left > 0; left -= 10) {
    const m = await client.messages
      .stream(
        {
          model,
          max_tokens: ask.maxTokens,
          // These models think by default. Effort sets how much.
          output_config: {
            effort: ask.effort,
            ...(ask.schema && {
              format: { type: "json_schema", schema: ask.schema },
            }),
          },
          messages,
          ...(codeRuns && {
            tools: [
              { type: "code_execution_20260521", name: "code_execution" },
            ],
            // After each program Claude reads everything before it again.
            // Cached, that costs a twentieth.
            cache_control: { type: "ephemeral" },
            container,
          }),
        },
        { signal },
      )
      .on("connect", onStart)
      .finalMessage();
    usage.input += count(m.usage.input_tokens);
    usage.cached += count(m.usage.cache_read_input_tokens);
    usage.cacheWrite += count(m.usage.cache_creation_input_tokens);
    usage.output += count(m.usage.output_tokens);
    content.push(...m.content);
    messages.push({ role: "assistant", content: m.content });
    container = m.container?.id ?? container;
    stop = m.stop_reason;
    if (stop !== "pause_turn") break;
  }
  return {
    // Thinking blocks are left out: only the written answer counts.
    answer: content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n"),
    whole: content
      .flatMap((b) => {
        if (b.type === "text") return part("", b.text);
        if (b.type === "server_tool_use") {
          const { code, file_text, command } = Object(b.input);
          return ran(code ?? file_text ?? command);
        }
        const { stdout, stderr } = Object("content" in b && b.content);
        return printed([stdout, stderr].filter(Boolean).join("\n"));
      })
      .join("\n\n"),
    // Writing a file isn't running it.
    codeRuns: content.filter(
      (b) =>
        b.type === "server_tool_use" && b.name !== "text_editor_code_execution",
    ).length,
    finish:
      stop === "refusal"
        ? "refused"
        : stop === "max_tokens" ||
            stop === "model_context_window_exceeded" ||
            stop === "pause_turn"
          ? "cut_off"
          : "done",
    usage,
  };
}

// A question that may take long runs in OpenAI's background mode, and this
// asks for the result every few seconds. A model can think for longer than
// Node keeps a silent connection open (5 minutes), and a background reply can
// be cancelled when it's no longer wanted, so it stops costing money.
async function gpt(
  client: OpenAI,
  model: string,
  ask: Ask,
  signal: AbortSignal,
  onStart: () => void,
): Promise<Answer> {
  const start = Date.now();
  // Without this, a reply lists the programs but not what they printed.
  const shown: OpenAI.Responses.ResponseRetrieveParamsNonStreaming =
    ask.codeRuns ? { include: ["code_interpreter_call.outputs"] } : {};
  // OpenAI also puts these files on the computer that runs its programs.
  const files = (ask.files ?? []).flatMap(
    ({ name, data }): OpenAI.Responses.ResponseInputContent[] => {
      const url = `data:${fileType(name)};base64,${data.toString("base64")}`;
      return [
        { type: "input_text", text: `File ${name}:` },
        isPicture(name)
          ? { type: "input_image", image_url: url, detail: "high" }
          : { type: "input_file", filename: name, file_data: url },
      ];
    },
  );
  let r = await client.responses.create(
    {
      model,
      input: files.length
        ? [
            {
              role: "user",
              content: [...files, { type: "input_text", text: ask.question }],
            },
          ]
        : ask.question,
      reasoning: { effort: ask.effort },
      max_output_tokens: ask.maxTokens,
      background: ask.timeoutMs > 240_000,
      // OpenAI deletes it soon after, instead of keeping it for lookups.
      store: false,
      ...(ask.schema && {
        text: {
          format: {
            type: "json_schema",
            name: "answers",
            strict: true,
            schema: ask.schema,
          },
        },
      }),
      ...(ask.codeRuns && {
        tools: [{ type: "code_interpreter", container: { type: "auto" } }],
        max_tool_calls: ask.codeRuns,
        ...shown,
      }),
    },
    { signal },
  );
  onStart();
  const { id } = r;
  try {
    while (r.status === "queued" || r.status === "in_progress") {
      const pause = Math.min(5000, 1000 + (Date.now() - start) / 20);
      await wait(pause, undefined, { signal });
      try {
        r = await client.responses.retrieve(id, shown, { signal });
      } catch (error) {
        // The reply goes on without us, so a dropped or refused check only
        // delays the next one. The time limit still ends it.
        const status = error instanceof OpenAI.APIError && error.status;
        if (signal.aborted || (status && status !== 429 && status < 500))
          throw error;
      }
    }
  } catch (error) {
    await client.responses.cancel(id, { timeout: 10_000 }).catch(() => {});
    throw error;
  }
  if (r.status !== "completed" && r.status !== "incomplete")
    throw new Unusable();
  const messages = r.output.filter((item) => item.type === "message");
  const textOf = (m: OpenAI.Responses.ResponseOutputMessage) =>
    m.content
      .flatMap((c) => (c.type === "output_text" ? [c.text] : []))
      .join("");
  // A reply can add commentary before its final answer. Only the answer
  // counts, which is why this doesn't use the SDK's output_text.
  const finals = messages.filter((m) => m.phase === "final_answer");
  const counted = finals.length ? finals : messages;
  const answer = counted.map(textOf).filter(Boolean).join("\n");
  const u = r.usage;
  const cached = count(u?.input_tokens_details?.cached_tokens);
  const cacheWrite = count(u?.input_tokens_details?.cache_write_tokens);
  return {
    answer,
    whole: r.output
      .flatMap((item) => {
        if (item.type === "message") return part("", textOf(item));
        if (item.type !== "code_interpreter_call") return [];
        const logs = item.outputs?.map((o) =>
          o.type === "logs" ? o.logs : "",
        );
        return [...ran(item.code), ...printed(logs?.join("\n"))];
      })
      .join("\n\n"),
    codeRuns: r.output.filter((item) => item.type === "code_interpreter_call")
      .length,
    finish:
      r.incomplete_details?.reason === "content_filter" ||
      (!answer &&
        counted.some((m) => m.content.some((c) => c.type === "refusal")))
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

function failure(
  name: string,
  model: string,
  error: unknown,
  timedOut: boolean,
  files: boolean,
) {
  type Next = Extract<Reply, { ok: false }>["next"];
  const say = (text: string, next: Next = "stop") => ({ error: text, next });
  if (timedOut)
    return say(`${model} didn't finish within the time limit.`, "retry");
  if (error instanceof Unusable)
    return say(`${name} returned no usable reply.`, "retry");
  const stopped = "Stopped before an answer arrived.";
  if (
    !(error instanceof Anthropic.APIError || error instanceof OpenAI.APIError)
  )
    return error instanceof Error && error.name === "AbortError"
      ? say(stopped, "skip")
      : say(`Couldn't reach ${name}.`, "retry");
  const { status } = error;
  if (status === undefined) {
    if (
      error instanceof Anthropic.APIUserAbortError ||
      error instanceof OpenAI.APIUserAbortError
    )
      return say(stopped, "skip");
    if (
      error instanceof Anthropic.APIConnectionTimeoutError ||
      error instanceof OpenAI.APIConnectionTimeoutError
    )
      return say(`${model} took too long to answer.`, "retry");
    // An error event partway through a streamed reply has no HTTP status.
    return say(
      error.type
        ? `${name} stopped partway with an error. Try again later.`
        : `Couldn't reach ${name}.`,
      "retry",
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
    return {
      ...say(
        `${name} rate limit reached ${http}. Try again in a minute.`,
        "retry",
      ),
      retryAfter: error.headers?.get("retry-after") ?? null,
    };
  }
  if (status >= 500)
    return say(
      `${name} is busy or having a problem ${http}. Try again later.`,
      "retry",
    );
  // Anthropic answers a request it won't bill with 400, such as when no
  // credit is left. WorkBench's own requests are fixed and valid, but a file
  // may not be.
  const file = files ? " A file may be damaged or locked with a password." : "";
  return error instanceof Anthropic.APIError && status === 400
    ? say(
        `${name} refused the request ${http}. Check your credit balance and spend limits.${file}`,
      )
    : say(`${name} refused the request ${http}.${file}`, "skip");
}
