import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { configuredSite } from "./site";

// Server-only. The callback is fixed in configuration and never comes from
// a request header or from a parameter supplied by the browser.
export function googleClient() {
  const id = process.env.GOOGLE_CLIENT_ID?.trim();
  const secret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const origin = configuredSite();
  if (!id || !secret || !origin) return null;
  if (
    !origin.startsWith("https://") &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  )
    return null;
  return { id, secret, callback: origin + "/auth/google/callback" };
}
type Client = NonNullable<ReturnType<typeof googleClient>>;
export const googleCookie =
  process.env.NODE_ENV === "production" ? "__Host-ew-google" : "ew-google";
const random = () => randomBytes(32).toString("base64url");
const digest = (input: string) => createHash("sha256").update(input);

export function beginGoogle({ id, callback }: Client) {
  const state = random(),
    verifier = random(),
    nonce = random();
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: id,
    redirect_uri: callback,
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: digest(verifier).digest("base64url"),
    code_challenge_method: "S256",
    nonce: digest(nonce).digest("hex"),
  }).toString();
  return { url: url.href, cookie: [state, verifier, nonce].join(".") };
}

const tokens = z.object({
  id_token: z.string().min(1),
  access_token: z.string().min(1),
});

export async function googleCredentials(
  client: Client,
  saved: string | undefined,
  query: URLSearchParams,
  request: typeof fetch = fetch,
) {
  if (!saved || !/^[\w-]{43}\.[\w-]{43}\.[\w-]{43}$/.test(saved)) return null;
  const [state, verifier, nonce] = saved.split(".");
  if (state !== query.get("state") || query.has("error")) return null;
  const code = query.get("code");
  if (!code) return null;
  const response = await request("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      code,
      code_verifier: verifier,
      redirect_uri: client.callback,
      grant_type: "authorization_code",
    }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) return null;
  const parsed = tokens.safeParse(await response.json());
  if (!parsed.success) return null;
  // Auth verifies the ID token (including the nonce) before creating a session.
  return {
    provider: "google" as const,
    token: parsed.data.id_token,
    access_token: parsed.data.access_token,
    nonce,
  };
}
