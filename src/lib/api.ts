// Server only. Shared by the CI/CD API routes: who is calling, replies and
// request bodies. Callers send an access token, never a cookie, so there's
// no cross-site request to guard against. No CORS headers are sent, so
// web pages on other sites can't call the API.
import type { Access } from "./access";
import { API_RPM } from "./ci";
import type { StartProblem } from "./chatbot-runs";
import { db, type Database } from "./db/store";
import { tokenCaller } from "./db/tokens";
import { ownerAccess } from "./owner-access";
import { runProblem } from "./quota";

export type Failure = {
  status: number;
  message: string;
  headers?: Record<string, string>;
};
export type Caller = { conn: Database; owner: string; access: Access };

const base = { "Cache-Control": "no-store" };
const challenge = { "WWW-Authenticate": 'Bearer realm="WorkBench"' };

export const json = (
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) => Response.json(body, { status, headers: { ...base, ...headers } });
export const text = (
  status: number,
  body: string,
  headers?: Record<string, string>,
) =>
  new Response(body + "\n", {
    status,
    headers: {
      ...base,
      "Content-Type": "text/plain; charset=utf-8",
      ...headers,
    },
  });
export const failJson = (f: Failure) =>
  json(f.status, { error: f.message }, f.headers);
export const failText = (f: Failure) => text(f.status, f.message, f.headers);
export const isFailure = (value: Caller | Failure): value is Failure =>
  "status" in value;

// A deleted or remade dataset or chatbot has a new ID, so an old workflow
// file stops working. Say how to fix it, not only what's missing.
export const DATASET_GONE =
  "Dataset not found. If you deleted it or uploaded it again, copy a new workflow file from the CI/CD page.";
export const CONNECTION_GONE =
  "Connection not found. If you deleted it or made it again, copy a new workflow file from the CI/CD page.";

// Who is calling, from the Authorization header, or why the request
// can't go ahead. Starting runs needs a member who may start runs;
// reading needs any account that isn't paused, like the app's pages.
export async function apiCaller(
  request: Request,
  write = false,
): Promise<Caller | Failure> {
  const token = /^Bearer +(\S+) *$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token)
    return {
      status: 401,
      message: "Send an access token: Authorization: Bearer wbk_…",
      headers: challenge,
    };
  if (!db) return { status: 503, message: "The API needs a database." };
  const found = await tokenCaller(db, token).catch(() => undefined);
  if (found === undefined)
    return {
      status: 503,
      message: "Could not check the token. Try again.",
      headers: { "Retry-After": "5" },
    };
  if (!found)
    return {
      status: 401,
      message:
        "This access token isn't valid. Make a new one on the CI/CD page.",
      headers: challenge,
    };
  if (!found.allowed)
    return {
      status: 429,
      message: `Too many requests. An account can make ${API_RPM} a minute.`,
      headers: { "Retry-After": String(found.retryAfter) },
    };
  if (!process.env.SUPABASE_SECRET_KEY)
    return {
      status: 503,
      message:
        "This WorkBench isn't set up for access tokens. Ask its administrator to add the Supabase secret key.",
    };
  const owner = await ownerAccess(found.owner);
  if (owner === "unavailable")
    return {
      status: 503,
      message: "Could not check the account. Try again in a minute.",
      headers: { "Retry-After": "30" },
    };
  if (owner === "missing")
    return {
      status: 401,
      message: "The account that made this token is unavailable.",
      headers: challenge,
    };
  const { access } = owner;
  if (access.role === "disabled")
    return { status: 403, message: "This account is paused." };
  if (write && (access.role !== "member" || access.runs === 0))
    return { status: 403, message: "This account cannot start runs." };
  return { conn: db, owner: found.owner, access };
}

// The request body as text, or null when it's over max bytes. Reading
// stops at the limit, whatever the Content-Length header says.
export async function readBody(request: Request, max: number) {
  if (Number(request.headers.get("content-length")) > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The run form's wording, for the people and programs that use the API.
const startProblems = new Map<string, Failure>([
  [
    "This account cannot start runs.",
    { status: 403, message: "This account cannot start runs." },
  ],
  ["This dataset is unavailable.", { status: 404, message: DATASET_GONE }],
  [
    "That chatbot connection changed or was deleted. Refresh and choose it again.",
    {
      status: 409,
      message: "The connection changed while the run was starting. Try again.",
    },
  ],
  [
    "This submission is unavailable. Open a new run form.",
    {
      status: 409,
      message:
        "This Idempotency-Key was used for another request. Use a new key.",
    },
  ],
]);

// The HTTP reply for a run that didn't start.
export function startFailure(p: StartProblem): Failure {
  if (p.kind === "unavailable")
    return {
      status: 503,
      message:
        "Could not confirm the run. Retry with the same Idempotency-Key.",
      headers: { "Retry-After": "5" },
    };
  if (p.kind === "missing") return { status: 404, message: CONNECTION_GONE };
  if (p.kind === "paused") return { status: 409, message: p.problem };
  const known = startProblems.get(p.problem);
  if (known) return known;
  // The daily run or case allowance is used up.
  if (p.problem === runProblem(0) || p.problem.startsWith("This run needs "))
    return { status: 429, message: p.problem };
  // The prompt or the dataset's answers don't fit the grader.
  return { status: 400, message: p.problem };
}
