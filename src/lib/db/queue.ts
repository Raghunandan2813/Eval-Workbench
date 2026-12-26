import {
  and,
  or,
  eq,
  sql,
  asc,
  inArray,
  isNull,
  isNotNull,
  getTableColumns,
  type SQL,
} from "drizzle-orm";
import {
  runs,
  results,
  cases,
  usage,
  datasets,
  caseExtras,
  type CaseExtra,
  type Dataset,
  type Run,
  type TableColumns,
} from "./schema";
import { providerRates, rows, type Database } from "./store";
import { personalKey } from "./provider-keys";
import { chatbotTarget } from "./connections";
import type { QuestionCache } from "./question-cache";
import { claimableStatuses, statusMode, queueStatus } from "./queue-status";
import {
  aiProviders,
  aiRunModel,
  aiRunModels,
  requestLimits,
  type AiProvider,
} from "../ai-models";
import { aiRows } from "./ai-runs";
import {
  providerFor,
  decisionModel,
  geminiModel,
  supportsModel,
  isChatbot,
  connectionOf,
} from "../eval";
import { evaluate, retryPlan, type Evaluation } from "../runner";
import { chatbotAsker } from "../chatbot";
import {
  CHATBOT_RPM,
  CHATBOT_TIMEOUT_SECONDS,
  MAX_CHATBOT_RPM,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
} from "../connections";
import { placeholderNames } from "../prompt";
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
// A chatbot's allowance and pause belong to its connection, shared by
// every run that uses it. Chatbot runs never have a provider key.
const chatbot = sql`${runs.model} like 'chatbot:%'`;
// OpenAI and Claude runs, a CASE branch for each company. Its models share
// one allowance.
const eachAi = (value: (provider: AiProvider) => SQL) =>
  sql.join(
    aiProviders.map((provider) => {
      const ids = aiRunModels
        .filter((m) => m.provider === provider)
        .map((m) => sql`${m.id}`);
      return sql`when ${runs.model} in (${sql.join(ids, sql`,`)}) then ${value(provider)}`;
    }),
    sql` `,
  );
const aiPrefix = eachAi((provider) => sql.raw(`'${provider}:'`));
const minuteKey = sql<string>`'rpm:' || case when ${chatbot} then ${runs.model} || ':' when ${runs.model}=${decisionModel} then 'decision:' when ${runs.model}=${geminiModel} then 'gemini:' ${aiPrefix} else '' end
  || ${personalScope} || floor(extract(epoch from now())/60)::text`;
const cooldownKey = sql<string>`case when ${chatbot} then 'chatbot:' when ${runs.model} in (${geminiModel},${decisionModel}) then 'gemini:' ${aiPrefix} else 'groq:' end
  || 'resume:' || ${personalScope} || ${runs.model}`;
// The rate saved with the run, within the limits the form allows.
const chatbotRpm = sql`least(greatest(coalesce(case when ${runs.settings}->'connection'->>'rpm' ~ '^[0-9]{1,6}$'
  then (${runs.settings}->'connection'->>'rpm')::int end, ${sql.raw(String(CHATBOT_RPM))}), 1), ${sql.raw(String(MAX_CHATBOT_RPM))})`;
function chatbotTimeoutMs(run: { settings?: Run["settings"] }) {
  const ms = Number(run.settings?.connection?.timeoutMs);
  return Number.isFinite(ms)
    ? Math.min(
        Math.max(ms, MIN_TIMEOUT_SECONDS * 1000),
        MAX_TIMEOUT_SECONDS * 1000,
      )
    : CHATBOT_TIMEOUT_SECONDS * 1000;
}
const retryPrefix = (id: string) => "retry:" + id + ":";
type Claimed = { item: Dataset["cases"][number]; retries: number };

export type WorkerScope = "all" | "personal";

function eligibility(scope: WorkerScope = "all") {
  const rates = providerRates();
  const rpm = sql<number>`case when ${chatbot} then ${chatbotRpm} when ${runs.model}=${decisionModel} then ${rates.decision}::int when ${runs.model}=${geminiModel} then ${rates.gemini}::int ${eachAi((provider) => sql`${rates[provider]}::int`)} else ${rates.groq}::int end`;
  const ready = and(
    inArray(runs.status, claimableStatuses),
    // A personal-key worker has no workspace credentials. Leave those
    // jobs queued for a configured worker, even under a stale plan.
    // Chatbot runs use the owner's connection, so either worker can.
    scope === "personal"
      ? or(isNotNull(runs.providerKeyId), chatbot)
      : undefined,
    sql`${runs.due} <= now()`,
    sql`coalesce(${usage.used}, 0) < ${rpm}`,
    sql`not exists (
      select 1 from ${usage} as cooldown
      where cooldown.key = ${cooldownKey} and cooldown.used > ${clockSeconds}
    )`,
  );
  return { ready, rpm };
}

// Readiness never locks a run or spends a minute slot.
export async function hasReadyRun(conn: Database) {
  return (await readyRuns(conn, 1, [])).length > 0;
}

export type Candidate = { id: string; owner: string };

// Plan several claims with one read. A short upload can pass a large one
// by at most five seconds of queue age. Probe the indexed 51st position
// instead of counting every row or loading any question text.
export async function readyRuns(
  conn: Database,
  free: number,
  busy: string[],
  scope?: WorkerScope,
) {
  const { ready } = eligibility(scope);
  const exclude = busy.length
    ? sql`and ${runs.owner} not in (${sql.join(
        busy.map((id) => sql`${id}`),
        sql`,`,
      )})`
    : sql``;
  return rows<Candidate>(
    conn,
    sql`
    with eligible as (
      select ${runs.id} as id, ${runs.owner} as owner, ${runs.createdAt} as created,
        ${runs.due} + case when exists (
          select 1 from ${cases} where ${cases.datasetId} = ${runs.datasetId}
            and ${cases.position} >= ${BATCH_SIZE}
        ) then interval '5 seconds' else interval '0 seconds' end as priority
      from ${runs} left join ${usage} on ${usage.key} = ${minuteKey}
      where ${ready} ${exclude}
    ), heads as (
      select distinct on (owner) id, owner, priority, created
      from eligible order by owner, priority, created, id
    )
    select id, owner from heads order by priority, created, id limit ${free}
  `,
  );
}

// One short transaction claims a bounded group. A shared lease keeps other
// replicas out of the same run until completion or crash recovery.
export async function claim(
  conn: Database,
  width = 1,
  target?: Candidate,
  scope?: WorkerScope,
  cache?: QuestionCache,
) {
  if (!Number.isInteger(width) || width < 1 || width > MAX_PARALLEL)
    throw Error("Invalid claim width");
  const { ready, rpm: maxRpm } = eligibility(scope);
  return conn.transaction(async (tx) => {
    const [candidate] = await tx
      .select({
        ...getTableColumns(runs),
        version: sql<string>`"runs".xmin::text`,
        minute: minuteKey,
        cooldownKey,
        rpm: maxRpm,
        used: sql<number>`coalesce(${usage.used}, 0)`,
        // Datasets are immutable, so these names match the submitted run.
        columns: sql<TableColumns | null>`(select ${datasets.columns}
          from ${datasets} where ${datasets.id} = ${runs.datasetId})`,
      })
      .from(runs)
      .leftJoin(usage, eq(usage.key, minuteKey))
      // A plan is only a hint. Recheck eligibility and ownership under
      // the same lock as a normal claim, including after a replica wins.
      .where(
        and(
          ready,
          target && eq(runs.id, target.id),
          target && eq(runs.owner, target.owner),
        ),
      )
      .orderBy(asc(runs.due), asc(runs.createdAt))
      .limit(1)
      .for("update", { of: runs, skipLocked: true });
    if (!candidate) return null;
    const {
      minute,
      rpm,
      used,
      version,
      cooldownKey: pauseKey,
      columns,
      ...stored
    } = candidate;
    const run = {
      ...stored,
      mode: statusMode(stored.status),
      ...(columns ? { placeholders: placeholderNames(columns.inputs) } : {}),
    };
    // Other inputs fill placeholders and other answers count as correct.
    // Uploaded outputs are never loaded. Other datasets skip the lookup.
    const extended =
      !!columns && (columns.inputs.length > 1 || columns.answers.length > 1);
    const capacity = requestCapacity(run.mode, width, run.model);
    const retryKey = retryPrefix(run.id);
    // Only committed, contiguous positions can advance the checkpoint.
    // Look ahead one case to tell whether this group can finish the run.
    const reusable =
      cache &&
      run.attempts === 0 &&
      !run.lease &&
      !run.status.endsWith("retrying");
    const cached = reusable ? cache.read(run, version, capacity) : undefined;
    // Read ahead only on the normal path. Retry state, expired leases and
    // incomplete windows always fall back to committed rows in PostgreSQL.
    const windowSize = !reusable
      ? capacity
      : run.mode === "large"
        ? capacity * 2
        : run.mode === "grouped"
          ? 500
          : 100;
    const next =
      cached ??
      (
        await tx
          .select({
            item: cases,
            retries: sql<number>`coalesce((select ${usage.used} from ${usage}
          where ${usage.key} = ${retryKey}::text || ${cases.id}),0)`,
            extra: extended
              ? sql<CaseExtra | null>`(select ${caseExtras.data} - 'outputs'
              from ${caseExtras} where ${caseExtras.caseId} = ${cases.id})`
              : sql<CaseExtra | null>`null`,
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
          .limit(windowSize + 1)
      ).map(
        ({ item, retries, extra }): Claimed => ({
          item: extra ? { ...item, extra } : item,
          retries,
        }),
      );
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

    const cacheable =
      !!cached ||
      (!!reusable &&
        next.every(
          (row, i) =>
            !row.retries && row.item.position === next[0].item.position + i,
        ));
    if (cache && !cached && cacheable) {
      cache.remember(
        run,
        next.map((row) => row.item),
        next.length <= windowSize,
      );
    }
    const available = rpm - used;
    // Recover failed cases first, without spending fresh requests during
    // a provider outage. A smaller available budget may split a retry group.
    const attempt = next[0].retries;
    const boundary = next.findIndex((c) => c.retries !== attempt);
    const sizes = requestSizes(
      run,
      next
        .slice(0, boundary > 0 ? Math.min(boundary, capacity) : capacity)
        .map(({ item }) => item),
      Math.min(available, width),
      attempt,
    );
    const size = sizes.reduce((total, n) => total + n, 0);
    const work = next.slice(0, size);
    const lease = crypto.randomUUID();
    // Leave time for key lookup and committing results after inference.
    const timeoutMs = isChatbot(run.model)
      ? chatbotTimeoutMs(run)
      : aiRunModel(run.model)
        ? requestLimits(Math.max(...sizes)).timeoutMs
        : requestTimeoutMs(Math.max(...sizes));
    const leaseSeconds = Math.max(90, timeoutMs / 1000 + 60);
    // Recheck the budget atomically against competing workers. A lost
    // race leaves the run untouched so the next claim can take fewer slots.
    const reserved = tx.$with("reserved").as(
      tx
        .insert(usage)
        .values({ key: minute, used: sizes.length })
        .onConflictDoUpdate({
          target: usage.key,
          set: { used: sql`${usage.used} + excluded.used` },
          setWhere: sql`${usage.used} + excluded.used <= ${rpm}`,
        })
        .returning({ key: usage.key }),
    );
    const [leased] = await tx
      .with(reserved)
      .update(runs)
      .set({
        status: queueStatus(run, "running"),
        lease,
        attempts: run.attempts + 1,
        due: sql`now()+${leaseSeconds}::int * interval '1 second'`,
      })
      .where(and(eq(runs.id, run.id), sql`exists (select 1 from ${reserved})`))
      .returning({ id: runs.id });
    if (!leased) return null;
    return {
      run: { ...run, results: [] },
      cacheable,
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
  cache?: QuestionCache,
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
  const done = stop || nextPosition === null;
  const first = work[0].item.position;
  const used = Math.floor((nextPosition ?? 0) / BATCH_SIZE) * BATCH_SIZE;
  const checkpoint = done ? first >= BATCH_SIZE : used > first;
  // Pace starts using the database clock embedded in the lease deadline.
  const due = sql`greatest(now() + ${delay}::int * interval '1 second',
      ${runs.due} - ${job.leaseSeconds}::int * interval '1 second'
      + ${job.pacingMs}::int * interval '1 millisecond')`;
  // A single statement can publish a normal batch. The lease-guarded
  // update produces no row for a stale worker, so it cannot write answers.
  // One JSON parameter keeps large batches out of the SQL parameter list.
  const data = JSON.stringify(saved);
  async function publish(client: Pick<Database, "$with" | "update" | "with">) {
    const owned = client.$with("owned").as(
      client
        .update(runs)
        .set({
          status: queueStatus(
            run,
            stop
              ? "failed"
              : done
                ? "completed"
                : delay
                  ? "retrying"
                  : "running",
          ),
          lease: null,
          attempts: 0,
          due: done ? sql`now()` : due,
        })
        .where(and(eq(runs.id, run.id), eq(runs.lease, lease)))
        .returning({
          id: runs.id,
          version: sql<string>`xmin::text`.as("version"),
        }),
    );
    const write = client.$with("saved", {}).as(sql`
        insert into results (id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
        select a.id, owned.id, a."caseId", a.output, a.passed, a.error, a.latency, a."tokensIn", a."tokensOut"
        from owned cross join json_to_recordset(${data}::json) as a(
          id text, "caseId" text, output text, passed boolean, error text,
          latency integer, "tokensIn" integer, "tokensOut" integer)
      `);
    const [row] = await client
      .with(owned, write)
      .select({ id: owned.id, version: owned.version })
      .from(owned);
    if (
      row &&
      cache &&
      job.cacheable &&
      !done &&
      !delay &&
      following !== null &&
      !work.some((w) => w.retries)
    )
      cache.advance(run, row.version, following);
    return !!row;
  }
  if (!checkpoint && !cooldown && !stop && !retries.length && !cleared.length)
    return publish(conn);

  // When retry or checkpoint state changes, commit it with the answers.
  return conn.transaction(async (tx) => {
    if (!(await publish(tx))) return false;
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

    if (checkpoint) {
      const key = batchKey(run.id);
      if (done) await tx.delete(usage).where(eq(usage.key, key));
      else
        await tx
          .insert(usage)
          .values({ key, used })
          .onConflictDoUpdate({ target: usage.key, set: { used } });
    }
    return true;
  });
}

export async function step(conn: Database, infer = evaluate, width = 1) {
  const job = await claim(conn, width);
  if (!job) return false;
  return processJob(conn, job, infer);
}

export async function processJob(
  conn: Database,
  job: Job,
  infer = evaluate,
  cache?: QuestionCache,
) {
  // Resolve once per group outside the lease transaction. Never attach a
  // plaintext key to a run, job, result, or any object sent to the browser.
  const { owner, model, providerKeyId } = job.run;
  if (isChatbot(model)) {
    // The connection must still be the version the run started with.
    const target = await chatbotTarget(
      conn,
      owner,
      connectionOf(model),
      job.run.settings?.connection?.version ?? -1,
    );
    const ask = chatbotAsker(job.run, target);
    const answers = await Promise.all(job.work.map(({ item }) => ask(item)));
    return finish(conn, job, answers, cache);
  }
  const items = job.work.map(({ item }) => item);
  const ai = aiRunModel(model);
  if (ai) {
    const rows = await aiRows(conn, job.run, ai, items, job.sizes);
    return finish(conn, job, rows, cache);
  }
  const key =
    providerKeyId == null || !supportsModel(model)
      ? undefined
      : await personalKey(conn, owner, providerFor(model), providerKeyId);
  const rows = await evaluateRequests(job.run, items, job.sizes, infer, key);
  return finish(conn, job, rows, cache);
}
