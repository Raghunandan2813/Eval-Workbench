export const MAX_CASES = 10_000;
export const BATCH_SIZE = 50;
// Leave room for the multipart form and action metadata.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const CASE_RANGE = "1–" + MAX_CASES.toLocaleString("en-US");
export const FILE_LIMIT = "4 MiB";
export const DEFAULT_DAILY_CASES = 10_000;
export const DEFAULT_RPM = 8;
