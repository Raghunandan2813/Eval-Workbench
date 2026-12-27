import { createHash } from "node:crypto";

// A retry has the same owner, form nonce and normalized payload. The nonce
// alone is client controlled, so never use it as a database key. Retain the
// existing UUID-shaped public IDs for redirects and saved links.
export function submissionId(
  kind: "d" | "r" | "q" | "t",
  owner: string,
  nonce: string,
  payload: unknown,
) {
  const bytes = createHash("sha256")
    .update(JSON.stringify([kind, owner, nonce, payload]))
    .digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const h = bytes.toString("hex", 0, 16);
  return `${kind}-${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
