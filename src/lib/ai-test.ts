// Test against AI: the models a question is tried on, what a try may use and
// what the tries add up to. No SDK or database imports, so pages can load
// it. ai-call.ts makes the calls and db/ai-worker.ts runs them.
import { NO_ANSWER } from "./ai-check";
import {
  aiProviders,
  costUsd,
  haiku,
  opus,
  sol,
  type AiModel,
  type AiProvider,
  type Effort,
} from "./ai-models";

export const aiModels: Record<AiProvider, AiModel> = {
  anthropic: opus,
  openai: sol,
};
// Compares answers that code can't, such as formulas and words.
export const judgeModel = haiku;

// The cheaper model goes first. The next one only runs if it's wrong.
export const tryOrder: AiProvider[] = ["openai", "anthropic"];
// What one try may use. Low effort would make a question look harder than
// it is; the token and time limits also cap what a try can cost.
export const tryLimits = {
  effort: "high",
  maxTokens: 64_000,
  timeoutMs: 20 * 60_000,
  // Programs it may run, when the question allows code.
  codeRuns: 20,
} as const satisfies {
  effort: Effort;
  maxTokens: number;
  timeoutMs: number;
  codeRuns: number;
};
// What the computer that runs a try's code costs. OpenAI charges for 20
// minutes at a time. Anthropic's is free for the first 1,550 hours a month.
export const codeFee: Record<AiProvider, number> = {
  openai: 0.03,
  anthropic: 0,
};
// A typical try at high effort, in dollars. The first real ones by GPT-6.2 Sol
// cost $0.02 to $0.10. Claude's is a guess: in Artificial Analysis's averages
// on 24 Dec 2026, a task costs about four times as much with it.
export const typicalTry: Record<AiProvider, number> = {
  openai: 0.05,
  anthropic: 0.2,
};
export const MAX_QUESTION = 20_000;
export const MAX_TRIES = 10;
// The end of a long reply is kept, because the answer comes last.
export const MAX_REPLY = 100_000;
// A question's address, as submission.ts makes it.
export const isTestId = (id: string) => /^q-[0-9a-f-]{36}$/.test(id);

// The question as a model gets it. The expert's answer is never in it.
export const askText = (question: string, runCode: boolean) => `${question}

---
Work on this for as long as you need. ${
  runCode
    ? "You can run Python code, without internet access, to work out or check your answer."
    : "You can't run code or look anything up."
} Then finish with one line that starts with "Answer:" and has only your final answer after it. If the answer is a number, write it in digits, or as a fraction such as a/b. If you can't work out a final answer, write "Answer: ${NO_ANSWER}".`;

// What one try costs at most, set aside before it starts: every output token
// it may use, at most one input token per byte, those of a task's files, and a
// cent for the check.
// After each program a model reads all its work so far again, at the low
// price for text it has seen. With code this is a high estimate, not a
// promise: Anthropic's token limit is for each step, so Claude gets half as
// much again, and the time limit ends it.
export function worstCaseUsd(
  provider: AiProvider,
  question: string,
  runCode: boolean,
  fileTokens = 0,
) {
  const text = new TextEncoder().encode(askText(question, runCode));
  const asked = text.length + fileTokens;
  const { maxTokens, codeRuns } = tryLimits;
  const output =
    runCode && provider === "anthropic" ? maxTokens * 1.5 : maxTokens;
  const tokens = costUsd(aiModels[provider], {
    input: 0,
    cached: runCode ? codeRuns * (asked + output) : 0,
    cacheWrite: runCode ? asked + output : asked,
    output,
  });
  return tokens + (runCode ? codeFee[provider] : 0) + 0.01;
}

// waiting: runs only if the model before it is wrong. queued: in line for
// the worker. done: the model replied. failed: no usable reply.
export type TryStatus = "waiting" | "queued" | "running" | "done" | "failed";
// Of a done try. none: it gave no answer, such as one that was cut off or
// that only says how to find it. check: nobody could compare the answers yet,
// so the expert does.
export type TryVerdict = "solved" | "wrong" | "none" | "check";
export type Try = {
  id: string;
  provider: AiProvider;
  model: string;
  status: TryStatus;
  verdict: TryVerdict | null;
  checkedBy: "code" | "judge" | "you" | null;
};

// 45 s, or 3 min 05 s.
export function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60
    ? `${s} s`
    : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}
export const modelName = (t: Pick<Try, "provider" | "model">) =>
  aiModels[t.provider].id === t.model ? aiModels[t.provider].name : t.model;
export const isOpen = (t: Pick<Try, "status">) =>
  t.status === "queued" || t.status === "running";

const list = (names: string[]) =>
  names.length > 1
    ? names.slice(0, -1).join(", ") + " and " + names.at(-1)
    : (names[0] ?? "");
export type Outcome = {
  // passed: only a task's check, in task.ts.
  state: "testing" | "solved" | "stumped" | "passed" | "check" | "unknown";
  label: string;
  text: string;
};
// What all tries of a question add up to. Solved once is solved: a question
// only stumps a model that has never got it right. A try that was cut off,
// refused or failed says nothing about the question.
export function outcome(tries: Omit<Try, "id" | "checkedBy">[]): Outcome {
  const names = (picked: typeof tries) => [...new Set(picked.map(modelName))];
  const done = tries.filter((t) => t.status === "done");
  const solved = names(done.filter((t) => t.verdict === "solved"));
  const open = tries.filter(isOpen);
  if (open.length)
    return {
      state: "testing",
      label: "Testing",
      text: `${list(names(open))} ${names(open).length > 1 ? "are" : "is"} working on it. You can leave this page and come back.`,
    };
  if (solved.length)
    return {
      state: "solved",
      label: `Solved by ${list(solved)}`,
      text: "AI can already answer this. Make it harder and test it again.",
    };
  if (done.some((t) => t.verdict === "check"))
    return {
      state: "check",
      label: "Needs your check",
      text: "WorkBench couldn’t compare the two answers by itself. Tell it below if the AI’s answer is right.",
    };
  const wrong = done.filter((t) => t.verdict === "wrong");
  const stumped = names(wrong);
  if (stumped.length) {
    const others = aiProviders.filter(
      (p) => !wrong.some((t) => t.provider === p),
    );
    const luck = wrong.length <= stumped.length;
    return {
      state: "stumped",
      label: `Stumped ${others.length ? list(stumped) : "both"}`,
      text: [
        others.length
          ? `${list(others.map((p) => aiModels[p].name))} hasn’t given an answer yet.`
          : `${list(stumped)} both got it wrong.`,
        luck && "One try can be luck, so test again to be sure.",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  return {
    state: "unknown",
    label: "No result yet",
    text: "No try gave a result. See why below, then try again.",
  };
}
