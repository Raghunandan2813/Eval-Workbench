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
export const DEFAULT_RPM = 8;
export const MAX_PARALLEL = 32;
