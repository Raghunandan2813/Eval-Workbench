// The free try: one dataset without an account, graded instantly. A
// visitor gets a random token in an HTTP-only cookie. The database keeps
// only a hash of it as the owner of the visitor's rows, so a copy of the
// database can't be used to open them, and no Supabase account is made,
// so the free try never counts toward the account limit. The limits are
// in ./limits.ts, where the upload form can read them.
import { createHash, randomBytes } from "node:crypto";
import type { Access } from "./access";
import { GUEST_HOURS, GUEST_RUNS } from "./limits";

export const GUEST_COOKIE = "ew-guest";
// One upload a day keeps simultaneous uploads to one dataset, and a guest
// who already has a dataset can't upload another on a later day either.
export const guestAccess: Access = {
  role: "member",
  runs: GUEST_RUNS,
  uploads: 1,
};
const prefix = "guest:";
export const isGuestOwner = (owner: string) => owner.startsWith(prefix);

// 32 random bytes: as hard to guess as a session token.
export const newGuestToken = () => randomBytes(32).toString("base64url");
const shape = /^[A-Za-z0-9_-]{43}$/;
// The owner ID for a cookie's token, or null for a missing or altered one.
export function guestOwner(token: string | undefined): string | null {
  if (!token || !shape.test(token)) return null;
  return prefix + createHash("sha256").update(token).digest("hex").slice(0, 32);
}

// When a free dataset uploaded at `createdAt` is deleted.
export const guestExpiry = (createdAt: string) =>
  Date.parse(createdAt) + GUEST_HOURS * 3_600_000;
// "in 23 hours", "in 1 hour", "in 40 minutes" or "in 1 minute".
export function guestTimeLeft(createdAt: string, now = Date.now()) {
  const minutes = Math.max(
    1,
    Math.ceil((guestExpiry(createdAt) - now) / 60_000),
  );
  if (minutes < 60)
    return "in " + minutes + (minutes === 1 ? " minute" : " minutes");
  const hours = Math.floor(minutes / 60);
  return "in " + hours + (hours === 1 ? " hour" : " hours");
}
