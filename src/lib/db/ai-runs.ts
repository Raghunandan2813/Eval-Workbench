// Worker only. Answers and grades dataset rows with an OpenAI or Claude
// model, on the account's own key. runner.ts does this for Groq and Gemini,
// and chatbot.ts for a person's own chatbot.
import { randomUUID } from "node:crypto";
import { askModel, type Reply } from "../ai-call";
import { requestLimits, requestMostUsd, type AiModel } from "../ai-models";
import { waitSeconds } from "../chatbot";
import { LONG_WAIT_SECONDS, MAX_ANSWER_CHARS, waitText } from "../connections";
import { resultGrader } from "../decisions";
import { providerLabel } from "../eval";
import { evaluateRequests } from "../grouped";
import { compilePrompt } from "../prompt";
import { answerSchema, type evaluate, type Evaluation } from "../runner";
import { personalKey } from "./provider-keys";
import type { Dataset, Run } from "./schema";
import {
  micros,
  monthlyLimitUsd,
  releaseSpend,
  reserveSpend,
  spendKey,
} from "./spend";
import type { Database } from "./store";

// What a reply means for its rows and for the rest of the run.
function read(
  model: AiModel,
  reply: Reply,
  grouped: boolean,
): Partial<Evaluation> {
  if (!reply.ok) {
    const wait =
      reply.retryAfter === undefined ? 0 : waitSeconds(reply.retryAfter, 60);
    // A long wait needs a person, not a retry hours later. Say how long.
    const long = wait > LONG_WAIT_SECONDS;
    return {
      error: long
        ? `${providerLabel[model.provider]} rate limit reached (HTTP 429). Try again in ${waitText(wait)}.`
        : reply.error,
      stopRun: reply.next === "stop" || long,
      // A reply that ran out of time was probably billed. Don't pay twice for
      // the same row. A group is asked again in smaller parts, which can work.
      transient: reply.next === "retry" && (grouped || reply.costUsd !== null),
      retryAfterSeconds: Math.min(wait, 86_400),
    };
  }
  const { usage: u, finish } = reply;
  const output = reply.answer
    .replaceAll("\0", "")
    .slice(0, grouped ? undefined : MAX_ANSWER_CHARS);
  const problem =
    finish === "refused"
      ? "declined to answer."
      : finish === "cut_off"
        ? "reached its limit before finishing its answer."
        : output.trim()
          ? null
          : "returned no answer.";
  return {
    tokensIn: u.input + u.cached + u.cacheWrite,
    tokensOut: u.output,
    ...(problem
      ? { error: `${model.name} ${problem}`, transient: grouped }
      : { output }),
  };
}

export async function aiRows(
  conn: Database,
  run: Run & { owner: string },
  model: AiModel,
  items: Dataset["cases"],
  sizes: number[],
): Promise<Evaluation[]> {
  const key = await personalKey(
    conn,
    run.owner,
    model.provider,
    run.providerKeyId ?? "",
  );
  const grade = resultGrader(run);
  const month = spendKey(run.owner);
  let most = 0;
  let spent = 0;
  // Set aside the most these requests can cost, so the limit holds even with
  // several workers. They all start at once, so by the time this runs each
  // has added its part to `most`. What they didn't use is given back below.
  const kept = Promise.resolve().then(() => reserveSpend(conn, month, most));

  // One request: a row, or a group that grouped.ts wrote as one prompt.
  const ask: typeof evaluate = async (r, item, _ms, _key, size = 1) => {
    const row: Evaluation = {
      id: randomUUID(),
      runId: r.id,
      caseId: item.id,
      output: "",
      passed: false,
      error: null,
      latency: 0,
      tokensIn: 0,
      tokensOut: 0,
    };
    const stop = (error: string) => ({ ...row, error, stopRun: true });
    if (!key)
      return stop(
        `Your ${providerLabel[model.provider]} key is no longer available. Check API keys and start a new run.`,
      );
    const prompt = compilePrompt(r.prompt, r.placeholders).render(item);
    // Anthropic refuses a blank message as it refuses an unpaid account.
    if (!prompt.trim())
      return { ...row, error: "This row has no text to send." };
    const cap = micros(requestMostUsd(model, Buffer.byteLength(prompt), size));
    most += cap;
    if (!(await kept))
      return stop(
        `This run stopped because it could pass your $${monthlyLimitUsd()} limit for this month.`,
      );
    const reply = await askModel(model.provider, key, {
      question: prompt,
      model,
      ...requestLimits(size),
      schema: size > 1 ? answerSchema : undefined,
    });
    spent += reply.costUsd === null ? cap : micros(reply.costUsd);
    const answered = {
      ...row,
      ...read(model, reply, size > 1),
      latency: reply.ms,
    };
    return {
      ...answered,
      passed: !answered.error && grade(answered.output, item),
    };
  };
  const rows = await evaluateRequests(run, items, sizes, ask);
  // The answers are paid for, so they're kept even if this fails. The money
  // then just stays counted.
  if (await kept) await releaseSpend(conn, month, most - spent).catch(() => {});
  return rows;
}
