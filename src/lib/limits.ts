import { decisionModel } from "./eval";
export const MAX_CASES = 10_000;
export const BATCH_SIZE = 50;
// Distinct from the 50-row display/checkpoint window.
export const QUESTIONS_PER_REQUEST = 20;
export const LARGE_GROUP_SIZE = 500;
export const evaluationModes = ["independent", "grouped", "large"] as const;
export type EvaluationMode = (typeof evaluationModes)[number];
export function groupLimit(mode?: EvaluationMode, model?: string) {
  if (mode === "large")
    return model === decisionModel ? 1000 : LARGE_GROUP_SIZE;
  return mode === "grouped" ? QUESTIONS_PER_REQUEST : 1;
}
// Leave room for the multipart form and action metadata.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const CASE_RANGE = "1–" + MAX_CASES.toLocaleString("en-US");
export const FILE_LIMIT = "4 MiB";
export const DEFAULT_DAILY_CASES = 10_000;
// The free try without an account; lib/guest.ts explains it. A free
// dataset and its results are deleted GUEST_HOURS after the upload, and
// can be graded GUEST_RUNS times a day.
export const GUEST_HOURS = 24;
export const GUEST_MAX_ROWS = 200;
export const GUEST_MAX_BYTES = 1024 * 1024;
export const GUEST_FILE_LIMIT = "1 MiB";
export const GUEST_RUNS = 10;
export const DEFAULT_RPM = 8;
export const MAX_PARALLEL = 32;
// Review task: what has to be handed in, and why a finding is fine.
export const MAX_DELIVERABLE = 300;
export const MAX_NOTE = 500;
