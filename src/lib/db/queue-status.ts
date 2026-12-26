import { aiRunModel } from "../ai-models";
import { decisionModel, isChatbot, models } from "../eval";
import type { EvaluationMode } from "../limits";
import type { Run } from "./schema";

export const runChannel = "workbench_runs";

// The original worker claims only the three unprefixed states and always
// uses workspace Groq. Keep newer jobs out of its reach even after a retry
// or a worker restart. Grouped jobs must also exclude single-question
// workers. Preserve the mode on completion so comparisons can label it.
const active = ["queued", "running", "retrying"] as const;
type Active = (typeof active)[number];
const prefix = "v2:";
const groupedPrefix = "grouped:";
// Older grouped workers must not silently process a 500-row request as 25 calls.
const largePrefix = "large:";
// A text-only worker must never claim a native Decisions API job.
const decisionPrefix = "decision:";
// A worker without connection support must never claim a chatbot job.
// Chatbot runs send one message per request.
const chatbotPrefix = "chatbot:";
// Nor may one that can't call OpenAI and Claude claim their jobs.
const aiPrefix = "ai:";
function stripWorkerPrefix(status: string) {
  const own = [decisionPrefix, chatbotPrefix, aiPrefix].find((p) =>
    status.startsWith(p),
  );
  return own ? status.slice(own.length) : status;
}
export function statusMode(status: string): EvaluationMode {
  status = stripWorkerPrefix(status);
  if (status.startsWith(largePrefix)) return "large";
  return status.startsWith(groupedPrefix) ? "grouped" : "independent";
}
export const claimableStatuses = active.flatMap((s) => [
  prefix + s,
  chatbotPrefix + s,
  ...["", groupedPrefix, largePrefix].flatMap((group) => [
    group + s,
    decisionPrefix + group + s,
    aiPrefix + group + s,
  ]),
]);
export const completedStatuses = [
  "completed",
  groupedPrefix + "completed",
  largePrefix + "completed",
];

export function queueStatus(
  run: Pick<Run, "model" | "providerKeyId" | "status" | "mode">,
  state: Active | "completed" | "failed",
) {
  const ended = state === "completed" || state === "failed";
  if (isChatbot(run.model)) return ended ? state : chatbotPrefix + state;
  const mode = run.mode ?? statusMode(run.status);
  const group =
    mode === "large" ? largePrefix : mode === "grouped" ? groupedPrefix : "";
  if (!ended && run.model === decisionModel)
    return decisionPrefix + group + state;
  if (!ended && aiRunModel(run.model)) return aiPrefix + group + state;
  if (ended || group) return group + state;
  const legacyGroq = run.model === models[0] || run.model === models[1];
  return legacyGroq &&
    run.providerKeyId == null &&
    !run.status.startsWith(prefix)
    ? state
    : prefix + state;
}

export function displayStatus(status: string) {
  status = stripWorkerPrefix(status);
  if (status.startsWith(largePrefix)) return status.slice(largePrefix.length);
  if (status.startsWith(groupedPrefix))
    return status.slice(groupedPrefix.length);
  return status.startsWith(prefix) ? status.slice(prefix.length) : status;
}
