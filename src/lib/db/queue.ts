import { and, eq, sql, asc, inArray, isNull } from "drizzle-orm";
import { runs, results, cases, usage, type Run } from "./schema";
import { limit, type Database } from "./store";
import { evaluate } from "../runner";
// Each lease covers one case. No database connection is held during inference.
export async function claim(conn: Database) {
  return conn.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(
        and(
          inArray(runs.status, ["queued", "running"]),
          sql`${runs.due}<=now()`,
        ),
      )
      .orderBy(asc(runs.due), asc(runs.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!run) return null;
    const [next] = await tx
      .select({ item: cases })
      .from(cases)
      .leftJoin(
        results,
        and(eq(results.runId, run.id), eq(results.caseId, cases.id)),
      )
      .where(and(eq(cases.datasetId, run.datasetId), isNull(results.id)))
      .orderBy(cases.position)
      .limit(1);
    if (!next || run.attempts >= 3) {
      await tx
        .update(runs)
        .set({ status: next ? "failed" : "completed", lease: null })
        .where(eq(runs.id, run.id));
      return null;
    }
    // Share the provider budget across worker replicas, using the database clock.
    const minute = sql<string>`'rpm:' || floor(extract(epoch from now())/60)::text`;
    const allowed = await tx
      .insert(usage)
      .values({ key: minute, used: 1 })
      .onConflictDoUpdate({
        target: usage.key,
        set: { used: sql`${usage.used}+1` },
        setWhere: sql`${usage.used}<${limit("MODEL_CALLS_PER_MINUTE", 30)}`,
      })
      .returning();
    if (!allowed.length) return null;
    const lease = crypto.randomUUID();
    await tx
      .update(runs)
      .set({
        status: "running",
        lease,
        attempts: run.attempts + 1,
        due: sql`now()+interval '90 seconds'`,
      })
      .where(eq(runs.id, run.id));
    return { run: { ...run, results: [] }, item: next.item, lease };
  });
}
export type Job = NonNullable<Awaited<ReturnType<typeof claim>>>;
export async function finish(
  conn: Database,
  job: Job,
  row: Run["results"][number],
) {
  const { run, lease, item } = job;
  if (row.caseId !== item.id || row.runId !== run.id)
    throw Error("Mismatched result");
  return conn.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, run.id), eq(runs.lease, lease)))
      .for("update");
    if (!owned) return false;
    await tx.insert(results).values(row);
    const [pending] = await tx
      .select({ id: cases.id })
      .from(cases)
      .leftJoin(
        results,
        and(eq(results.runId, run.id), eq(results.caseId, cases.id)),
      )
      .where(and(eq(cases.datasetId, run.datasetId), isNull(results.id)))
      .limit(1);
    await tx
      .update(runs)
      .set({
        status: pending ? "running" : "completed",
        lease: null,
        attempts: 0,
        due: sql`now()`,
      })
      .where(eq(runs.id, run.id));
    return true;
  });
}
export async function step(conn: Database, infer = evaluate) {
  const job = await claim(conn);
  if (!job) return false;
  return finish(conn, job, await infer(job.run, job.item));
}
