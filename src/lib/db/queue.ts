import {
  and,
  eq,
  sql,
  asc,
  inArray,
  isNull,
  getTableColumns,
} from "drizzle-orm";
import { runs, results, cases, usage } from "./schema";
import { providerRates, type Database } from "./store";
import { personalKey } from "./provider-keys";
import { claimableStatuses, statusMode, queueStatus } from "./queue-status";
import {
  providerFor,
  decisionModel,
  geminiModel,
  supportsModel,
} from "../eval";
import { evaluate, retryPlan, type Evaluation } from "../runner";
import { BATCH_SIZE, MAX_PARALLEL } from "../limits";
import {
  evaluateRequests,
  requestSizes,
  requestCapacity,
  requestTimeoutMs,
} from "../grouped";

// One short-lived counter per large run. Old runs without a counter start
// at zero and the result join still skips previously committed questions.
const batchKey = (id: string) => "batch:" + id;
// Store one resume time per model in the existing integer usage table.
const clockSeconds = sql`floor(extract(epoch from now() - timestamptz '2025-01-01 00:00:00+00'))::int`;

// Keep original Groq counters for existing jobs. A personal allowance is
// scoped to its owner and provider, so rotating a key won't reset it.
const personalScope = sql`case when ${runs.providerKeyId} is null then '' else 'user:' || ${runs.owner} || ':' end`;
const minuteKey = sql<string>`'rpm:' || case when ${runs.model}=${decisionModel} then 'decision:' when ${runs.model}=${geminiModel} then 'gemini:' else '' end
  || ${personalScope} || floor(extract(epoch from now())/60)::text`;
const cooldownKey = sql<string>`case when ${runs.model} in (${geminiModel},${decisionModel}) then 'gemini:' else 'groq:' end
  || 'resume:' || ${personalScope} || ${runs.model}`;
const retryPrefix = (id: string) => "retry:" + id + ":";

// One short transaction claims a bounded group. A shared lease keeps other
// replicas out of the same run until completion or crash recovery.
export async function claim(conn: Database, width = 1) {
  if (!Number.isInteger(width) || width < 1 || width > MAX_PARALLEL)
    throw Error("Invalid claim width");
  const rates = providerRates();
  const maxRpm = sql<number>`case when ${runs.model}=${decisionModel} then ${rates.decision}::int when ${runs.model}=${geminiModel} then ${rates.gemini}::int else ${rates.groq}::int end`;
  return conn.transaction(async (tx) => {
    const [candidate] = await tx
      .select({
        ...getTableColumns(runs),
        minute: minuteKey,
        cooldownKey,
        rpm: maxRpm,
      })
      .from(runs)
      .where(
        and(
          inArray(runs.status, claimableStatuses),
          sql`${runs.due}<=now()`,
          sql`not exists (
            select 1 from ${usage}
            where ${usage.key} = ${cooldownKey}
              and ${usage.used} > ${clockSeconds}
          )`,
          sql`not exists (
            select 1 from ${usage}
            where ${usage.key} = ${minuteKey} and ${usage.used} >= ${maxRpm}
          )`,
        ),
      )
      .orderBy(asc(runs.due), asc(runs.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!candidate) return null;
    const { minute, rpm, cooldownKey: pauseKey, ...stored } = candidate;
    const run = { ...stored, mode: statusMode(stored.status) };
    const capacity = requestCapacity(run.mode, width, run.model);
    const retryKey = retryPrefix(run.id);
    // Only committed, contiguous positions can advance the checkpoint.
    // Look ahead one case to tell whether this group can finish the run.
    const next = await tx
      .select({
        item: cases,
        retries: sql<number>`coalesce((select ${usage.used} from ${usage}
          where ${usage.key} = ${retryKey}::text || ${cases.id}),0)`,
      })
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
      .limit(capacity + 1);
    if (!next.length || run.attempts >= 3) {
      await tx
        .update(runs)
        .set({
          status: queueStatus(run, next.length ? "failed" : "completed"),
          lease: null,
        })
        .where(eq(runs.id, run.id));
      await tx.delete(usage).where(eq(usage.key, batchKey(run.id)));
      if (next.length)
        await tx
          .delete(usage)
          .where(sql`starts_with(${usage.key}, ${retryKey})`);
      return null;
    }

    // Reserve only available slots, including retries. The existing counter
    // is locked until commit and is shared across worker replicas.
    await tx
      .insert(usage)
      .values({ key: minute, used: 0 })
      .onConflictDoNothing();
    const [budget] = await tx
      .select()
      .from(usage)
      .where(eq(usage.key, minute))
      .for("update");
    const available = rpm - budget.used;
    if (available <= 0) return null;
    // Recover failed cases first, without spending fresh requests during
    // a provider outage. A smaller available budget may split a retry group.
    const attempt = next[0].retries;
    const boundary = next.findIndex((c) => c.retries !== attempt);
    const sizes = requestSizes(
      run,
      next.slice(0, boundary > 0 ? boundary : capacity).map(({ item }) => item),
      Math.min(available, width),
      attempt,
    );
    const size = sizes.reduce((total, n) => total + n, 0);
    const work = next.slice(0, size);
    await tx
      .update(usage)
      .set({ used: budget.used + sizes.length })
      .where(eq(usage.key, minute));
    const lease = crypto.randomUUID();
    // Leave time for key lookup and committing results after inference.
    const leaseSeconds = Math.max(
      90,
      requestTimeoutMs(Math.max(...sizes)) / 1000 + 60,
    );
    await tx
      .update(runs)
      .set({
        status: queueStatus(run, "running"),
        lease,
        attempts: run.attempts + 1,
        due: sql`now()+${leaseSeconds}::int * interval '1 second'`,
      })
      .where(eq(runs.id, run.id));
    return {
      run: { ...run, results: [] },
      pauseKey,
      lease,
      leaseSeconds,
      work,
      sizes,
      item: work[0].item,
      following: next[size]?.item.position ?? null,
      pacingMs: Math.ceil((60000 * sizes.length) / rpm),
    };
  });
}

export type Job = NonNullable<Awaited<ReturnType<typeof claim>>>;

export async function finish(
  conn: Database,
  job: Job,
  answers: Evaluation | Evaluation[],
) {
  const { run, work, lease, following } = job;
  const rows = Array.isArray(answers) ? answers : [answers];
  if (
    rows.length !== work.length ||
    rows.some(
      (row, i) => row.caseId !== work[i].item.id || row.runId !== run.id,
    )
  )
    throw Error("Mismatched result");
  const plans = rows.map((row, i) =>
    retryPlan(row, work[i].retries + run.attempts),
  );
  const cooldown = Math.max(...plans.map((p) => p.cooldown));
  const stop = plans.some((p) => p.stop);
  const delay = stop ? 0 : Math.max(...plans.map((p) => p.delay));
  return conn.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, run.id), eq(runs.lease, lease)))
      .for("update");
    if (!owned) return false;
    if (cooldown) {
      const resume = sql`${clockSeconds} + ${cooldown}::int + 1`;
      await tx
        .insert(usage)
        .values({ key: job.pauseKey, used: resume })
        .onConflictDoUpdate({
          target: usage.key,
          set: { used: sql`greatest(${usage.used}, ${resume})` },
        });
    }
    const saved: (typeof results.$inferInsert)[] = [];
    const retries: (typeof usage.$inferInsert)[] = [];
    const cleared: string[] = [];
    let nextPosition = following;
    for (const [i, row] of rows.entries()) {
      const { item, retries: previous } = work[i];
      const key = retryPrefix(run.id) + item.id;
      if (plans[i].delay && !stop) {
        retries.push({ key, used: previous + run.attempts + 1 });
        nextPosition = Math.min(nextPosition ?? item.position, item.position);
      } else {
        if (previous) cleared.push(key);
        const { retryAfterSeconds, stopRun, transient, ...result } = row;
        saved.push(result);
      }
    }
    if (saved.length) await tx.insert(results).values(saved);
    if (retries.length)
      await tx
        .insert(usage)
        .values(retries)
        .onConflictDoUpdate({
          target: usage.key,
          set: { used: sql`excluded.used` },
        });
    if (stop)
      await tx
        .delete(usage)
        .where(sql`starts_with(${usage.key}, ${retryPrefix(run.id)})`);
    else if (cleared.length)
      await tx.delete(usage).where(inArray(usage.key, cleared));

    const done = stop || nextPosition === null;
    const key = batchKey(run.id);
    if (done) {
      if (work[0].item.position >= BATCH_SIZE)
        await tx.delete(usage).where(eq(usage.key, key));
    } else if (nextPosition !== null) {
      const used = Math.floor(nextPosition / BATCH_SIZE) * BATCH_SIZE;
      if (used > work[0].item.position)
        await tx
          .insert(usage)
          .values({ key, used })
          .onConflictDoUpdate({ target: usage.key, set: { used } });
    }
    // Pace starts instead of sleeping again after inference. The lease
    // deadline encodes the start time using the same database clock.
    const due = sql`greatest(now() + ${delay}::int * interval '1 second',
      ${runs.due} - ${job.leaseSeconds}::int * interval '1 second'
      + ${job.pacingMs}::int * interval '1 millisecond')`;
    await tx
      .update(runs)
      .set({
        status: queueStatus(
          run,
          stop ? "failed" : done ? "completed" : delay ? "retrying" : "running",
        ),
        lease: null,
        attempts: 0,
        due: done ? sql`now()` : due,
      })
      .where(eq(runs.id, run.id));
    return true;
  });
}

export async function step(conn: Database, infer = evaluate, width = 1) {
  const job = await claim(conn, width);
  if (!job) return false;
  // Resolve once per group outside the lease transaction. Never attach a
  // plaintext key to a run, job, result, or any object sent to the browser.
  const { owner, model, providerKeyId } = job.run;
  const key =
    providerKeyId == null || !supportsModel(model)
      ? undefined
      : await personalKey(conn, owner, providerFor(model), providerKeyId);
  const rows = await evaluateRequests(
    job.run,
    job.work.map(({ item }) => item),
    job.sizes,
    infer,
    key,
  );
  return finish(conn, job, rows);
}
