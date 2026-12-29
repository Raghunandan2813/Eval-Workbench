import { cache } from "react";
import { configuredSite } from "./site";
import { isIP } from "node:net";
import { workspaceAccess } from "./access";
import { claimGuest, guestDataset } from "./db/guests";
import { db } from "./db/store";
import { GUEST_COOKIE, guestAccess, guestOwner } from "./guest";
import { cookies, headers } from "next/headers";
import { createClient, type SupportedStorage } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { z } from "zod";
export const sessionName = "ew-session";
export const recoveryName = "ew-recovery";
export const flowName = (flow: "google" | "recovery" | "signup") =>
  "ew-pkce-" + flow;
export const cookieBase = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/",
} as const;

// The visitor's address as reported by Vercel or the Caddy proxy, which
// replace any value the browser sends. Do not expose `next start` directly.
export async function clientAddress() {
  const h = await headers();
  const first = (h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "")
    .split(",")[0]
    .trim();
  return isIP(first) ? first : null;
}

// The public origin used in Google and password reset links. Supabase only
// redirects to its configured site URL host and allowed redirect URLs.
export async function siteOrigin() {
  const site = configuredSite();
  if (site) return site;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto =
    h.get("x-forwarded-proto") ??
    (process.env.NODE_ENV === "production" ? "https" : "http");
  return proto + "://" + host;
}

export function authClient(ip?: string | null, storage?: SupportedStorage) {
  const url = process.env.SUPABASE_URL,
    secret = process.env.SUPABASE_SECRET_KEY,
    key = secret || process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key || !process.env.DATABASE_URL)
    throw Error("Configure Supabase Auth and DATABASE_URL together.");
  return createClient(url, key, {
    // Supabase limits sign-in, sign-up and reset requests per IP address.
    // Forwarding the visitor's address gives each person their own allowance
    // instead of sharing the server's. Supabase accepts it with a secret key.
    global: secret && ip ? { headers: { "sb-forwarded-for": ip } } : undefined,
    auth: storage
      ? {
          flowType: "pkce",
          storage,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        }
      : {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
  });
}

// One PKCE step for Google, email confirmation or a password reset. The verifier stays in
// an HTTP-only cookie between the redirect and the callback, so only the
// browser that started the flow can complete it.
const flowState = z.record(z.string(), z.string());
export function pkceClient(ip: string | null, saved?: string) {
  const items = new Map<string, string>();
  try {
    if (saved)
      for (const [k, v] of Object.entries(
        flowState.parse(JSON.parse(Buffer.from(saved, "base64url").toString())),
      ))
        items.set(k, v);
  } catch {
    // An altered or stale cookie simply fails the code exchange.
  }
  const client = authClient(ip, {
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
  });
  const save = () =>
    Buffer.from(JSON.stringify(Object.fromEntries(items))).toString(
      "base64url",
    );
  return { client, save };
}

type Tokens = { access_token: string; refresh_token: string };
export async function startSession(session: {
  access_token: string;
  expires_in: number;
  user?: { id: string };
}) {
  const jar = await cookies();
  jar.set(sessionName, session.access_token, {
    ...cookieBase,
    // setSession reports a fractional lifetime; Max-Age must be whole seconds.
    maxAge: Math.max(0, Math.floor(session.expires_in)),
  });
  // A free try in this browser moves into the account, whichever way the
  // person signed in. If moving fails, the cookie stays and the next
  // sign-in tries again; signing in itself never fails because of it.
  const guest = guestOwner(jar.get(GUEST_COOKIE)?.value);
  if (guest && session.user)
    try {
      await claimGuest(guest, session.user.id);
      jar.delete(GUEST_COOKIE);
    } catch {}
}
// A reset link signs the person in only far enough to choose a new password.
export async function saveRecovery({ access_token, refresh_token }: Tokens) {
  (await cookies()).set(
    recoveryName,
    Buffer.from(JSON.stringify([access_token, refresh_token])).toString(
      "base64url",
    ),
    { ...cookieBase, maxAge: 15 * 60 },
  );
}
export function readRecovery(value?: string): Tokens | null {
  try {
    const [access_token, refresh_token] = z
      .tuple([z.string().min(1), z.string().min(1)])
      .parse(JSON.parse(Buffer.from(value ?? "", "base64url").toString()));
    return { access_token, refresh_token };
  } catch {
    return null;
  }
}
// The email an access token belongs to, to show on the reset form. Display
// only: the token came from Supabase through the callback, and Supabase
// checks it again when the password is saved. Unreadable gives null.
const tokenClaims = z.object({ email: z.email().max(254) });
export function tokenEmail(accessToken: string) {
  try {
    const payload = Buffer.from(accessToken.split(".")[1] ?? "", "base64url");
    const claims = tokenClaims.safeParse(JSON.parse(payload.toString()));
    return claims.success ? claims.data.email : null;
  } catch {
    return null;
  }
}

// Share the provider settings lookup between the auth pages and registration.
// Supabase's email auto-confirm mode doesn't use PKCE.
const defaults = { google: false, autoConfirm: false };
let settings: { until: number; value: Promise<typeof defaults> } | undefined;
export function authSettings() {
  const url = process.env.SUPABASE_URL,
    key =
      process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return Promise.resolve(defaults);
  if (settings && settings.until > Date.now()) return settings.value;
  const entry = {
    until: Date.now() + 30_000,
    value: fetch(url + "/auth/v1/settings", {
      headers: { apikey: key },
      cache: "no-store",
      signal: AbortSignal.timeout(2500),
    })
      .then(async (res) => {
        if (!res.ok) return defaults;
        const data = await res.json();
        entry.until = Date.now() + 5 * 60_000;
        return {
          google: data?.external?.google === true,
          autoConfirm: data?.mailer_autoconfirm === true,
        };
      })
      .catch(() => defaults),
  };
  settings = entry;
  return entry.value;
}

export async function googleEnabled() {
  return (await authSettings()).google;
}

export const account = cache(async () => {
  if (!process.env.DATABASE_URL) {
    const host = (await headers()).get("host") || "";
    if (
      process.env.VERCEL ||
      process.env.SUPABASE_URL ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
      (process.env.NODE_ENV === "production" && process.env.LOCAL_DEMO !== "1")
    )
      throw Error("Hosted workspaces require a database and authentication.");
    return { id: "local", email: "Local storage", access: workspaceAccess({}) };
  }
  const token = (await cookies()).get(sessionName)?.value;
  if (!token) return null;
  const {
    data: { user },
  } = await authClient(await clientAddress()).auth.getUser(token);
  return user?.email_confirmed_at
    ? {
        id: user.id,
        email: user.email,
        access: workspaceAccess(user.app_metadata),
      }
    : null;
});
export async function requiredAccount() {
  const user = await account();
  if (!user) redirect("/");
  return user;
}

// A visitor's free dataset, when no one is signed in and the cookie's
// dataset still exists. ./guest.ts explains the free try.
export const guestVisitor = cache(async () => {
  const owner = guestOwner((await cookies()).get(GUEST_COOKIE)?.value);
  const dataset = owner && db ? await guestDataset(owner) : null;
  return owner && dataset ? { owner, dataset } : null;
});
// Who a page or action is for: the signed-in account or, only when no one
// is signed in, a visitor's free try. Signed-in requests never read the
// guest cookie.
export async function viewer() {
  const user = await account();
  if (user) return { ...user, guest: null };
  const visitor = await guestVisitor();
  return visitor
    ? {
        id: visitor.owner,
        email: undefined,
        access: guestAccess,
        guest: visitor.dataset,
      }
    : null;
}
export async function requiredViewer() {
  const v = await viewer();
  if (!v) redirect("/");
  return v;
}
