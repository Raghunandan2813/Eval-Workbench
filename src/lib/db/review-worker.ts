// Worker only. Runs the checks of Review task that need a task's files. They
// ask no AI, and need no keys. Each review gets a thread with little memory and
// time (review-thread.ts), so it can't slow the evaluation runs down.
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { and, eq, sql } from "drizzle-orm";
import { buildSync } from "esbuild";
import { kept, slotsOf, type Found, type Spec } from "../review";
import type { ThreadJob } from "../review-thread";
import { codeOf, workerWake } from "./scheduler";
import {
  taskBlobs,
  taskFindings,
  taskRevisionFiles,
  taskRevisions,
} from "./schema";
import { rows, type Database } from "./store";

// Threads at once in one worker, and the most that one can use.
const WIDTH = 2;
const resourceLimits = {
  maxOldGenerationSizeMb: 192,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
};
// For all threads of a review together. Its lease is longer, so it never needs
// to be renewed.
const MAX_MS = 45_000;
const lease = sql`now() + interval '90 seconds'`;
// A review that took its worker down this often isn't tried again by itself.
const MAX_CLAIMS = 3;
const STOPPED =
  "WorkBench stopped while it checked this. Review the task again to finish it.";

type Claim = {
  id: string;
  revisionId: string;
  claims: number;
  // Of this claim alone, so an earlier worker's late results are turned away.
  due: string;
  waited: number;
};
// The review that has waited longest, or one whose worker is gone. An account
// has one at a time, also when two workers look at the same moment, so nobody
// has to wait for all of someone else's.
export async function claimReview(conn: Database) {
  const [claim] = await rows<Claim>(
    conn,
    sql`with next as (
      select id from task_reviews r
      where (status = 'queued' or (status = 'running' and due < now()))
        and not exists (select 1 from task_reviews o
          where o.owner_id = r.owner_id and o.status in ('queued', 'running')
            and (o.due >= now()
              or (o.asked_at, o.id) < (r.asked_at, r.id)))
      order by asked_at, id limit 1 for update skip locked
    )
    update task_reviews r set status = 'running', claims = claims + 1,
      due = ${lease}
    from next where r.id = next.id
    returning r.id, revision_id as "revisionId", claims, due::text as due,
      (extract(epoch from now() - asked_at) * 1000)::float8 as waited`,
  );
  return claim ?? null;
}

// Results only count while the review is still this worker's.
const saveFound = (conn: Database, { id, due }: Claim, found: Found[]) =>
  rows(
    conn,
    sql`with mine as (
      select id from task_reviews where id = ${id} and status = 'running'
        and due = ${due}::timestamptz for update
    )
    update task_findings f set execution = x.execution,
      conclusion = x.conclusion, reason = x.reason,
      suggestion = x.suggestion, examples = x.examples, count = x.count
    from mine, json_to_recordset(${JSON.stringify(
      found.map((f) => ({ rule: f.rule, place: f.place ?? "", ...kept(f) })),
    )}::json) as x(rule text, place text, execution text, conclusion text,
      reason text, suggestion text, examples jsonb, count int)
    where f.review_id = mine.id and f.rule = x.rule and f.place = x.place
      and f.execution = 'waiting'
    returning f.rule`,
  );

// Every review gets a new thread, so nothing of one account is left for the
// next. The readers are hundreds of small files. As one, made once, a thread
// starts in a fifth of the time.
let code = "";
const bundle = () =>
  (code ||= buildSync({
    entryPoints: [
      fileURLToPath(new URL("../review-thread.ts", import.meta.url)),
    ],
    ...{ bundle: true, minify: true, platform: "node", write: false },
  }).outputFiles[0].text);

// Resolves when the thread has ended, whatever the reason was.
function inThread(
  job: ThreadJob,
  ms: number,
  signal: AbortSignal,
  onFound: (found: Found[]) => void,
) {
  return new Promise<void>((resolve) => {
    const thread = new Worker(bundle(), {
      // No settings, keys or loaders of the worker itself.
      ...{ eval: true, env: {}, execArgv: [], resourceLimits },
      // Nothing that a reader prints about a file gets into the host's log.
      ...{ stdout: true, stderr: true },
    });
    const stop = () => thread.terminate();
    const timer = setTimeout(stop, ms);
    signal.addEventListener("abort", stop);
    thread.on("message", onFound);
    // Out of memory, or a mistake in a check. What is missing says so.
    thread.on("error", () => {});
    thread.on("exit", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve();
    });
    thread.postMessage(job);
  });
}

export async function runReview(
  conn: Database,
  claim: Claim,
  signal: AbortSignal,
  maxMs = MAX_MS,
) {
  const start = Date.now();
  const { revisionId } = claim;
  const waiting = await conn
    .select({ rule: taskFindings.rule, place: taskFindings.place })
    .from(taskFindings)
    .where(
      and(
        eq(taskFindings.reviewId, claim.id),
        eq(taskFindings.execution, "waiting"),
      ),
    );
  const left = new Map(waiting.map((f) => [f.rule + "\n" + f.place, f]));
  let pending: Found[] = [];
  let saving = Promise.resolve();
  const onFound = (found: Found[]) => {
    for (const f of found) left.delete(f.rule + "\n" + (f.place ?? ""));
    pending.push(...found);
    // While one save is on its way, the next results gather for one more.
    saving = saving.then(async () => {
      const all = pending;
      pending = [];
      if (all.length) await saveFound(conn, claim, all);
    });
    saving.catch(() => {});
  };
  if (left.size && claim.claims <= MAX_CLAIMS) {
    const { task, data } = await load(conn, revisionId);
    const files = () => [...left.values()].filter((f) => f.rule === "F-01");
    const rules = () => files().length < left.size;
    // Only the files that something waits for.
    const slots = rules() ? slotsOf(task).map(({ file }) => file?.name) : [];
    for (const name of data.keys())
      if (!slots.includes(name) && !files().some((f) => f.place === name))
        data.delete(name);
    while (left.size && !signal.aborted) {
      const ms = maxMs - (Date.now() - start);
      if (ms <= 0) break;
      const job = { task, data, rules: rules() };
      const read = new Set<string | undefined>();
      await inThread(job, ms, signal, (found) => {
        for (const f of found) read.add(f.place);
        onFound(found);
      });
      if (signal.aborted) break;
      // The thread ended early: at the first file it said nothing about, or at
      // the rule set. The rest gets another thread without that one.
      const bad = [...data.keys()].find((name) => !read.has(name));
      if (bad === undefined) break;
      data.delete(bad);
      const reason =
        "Opening it took too much time or memory. Make the file smaller, or review the task again.";
      const none = { execution: "failed", conclusion: "untested" } as const;
      // One that opened in an earlier review keeps that result.
      onFound(
        files()
          .filter((f) => f.place === bad)
          .map((f) => ({ ...f, ...none, reason })),
      );
    }
  }
  // The worker is stopping, so the next one starts at once.
  const next = signal.aborted ? "queued" : "done";
  if (!signal.aborted && left.size)
    onFound(
      [...left.values()].map((f) => ({
        ...{ ...f, execution: "failed", conclusion: "untested" },
        reason: STOPPED,
      })),
    );
  await saving;
  const [saved] = await rows<{ status: string }>(
    conn,
    sql`update task_reviews set due = null,
      status = case when ${next} = 'done' and exists (
        select 1 from task_findings
        where review_id = ${claim.id} and execution = 'failed'
      ) then 'failed' else ${next} end,
      finished_at = case when ${next} = 'done' then now() end
    where id = ${claim.id} and status = 'running'
      and due = ${claim.due}::timestamptz
    returning status`,
  );
  return {
    status: saved?.status,
    checks: waiting.length,
    ms: Date.now() - start,
  };
}

async function load(conn: Database, revisionId: string) {
  const { name, golden, hash } = taskRevisionFiles;
  const [[{ spec }], files] = await Promise.all([
    conn
      .select({ spec: taskRevisions.spec })
      .from(taskRevisions)
      .where(eq(taskRevisions.id, revisionId)),
    conn
      .select({
        name,
        golden,
        hash,
        size: taskBlobs.size,
        data: taskBlobs.data,
      })
      .from(taskRevisionFiles)
      .innerJoin(
        taskBlobs,
        and(
          eq(taskBlobs.owner, taskRevisionFiles.owner),
          eq(taskBlobs.hash, hash),
        ),
      )
      .where(eq(taskRevisionFiles.revisionId, revisionId))
      .orderBy(name),
  ]);
  return {
    task: {
      spec: spec as Spec,
      files: files.map(({ data: _, ...f }) => ({ ...f, tokens: 0 })),
    },
    data: new Map<string, Uint8Array>(files.map((f) => [f.name, f.data])),
  };
}

export async function runReviews(
  conn: Database,
  {
    signal,
    log,
    pollMs = 1000,
    wake,
    sleep,
  }: {
    signal: AbortSignal;
    log?: (line: string) => void;
    pollMs?: number;
  } & ReturnType<typeof workerWake>,
) {
  signal.addEventListener("abort", wake);
  const active = new Set<Promise<unknown>>();
  let failing = false;
  while (!signal.aborted) {
    let delay = pollMs;
    try {
      bundle();
      while (active.size < WIDTH && !signal.aborted) {
        const claim = await claimReview(conn);
        if (!claim) break;
        const work: Promise<unknown> = runReview(conn, claim, signal)
          .then(({ status = "lost", checks, ms }) =>
            // Only times and counts, never anything about a task.
            log?.(
              `Review task: ${checks} checks ${status} in ${ms} ms, after ${Math.round(claim.waited)} ms in line.`,
            ),
          )
          // Its lease runs out, and then it starts again.
          .catch((e) => log?.(`Review task: a review stopped${codeOf(e)}.`))
          // Makes room for the next at once.
          .finally(() => {
            active.delete(work);
            wake();
          });
        active.add(work);
      }
      if (failing) log?.("Review task: working again.");
      failing = false;
    } catch (error) {
      // Its tables may not exist yet. Never stop the workers beside it.
      if (!failing)
        log?.(
          `Review task: cannot read its queue${codeOf(error)}. Retrying every 30 seconds.`,
        );
      failing = true;
      delay = Math.max(pollMs, 30_000);
    }
    await sleep(delay);
  }
  await Promise.allSettled(active);
}
