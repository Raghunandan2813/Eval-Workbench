// Server and background worker only. Sends test messages to a chatbot
// connection and grades its answers.
import { randomUUID } from "node:crypto";
import { HttpFailure, post, type FailureKind } from "./chatbot-http";
import {
  chatbotRequest,
  openaiAnswer,
  readReply,
  waitText,
  LONG_WAIT_SECONDS,
  MAX_ANSWER_CHARS,
  MAX_MESSAGE_BYTES,
  type ChatbotTarget,
} from "./connections";
import { compilePrompt } from "./prompt";
import { resultGrader } from "./decisions";
import type { Dataset, Run } from "./db/schema";
import type { Evaluation } from "./runner";

// Tests replace post to answer without a network.
export const transport = { post };

type Failure = Pick<
  Evaluation,
  "error" | "stopRun" | "transient" | "retryAfterSeconds"
>;
export type Reply =
  | { answer: string; tokensIn: number; tokensOut: number; latency: number }
  | { failure: Failure; latency: number };

// A Retry-After header, in seconds or as a date.
export function waitSeconds(raw: string | null, fallback: number) {
  const value = raw?.trim();
  const seconds =
    value && /^\d+(\.\d+)?$/.test(value)
      ? Number(value)
      : value
        ? (Date.parse(value) - Date.now()) / 1000
        : NaN;
  return Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds)
    : fallback;
}

// Fixed messages only. A chatbot's error reply is never read or saved,
// because it could repeat the key or a customer's message.
function statusFailure(
  status: number,
  retryAfter: string | null,
  target: ChatbotTarget,
): Failure {
  const http = `(HTTP ${status})`;
  if (status === 429 || status === 503) {
    const wait = waitSeconds(retryAfter, status === 429 ? 60 : 10);
    const reason =
      status === 429
        ? `The chatbot's rate limit was reached ${http}.`
        : `The chatbot is temporarily unavailable ${http}.`;
    // A long wait needs a person, not an unattended retry hours later. Say
    // how long, because a used-up daily limit is not fixed by a lower pace.
    if (wait > LONG_WAIT_SECONDS)
      return {
        error: `${reason} It asked WorkBench to wait ${waitText(wait)}. ${
          status === 429
            ? "Try again after that, or raise the chatbot's limit."
            : "Try again after that."
        }`,
        stopRun: true,
        retryAfterSeconds: Math.min(wait, 86400),
      };
    // Saved only once retries run out, or when another row stops the run.
    return {
      error:
        status === 429
          ? `${reason} Lower its messages per minute in Connections, or check whether its daily limit is used up.`
          : reason,
      retryAfterSeconds: wait,
    };
  }
  if (status === 408 || status === 425 || status >= 500)
    return { error: `The chatbot could not answer ${http}.`, transient: true };
  if (status >= 300 && status < 400)
    return {
      error: `The chatbot address redirected ${http}. Use the final address in Connections.`,
      stopRun: true,
    };
  if (status === 401 || status === 403)
    return {
      error: `The chatbot rejected the key ${http}. Check the key in Connections.`,
      stopRun: true,
    };
  if (status === 404 || status === 405 || status === 410)
    return {
      error:
        target.format === "openai"
          ? `Not found ${http}. Check the chatbot address and model in Connections.`
          : `Not found ${http}. Check the chatbot address in Connections.`,
      stopRun: true,
    };
  return { error: `The chatbot refused this message ${http}.` };
}

const failures: Record<FailureKind, (seconds: number) => Failure> = {
  blocked: () => ({
    error:
      "This address points to a private network. Use a public HTTPS address.",
    stopRun: true,
  }),
  dns: () => ({
    error: "The chatbot address could not be found. Check it in Connections.",
    stopRun: true,
  }),
  dns_temporary: () => ({
    error: "Could not look up the chatbot address.",
    transient: true,
  }),
  timeout: (seconds) => ({
    error: `The chatbot did not reply within ${seconds} seconds.`,
    transient: true,
  }),
  tls: () => ({
    error: "The chatbot's HTTPS certificate could not be verified.",
    stopRun: true,
  }),
  too_large: () => ({ error: "The chatbot's reply was larger than 1 MB." }),
  unreadable: () => ({ error: "The chatbot's reply could not be read." }),
  network: () => ({
    error: "Could not connect to the chatbot.",
    transient: true,
  }),
};

const invalidBody =
  "This connection's request body is invalid. Fix it in Connections.";

async function send(
  target: ChatbotTarget,
  build: ReturnType<typeof chatbotRequest>,
  message: string,
): Promise<Reply> {
  const body = build.body(message);
  if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES)
    return {
      failure: { error: "This message is larger than 1 MB." },
      latency: 0,
    };
  const start = Date.now();
  try {
    const reply = await transport.post(target.url, build.headers, body, {
      timeoutMs: target.timeoutMs,
    });
    const latency = Date.now() - start;
    if (reply.status < 200 || reply.status >= 300)
      return {
        failure: statusFailure(reply.status, reply.retryAfter, target),
        latency,
      };
    const read = readReply(target, reply.body);
    if (!read)
      return {
        failure: {
          error: `The chatbot's reply has no answer at ${
            target.format === "openai" ? openaiAnswer : target.settings.answer
          }.`,
        },
        latency,
      };
    const answer = read.answer.replaceAll("\0", "").slice(0, MAX_ANSWER_CHARS);
    if (!answer.trim())
      return {
        failure: { error: "The chatbot returned an empty answer." },
        latency,
      };
    return { ...read, answer, latency };
  } catch (error) {
    const kind = error instanceof HttpFailure ? error.kind : "network";
    return {
      failure: failures[kind](Math.round(target.timeoutMs / 1000)),
      latency: Date.now() - start,
    };
  }
}

// One message from the Test button, with no grading.
export async function probeChatbot(target: ChatbotTarget, message: string) {
  try {
    return await send(target, chatbotRequest(target), message);
  } catch {
    return { failure: { error: invalidBody }, latency: 0 } satisfies Reply;
  }
}

// Answers and grades one row at a time. The prompt and request template
// are prepared once per group. A problem with the connection, such as a
// change after the run started, stops the run on every row.
export function chatbotAsker(run: Run, target: ChatbotTarget | string) {
  let problem = typeof target === "string" ? target : null;
  let build: ReturnType<typeof chatbotRequest> | null = null;
  if (typeof target !== "string") {
    try {
      build = chatbotRequest(target);
    } catch {
      problem = invalidBody;
    }
  }
  const message = compilePrompt(run.prompt, run.placeholders);
  const grade = resultGrader(run);
  return async (item: Dataset["cases"][number]): Promise<Evaluation> => {
    const row = {
      id: randomUUID(),
      runId: run.id,
      caseId: item.id,
      output: "",
      passed: false,
      error: null as string | null,
      latency: 0,
      tokensIn: 0,
      tokensOut: 0,
    };
    if (problem || !build || typeof target === "string")
      return { ...row, error: problem ?? invalidBody, stopRun: true };
    const reply = await send(target, build, message.render(item));
    if ("failure" in reply)
      return { ...row, ...reply.failure, latency: reply.latency };
    return {
      ...row,
      output: reply.answer,
      tokensIn: reply.tokensIn,
      tokensOut: reply.tokensOut,
      latency: reply.latency,
      passed: grade(reply.answer, item),
    };
  };
}
