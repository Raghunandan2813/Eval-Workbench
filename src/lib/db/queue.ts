import { and, eq, sql, asc, inArray, isNull } from "drizzle-orm";
import { runs, results, cases, usage } from "./schema";
import { limit, type Database } from "./store";
import { evaluate, type Evaluation } from "../runner";
import { BATCH_SIZE, DEFAULT_RPM } from "../limits";

const callsPerMinute = () => limit("MODEL_CALLS_PER_MINUTE", DEFAULT_RPM);
// One short-lived counter per large run. Old runs without a counter start
// at zero and the result join still skips previously committed questions.
const batchKey = (id: string) => "batch:" + id;
// Store one resume time per model in the existing integer usage table.
const clockSeconds = sql`floor(extract(epoch from now() - timestamptz '2025-01-01 00:00:00+00'))::int`;

// Each lease covers one case. No database connection is held during inference.
export async function claim(conn: Database) {
  return conn.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(
        and(
          inArray(runs.status, ["queued", "running", "retrying"]),
          sql`${runs.due}<=now()`,
          sql`not exists (
            select 1 from ${usage}
            where ${usage.key} = 'groq:resume:' || ${runs.model}
              and ${usage.used} > ${clockSeconds}
          )`,
        ),
      )
      .orderBy(asc(runs.due), asc(runs.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!run) return null;
    // Cases are immutable and consumed in position order under the run lock.
    // Skip finished batches via the dataset/position index. Looking one item
    // ahead avoids another scan of all prior results when saving this case.
    const [next, following] = await tx
      .select({ item: cases })
      .from(cases)
      .leftJoin(
        results,
        and(eq(results.runId, run.id), eq(results.caseId, cases.id)),
      )
      .where(
        and(
          eq(cases.datasetId, run.datasetId),
          sql`${cases.position} >= coalesce((select ${usage.used} from ${usage}
          where ${usage.key} = ${batchKey(run.id)}), 0)`,
          isNull(results.id),
        ),
      )
      .orderBy(cases.position)
      .limit(2);
    if (!next || run.attempts >= 3) {
      await tx
        .update(runs)
        .set({ status: next ? "failed" : "completed", lease: null })
        .where(eq(runs.id, run.id));
      await tx.delete(usage).where(eq(usage.key, batchKey(run.id)));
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
        setWhere: sql`${usage.used}<${callsPerMinute()}`,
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
    return {
      run: { ...run, results: [] },
      item: next.item,
      lease,
      pending: !!following,
    };
  });
}
export type Job = NonNullable<Awaited<ReturnType<typeof claim>>>;
export async function finish(conn: Database, job: Job, row: Evaluation) {
  const { run, lease, item, pending } = job;
  if (row.caseId !== item.id || row.runId !== run.id)
    throw Error("Mismatched result");
  return conn.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, run.id), eq(runs.lease, lease)))
      .for("update");
    if (!owned) return false;
    const { retryAfterSeconds, stopRun, ...result } = row;
    if (retryAfterSeconds) {
      const delay = Math.max(retryAfterSeconds, 5 * 2 ** run.attempts);
      const resume = sql`${clockSeconds} + ${delay}::int + 1`;
      await tx
        .insert(usage)
        .values({ key: "groq:resume:" + run.model, used: resume })
        .onConflictDoUpdate({
          target: usage.key,
          set: { used: sql`greatest(${usage.used}, ${resume})` },
        });
      // Release the lease without inserting a result. The same unfinished
      // case will be picked up again, even if this worker restarts.
      if (!stopRun && run.attempts + 1 < 3) {
        await tx
          .update(runs)
          .set({
            status: "retrying",
            lease: null,
            due: sql`now() + ${delay}::int * interval '1 second'`,
          })
          .where(eq(runs.id, run.id));
        return true;
      }
    }
    await tx.insert(results).values(result);
    const key = batchKey(run.id);
    if (retryAfterSeconds || stopRun || !pending) {
      if (item.position >= BATCH_SIZE)
        await tx.delete(usage).where(eq(usage.key, key));
    } else if ((item.position + 1) % BATCH_SIZE === 0) {
      const used = item.position + 1;
      await tx
        .insert(usage)
        .values({ key, used })
        .onConflictDoUpdate({ target: usage.key, set: { used } });
    }
    if (retryAfterSeconds || stopRun) {
      await tx
        .update(runs)
        .set({ status: "failed", lease: null })
        .where(eq(runs.id, run.id));
      return true;
    }
    await tx
      .update(runs)
      .set({
        status: pending ? "running" : "completed",
        lease: null,
        attempts: 0,
        due: pending
          ? sql`now() + ${Math.ceil(60000 / callsPerMinute())}::int * interval '1 millisecond'`
          : sql`now()`,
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
