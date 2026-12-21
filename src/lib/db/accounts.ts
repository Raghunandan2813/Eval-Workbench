import { inArray } from "drizzle-orm";
import { db } from "./store";
import { usage } from "./schema";

// Display only. The Auth trigger enforces capacity atomically, even for
// direct OAuth sign-ups. Never put a capacity check on returning sign-ins.
export const accountsFullMessage =
  "Registration is full. If you already have an account, sign in.";

export async function accountsFull(conn = db) {
  if (!conn) return false;
  const counters = await conn
    .select()
    .from(usage)
    .where(inArray(usage.key, ["accounts:total", "accounts:limit"]));
  const count = counters.find((c) => c.key === "accounts:total")?.used;
  const limit = counters.find((c) => c.key === "accounts:limit")?.used;
  return count != null && limit != null && count >= limit;
}
