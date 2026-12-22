// Server only. Access tokens let CI, such as GitHub Actions, start and
// check runs without a browser session. A token is shown once, when it's
// made. Only its SHA-256 hash is stored, so the database can't give a
// working token away.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { count, eq, sql } from "drizzle-orm";
import { apiTokens } from "./schema";
import { rows, type Database } from "./store";
import { duplicate } from "./connections";
import {
  API_RPM,
  MAX_TOKENS,
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  type TokenView,
} from "../ci";

const hashOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function listTokens(
  conn: Database,
  owner: string,
): Promise<TokenView[]> {
  return rows<TokenView>(
    conn,
    sql`select id, name, hint, to_json(created_at) as "createdAt",
      to_json(last_used_at) as "lastUsedAt"
    from api_tokens where owner_id = ${owner} order by created_at, id`,
  );
}

// The new token, or a problem to show.
export async function createToken(
  conn: Database,
  owner: string,
  name: string,
): Promise<{ token: string } | { problem: string }> {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  try {
    return await conn.transaction(async (tx) => {
      // One create at a time per owner, so the limit holds under races.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${"api-tokens:" + owner}))`,
      );
      const [{ total }] = await tx
        .select({ total: count() })
        .from(apiTokens)
        .where(eq(apiTokens.owner, owner));
      if (total >= MAX_TOKENS)
        return {
          problem: `You can have up to ${MAX_TOKENS} tokens. Delete one to make another.`,
        };
      await tx.insert(apiTokens).values({
        id: randomUUID(),
        owner,
        name,
        hash: hashOf(token),
        hint: token.slice(-4),
      });
      return { token };
    });
  } catch (error) {
    if (duplicate(error))
      return {
        problem: `You already have a token named "${name}". Choose another name.`,
      };
    throw error;
  }
}

export async function deleteToken(conn: Database, owner: string, id: string) {
  const removed = await rows<{ id: string }>(
    conn,
    sql`delete from api_tokens where id = ${id} and owner_id = ${owner}
    returning id`,
  );
  return removed.length === 1;
}

// Remove the API's per-minute counters once their minute has ended. The
// second key segment is the end, in seconds.
export async function sweepApiCounters(conn: Database, now = Date.now()) {
  await rows(
    conn,
    sql`delete from usage_limits where "key" like 'api:%'
      and case when split_part("key", ':', 2) ~ '^[0-9]{1,12}$'
        then split_part("key", ':', 2)::bigint end
        <= ${String(Math.floor(now / 1000))}::bigint`,
  );
}

export type TokenCaller = {
  owner: string;
  // False when the owner made API_RPM requests this minute already.
  allowed: boolean;
  retryAfter: number;
};

// The owner of a token, or null for an unknown token. One statement finds
// the token, notes when it was last used (at most once a minute, so busy
// CI doesn't rewrite the row on every request) and counts the request
// against the owner's allowance for this minute.
export async function tokenCaller(
  conn: Database,
  token: string,
  now = Date.now(),
): Promise<TokenCaller | null> {
  // Anything else can't be a token. Skip the database.
  if (!TOKEN_PATTERN.test(token)) return null;
  const seconds = Math.floor(now / 1000);
  const end = (Math.floor(seconds / 60) + 1) * 60;
  const [row] = await rows<{ owner: string; allowed: boolean }>(
    conn,
    sql`with hit as (
      select id, owner_id from api_tokens where token_hash = ${hashOf(token)}
    ), touched as (
      update api_tokens set last_used_at = now()
      where id in (select id from hit)
        and (last_used_at is null or last_used_at < now() - interval '1 minute')
    ), counted as (
      insert into usage_limits as u ("key", used)
      select 'api:' || ${String(end)}::text || ':' || owner_id, 1 from hit
      on conflict ("key") do update set used = u.used + 1
      where u.used < ${API_RPM}::int
      returning 1
    )
    select owner_id as owner, exists (select 1 from counted) as allowed
    from hit`,
  );
  if (!row) return null;
  // Housekeeping never fails a request.
  if (Math.random() < 0.02)
    await sweepApiCounters(conn, now).catch(() => undefined);
  return {
    owner: row.owner,
    allowed: row.allowed,
    retryAfter: Math.max(1, end - seconds),
  };
}
