// What the owner of an access token may do. A token works without a
// browser session, so the account is read with the server's Supabase
// secret key, like sign-in reads it: a paused or deleted account stops
// its tokens within a minute.
import { z } from "zod";
import { workspaceAccess, type Access } from "./access";

const account = z.object({
  email_confirmed_at: z.string().nullish(),
  banned_until: z.string().nullish(),
  app_metadata: z.record(z.string(), z.unknown()).nullish(),
});
// "missing": no such account, or its email isn't confirmed. "unavailable":
// it couldn't be checked, so the API says to try again and never guesses.
export type OwnerAccess = { access: Access } | "missing" | "unavailable";

// Keep answers for a minute, so a check every 20 seconds asks Supabase
// about once a minute per account. Failed checks aren't kept.
const KEEP_MS = 60_000;
const MAX_KEPT = 1000;
const kept = new Map<string, { until: number; value: Promise<OwnerAccess> }>();

async function lookUp(owner: string): Promise<OwnerAccess> {
  const url = process.env.SUPABASE_URL,
    secret = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secret) return "unavailable";
  try {
    const res = await fetch(
      url + "/auth/v1/admin/users/" + encodeURIComponent(owner),
      {
        headers: { apikey: secret, Authorization: "Bearer " + secret },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) {
      // Free the connection without reading the body.
      await res.body?.cancel();
      return res.status === 404 ? "missing" : "unavailable";
    }
    const user = account.safeParse(await res.json());
    if (!user.success) return "unavailable";
    const { email_confirmed_at, banned_until, app_metadata } = user.data;
    if (!email_confirmed_at) return "missing";
    if (banned_until && Date.parse(banned_until) > Date.now())
      return { access: { role: "disabled" } };
    return { access: workspaceAccess(app_metadata ?? {}) };
  } catch {
    return "unavailable";
  }
}

export function ownerAccess(
  owner: string,
  now = Date.now(),
): Promise<OwnerAccess> {
  const hit = kept.get(owner);
  if (hit && hit.until > now) return hit.value;
  kept.delete(owner);
  // The oldest answer goes first when the list is full.
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
  const entry = { until: now + KEEP_MS, value: lookUp(owner) };
  kept.set(owner, entry);
  void entry.value.then((value) => {
    if (value === "unavailable" && kept.get(owner) === entry)
      kept.delete(owner);
  });
  return entry.value;
}
