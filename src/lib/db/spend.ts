// Server and worker only. What an account's OpenAI and Claude calls cost in a
// calendar month (UTC). They run on the account's own keys, so the limit
// protects the person's own bill. Counted in millionths of a dollar.
import { eq, sql } from "drizzle-orm";
import { usage } from "./schema";
import { limit, rows, type Database } from "./store";

type Client = Parameters<typeof rows>[0];

// Rounded up.
export const micros = (usd: number) => Math.ceil(usd * 1e6 - 1e-6);
export const monthlyLimitUsd = () =>
  Math.min(2000, limit("AI_MONTHLY_USD", 20));
export const spendKey = (owner: string, now = new Date()) =>
  `ai-usd:${now.toISOString().slice(0, 7)}:${owner}`;

export async function monthSpendUsd(
  conn: Pick<Database, "select">,
  owner: string,
) {
  const [row] = await conn
    .select({ used: usage.used })
    .from(usage)
    .where(eq(usage.key, spendKey(owner)));
  return (row?.used ?? 0) / 1e6;
}

// Set aside the most a call can cost. False when that could pass the limit,
// and then nothing is set aside. One statement, so two workers can't both
// take the last dollar.
export async function reserveSpend(conn: Client, key: string, amount: number) {
  const cap = monthlyLimitUsd() * 1e6;
  const [kept] = await rows<{ used: number }>(
    conn,
    sql`insert into usage_limits as u ("key", used)
      select ${key}, ${amount}::int where ${amount}::int <= ${cap}::int
      on conflict ("key") do update set used = u.used + ${amount}::int
      where u.used + ${amount}::int <= ${cap}::int
      returning u.used`,
  );
  return !!kept;
}
// Give back what a finished call didn't use of it.
export const releaseSpend = (conn: Client, key: string, amount: number) =>
  rows(
    conn,
    sql`update usage_limits set used = greatest(0, used - ${amount}::int)
      where "key" = ${key}`,
  );

type Spender = "try" | "run" | "check";
export const limitProblem = (what: Spender) =>
  `This ${what} could pass your $${monthlyLimitUsd()} limit for this month, so it wasn’t started.`;
// Why something that can cost this much can't start now. Null if it can.
export async function budgetProblem(
  conn: Pick<Database, "select">,
  owner: string,
  mostUsd: number,
  what: Spender,
) {
  const left = monthlyLimitUsd() - (await monthSpendUsd(conn, owner));
  return mostUsd > left ? limitProblem(what) : null;
}
