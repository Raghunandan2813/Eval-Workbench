import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { type SQL, sql } from "drizzle-orm";
import { usage } from "./db/schema";
import { db, limit, rows, type Database } from "./db/store";

// Each rule allows `max` events per fixed window of `seconds`. Counters live in
// the shared usage table, so every web process and serverless instance sees
// the same totals. Keys hold a hash of the email or address, never the value.
type Rule = { name: string; max: number; seconds: number };
export const authRules = {
  // Wrong passwords for one account, from anywhere.
  signInAccount: { name: "signin-account", max: 5, seconds: 15 * 60 },
  // Wrong passwords from one network address, across all accounts.
  signInClient: { name: "signin-client", max: 30, seconds: 15 * 60 },
  // Sign-up and reset requests can each send an email, so every one counts.
  signUpAccount: { name: "signup-account", max: 3, seconds: 60 * 60 },
  signUpClient: { name: "signup-client", max: 20, seconds: 60 * 60 },
  resetAccount: { name: "reset-account", max: 3, seconds: 60 * 60 },
  resetClient: { name: "reset-client", max: 10, seconds: 60 * 60 },
} satisfies Record<string, Rule>;

// Group IPv6 visitors by /64, the block one household or device usually holds.
export function clientSubject(ip: string | null) {
  if (!ip) return "unknown";
  if (isIPv4(ip)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
          ...right,
        ];
  return (
    groups
      .slice(0, 4)
      .map((g) => g.padStart(4, "0"))
      .join(":") + "::/64"
  );
}

function slot(rule: Rule, subject: string, now: number) {
  const seconds = Math.floor(now / 1000);
  const ends = (Math.floor(seconds / rule.seconds) + 1) * rule.seconds;
  const digest = createHash("sha256")
    .update(subject)
    .digest("base64url")
    .slice(0, 22);
  return {
    key: `auth:${rule.name}:${ends}:${digest}`,
    wait: Math.max(1, ends - seconds),
  };
}

async function run(conn: Database, query: SQL) {
  await rows(conn, query);
}
const release = (conn: Database, key: string) =>
  run(
    conn,
    sql`update ${usage} set "used" = "used" - 1 where "key" = ${key} and "used" > 0`,
  );

// Remove counters whose window has ended. The third key segment is the end time.
export async function sweepExpired(conn: Database, now = Date.now()) {
  await run(
    conn,
    sql`delete from ${usage} where "key" like 'auth:%'
      and split_part("key", ':', 3)::bigint <= ${String(Math.floor(now / 1000))}::bigint`,
  );
}
const sweepSometimes = (conn: Database, now: number) =>
  Math.random() < 0.02 ? sweepExpired(conn, now) : undefined;

const open = {
  allowed: true as const,
  remaining: Infinity,
  retryAfter: 0,
  failed: async () => {},
  succeeded: async () => {},
  released: async () => {},
};

// Reserve one password check before asking Supabase. The account counter is
// raised atomically, so simultaneous guesses cannot exceed the limit. Report
// the outcome afterwards: only a wrong password keeps the reservation.
export async function signInGate(
  email: string,
  ip: string | null,
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn) return open;
  const { signInAccount, signInClient } = authRules;
  const account = slot(signInAccount, email, now);
  const client = slot(signInClient, clientSubject(ip), now);
  const [reserved] = await rows<{ used: number }>(
    conn,
    sql`with address as (
      select coalesce((select "used" from ${usage} where "key" = ${client.key}), 0) as failures
    )
    insert into ${usage} as u ("key", "used")
    select ${account.key}, 1 from address where address.failures < ${signInClient.max}
    on conflict ("key") do update set "used" = u."used" + 1
    where u."used" < ${signInAccount.max}
    returning u."used"`,
  );
  if (!reserved) return { allowed: false as const, retryAfter: account.wait };
  return {
    allowed: true as const,
    // Attempts left for this account if this one turns out to be wrong.
    remaining: signInAccount.max - reserved.used,
    retryAfter: account.wait,
    // Keep the reservation and count the failure against the address too.
    failed: async () => {
      await run(
        conn,
        sql`insert into ${usage} as u ("key", "used") values (${client.key}, 1)
          on conflict ("key") do update set "used" = u."used" + 1`,
      );
      await sweepSometimes(conn, now);
    },
    // The right password clears this account's failures for the window.
    succeeded: () =>
      run(conn, sql`delete from ${usage} where "key" = ${account.key}`),
    // Supabase could not check the password, so the attempt does not count.
    released: () => release(conn, account.key),
  };
}

// Count a sign-up or password reset request against both the email address
// and the network address. Returns null when allowed, otherwise the seconds to
// wait. A refused request leaves both counters unchanged.
export async function requestGate(
  kind: "signup" | "reset",
  email: string,
  ip: string | null,
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn) return null;
  const [accountRule, clientRule] =
    kind === "signup"
      ? [authRules.signUpAccount, authRules.signUpClient]
      : [authRules.resetAccount, authRules.resetClient];
  const account = slot(accountRule, email, now);
  const client = slot(clientRule, clientSubject(ip), now);
  const counted = await rows<{ key: string }>(
    conn,
    sql`insert into ${usage} as u ("key", "used")
    values (${account.key}, 1), (${client.key}, 1)
    on conflict ("key") do update set "used" = u."used" + 1
    where u."used" < case when u."key" = ${account.key}
      then ${accountRule.max}::int else ${clientRule.max}::int end
    returning u."key"`,
  );
  await sweepSometimes(conn, now);
  if (counted.length === 2) return null;
  for (const { key } of counted) await release(conn, key);
  return Math.max(account.wait, client.wait);
}

// A key test asks one tiny paid question with the account's own key. The cap
// keeps a stuck button or a stolen session to a few cents an hour.
export const keyTestRule = {
  name: "key-test",
  max: 20,
  seconds: 60 * 60,
} satisfies Rule;

// Null when allowed, otherwise the seconds to wait. A refusal changes nothing.
export async function keyTestGate(
  owner: string,
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn) return null;
  const { key, wait } = slot(keyTestRule, owner, now);
  const counted = await rows<{ used: number }>(
    conn,
    sql`insert into ${usage} as u ("key", "used") values (${key}, 1)
    on conflict ("key") do update set "used" = u."used" + 1
    where u."used" < ${keyTestRule.max}
    returning u."used"`,
  );
  await sweepSometimes(conn, now);
  return counted.length ? null : wait;
}

// Free datasets uploaded without an account, per UTC day. A network
// address gets a few, so one person can't fill the free try, and the site
// a fixed number, so free data stays small whatever the traffic.
const DAY = 24 * 60 * 60;
export const guestRules = {
  guestClient: { name: "guest-client", max: 5, seconds: DAY },
  guestSite: { name: "guest-site", max: 500, seconds: DAY },
} satisfies Record<string, Rule>;

// Reserve one free dataset for this address and for the site. A refusal
// leaves both counters unchanged and says which limit was reached. An
// allowed upload that then fails gives its reservation back.
export async function guestGate(
  ip: string | null,
  conn: Database | null = db,
  now = Date.now(),
): Promise<
  | { release: () => Promise<void> }
  | { refused: "client" | "site"; retryAfter: number }
> {
  if (!conn) return { release: async () => {} };
  const { guestClient } = guestRules;
  const guestSite = {
    ...guestRules.guestSite,
    max: limit("GUEST_DAILY_LIMIT", guestRules.guestSite.max),
  };
  const client = slot(guestClient, clientSubject(ip), now);
  const site = slot(guestSite, "site", now);
  const counted = await rows<{ key: string }>(
    conn,
    sql`insert into ${usage} as u ("key", "used")
    values (${client.key}, 1), (${site.key}, 1)
    on conflict ("key") do update set "used" = u."used" + 1
    where u."used" < case when u."key" = ${client.key}
      then ${guestClient.max}::int else ${guestSite.max}::int end
    returning u."key"`,
  );
  await sweepSometimes(conn, now);
  if (counted.length === 2)
    return {
      release: async () => {
        await release(conn, client.key);
        await release(conn, site.key);
      },
    };
  for (const { key } of counted) await release(conn, key);
  // When both are full, the site's limit is the one to report.
  const siteFull = !counted.some((c) => c.key === site.key);
  return {
    refused: siteFull ? "site" : "client",
    retryAfter: (siteFull ? site : client).wait,
  };
}

// After a successful password reset the owner may sign in again at once.
export async function clearSignInFailures(
  email: string,
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn) return;
  const { key } = slot(authRules.signInAccount, email, now);
  await run(conn, sql`delete from ${usage} where "key" = ${key}`);
}
