import { sql } from "drizzle-orm";
import { setTimeout as wait } from "node:timers/promises";
import type { Database } from "./store";

// The validated array is the durable queue entry. Claim, expand and clear
// one dataset in the same statement. A worker disconnect rolls it all back.
// A run starting before the background import prioritizes its own dataset
// and waits for any current writer, then reads the committed case rows.
export function importStatement(target?: { owner: string; id: string }) {
  const select = target
    ? sql`and id = ${target.id} and owner_id = ${target.owner} for update`
    : sql`order by created_at, id limit 1 for update skip locked`;
  return sql`
    with next_import as (
      select id, pending_cases from datasets where pending_cases is not null
      ${select}
    ), claimed as (
      update datasets d set pending_cases = null
      from next_import n where d.id = n.id
      returning d.id, n.pending_cases
    ), added as (
      insert into cases (id, dataset_id, position, input, expected)
      select c.id || ':' || (v.ord - 1), c.id, v.ord - 1, v.item->>0, v.item->>1
      from claimed c cross join lateral
        jsonb_array_elements(c.pending_cases) with ordinality as v(item, ord)
    )
    select id from claimed`;
}

export async function importNext(conn: Database) {
  const result = await conn.execute(importStatement());
  return (
    (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows)
      .length > 0
  );
}

// Bound import work to one connection per worker. It never uses a model
// slot or waits for the provider's rate limit to reset.
export async function runImporter(conn: Database, signal: AbortSignal) {
  while (!signal.aborted) {
    let delay = 1500;
    try {
      if (await importNext(conn)) continue;
    } catch {
      delay = 5000;
    }
    await wait(delay, undefined, { signal }).catch(() => {});
  }
}
