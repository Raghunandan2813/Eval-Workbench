import { inArray, sql } from "drizzle-orm";
import type { WorkerScope } from "./queue";
import { claimableStatuses } from "./queue-status";
import { datasets, runs, usage } from "./schema";
import { rows, type Database } from "./store";

export function workerScope(): WorkerScope {
  const scope = process.env.WORKER_SCOPE?.trim() || "all";
  if (scope === "all" || scope === "personal") return scope;
  throw Error("WORKER_SCOPE must be all or personal");
}

// The two reserved keys are unrelated to rate counters. Use database time
// for both reads and writes, with an epoch that fits a signed int for decades.
const seconds = sql`floor(extract(epoch from (now() - timestamptz '2025-01-01 00:00:00+00')))::int`;
const heartbeatKey = (scope: WorkerScope) => "health:worker:" + scope;

export async function recordScan(conn: Database, scope: WorkerScope) {
  await conn
    .insert(usage)
    .values({ key: heartbeatKey(scope), used: seconds })
    .onConflictDoUpdate({ target: usage.key, set: { used: seconds } });
}

export async function workerHealth(conn: Database, scope: WorkerScope) {
  const [metrics] = await rows<{
    scanAgeSeconds: number | null;
    overdueRuns: number;
    expiredLeases: number;
    overdueImports: number;
  }>(
    conn,
    sql`
    select
      (select ${seconds} - used from ${usage}
        where key = ${heartbeatKey(scope)}) as "scanAgeSeconds",
      count(*) filter (where lease is null and due < now() - interval '5 minutes')::int as "overdueRuns",
      count(*) filter (where lease is not null and due < now() - interval '30 seconds')::int as "expiredLeases",
      (select count(*)::int from ${datasets} where pending_cases is not null
        and created_at < now() - interval '5 minutes') as "overdueImports"
    from ${runs}
    where ${inArray(runs.status, claimableStatuses)}
      and due < now() - interval '30 seconds'
      ${scope === "personal" ? sql`and provider_key_id is not null` : sql``}`,
  );
  const healthy =
    metrics.scanAgeSeconds !== null &&
    metrics.scanAgeSeconds >= 0 &&
    metrics.scanAgeSeconds <= 300 &&
    !metrics.overdueRuns &&
    !metrics.expiredLeases &&
    !metrics.overdueImports;
  return { healthy, scope, ...metrics };
}
