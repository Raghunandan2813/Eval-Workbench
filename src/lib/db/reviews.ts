// Server only. Review task: freezes a version of a task with its files, plans
// its checks and keeps what the author decides. review-worker.ts runs the
// checks that need the files. Nothing here asks an AI or costs anything.
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import {
  cleanSpec,
  kept,
  plan,
  type Finding,
  type Frozen,
  type Spec,
} from "../review";
import { lockOwner, type Problem, type Transaction } from "./ai-tests";
import { runChannel } from "./queue-status";
import {
  aiFiles,
  aiTasks,
  taskBlobs,
  taskFindings,
  taskReviews,
  taskRevisionFiles,
  taskRevisions,
} from "./schema";
import { rows, type Database } from "./store";
import {
  fileInfo,
  hasReviews,
  MAX_STORED,
  STORAGE_FULL,
  storedBytes,
} from "./tasks";

export const MAX_VERSIONS = 100;
// Reviews of one account in line or running.
export const MAX_OPEN_REVIEWS = 3;
// Set aside for the report of each version.
const REPORT_BYTES = 32 * 1024;
const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Undoes everything the transaction has done, and says why.
class Refused extends Error {}

// Freezes the task as it is saved and puts its review in line. The same
// content is always the same version, so a second click or tab finds the first
// one's review. `seen` is the `changedAt` of the text the author has on screen.
export async function reviewTask(
  conn: Database,
  owner: string,
  taskId: string,
  seen: string,
  sent: Spec,
): Promise<{ number: number } | Problem> {
  try {
    return await conn.transaction(async (tx) => {
      await lockOwner(tx, owner);
      const [task] = await tx
        .select()
        .from(aiTasks)
        .where(and(eq(aiTasks.id, taskId), eq(aiTasks.owner, owner)));
      if (!task) throw new Refused("This task was deleted.");
      if (task.changedAt !== seen)
        throw new Refused(
          "This task was changed in another tab. Reload this page, then review it again.",
        );
      const files = await tx
        .select({
          ...fileInfo,
          hash: sql<string>`encode(sha256(${aiFiles.data}), 'hex')`,
        })
        .from(aiFiles)
        .where(eq(aiFiles.taskId, taskId))
        .orderBy(aiFiles.name);
      const { sector, prompt, golden, rubric } = task;
      const spec = cleanSpec(sent, { rubric, files });
      const frozen = { sector, prompt, golden, rubric, spec, files };
      const { id, number } = await freeze(tx, owner, taskId, frozen);
      await startReview(tx, owner, id, seen, frozen);
      return { number };
    });
  } catch (e) {
    if (e instanceof Refused) return { problem: e.message };
    throw e;
  }
}

async function freeze(
  tx: Transaction,
  owner: string,
  taskId: string,
  { files, ...content }: Frozen,
) {
  const hash = sha([content, files.map((f) => [f.name, f.golden, f.hash])]);
  const { id, number } = taskRevisions;
  const [old] = await tx
    .select({ id, number })
    .from(taskRevisions)
    .where(and(eq(taskRevisions.taskId, taskId), eq(taskRevisions.hash, hash)));
  if (old) return old;
  // Each file of an account is there once, whatever versions it belongs to.
  await tx.execute(sql`insert into ${taskBlobs} (owner_id, hash, size, data)
    select ${owner}, encode(sha256(data), 'hex'), size, data
    from ${aiFiles} where task_id = ${taskId} on conflict do nothing`);
  const [made] = await tx
    .insert(taskRevisions)
    .values({
      ...{ id: randomUUID(), taskId, owner, hash, ...content },
      number: sql`(select coalesce(max(number), 0) + 1
        from task_revisions where task_id = ${taskId})`,
      size: Buffer.byteLength(JSON.stringify(content)) + REPORT_BYTES,
    })
    .returning({ id, number });
  if (files.length)
    await tx.insert(taskRevisionFiles).values(
      files.map(({ name, golden, hash }) => ({
        ...{ revisionId: made.id, owner, name, golden, hash },
      })),
    );
  if (made.number > MAX_VERSIONS)
    throw new Refused(
      `A task can have ${MAX_VERSIONS} reviewed versions. Save it as a new task to go on.`,
    );
  if ((await storedBytes(tx, owner)) > MAX_STORED)
    throw new Refused(STORAGE_FULL);
  return made;
}

async function startReview(
  tx: Transaction,
  owner: string,
  revisionId: string,
  seen: string,
  task: Frozen,
) {
  const checks = plan(task);
  const hash = sha(checks.map((c) => [c.id, c.place, c.version]));
  const [old] = await tx
    .update(taskReviews)
    .set({ seen, askedAt: sql`now()` })
    .where(
      and(eq(taskReviews.revisionId, revisionId), eq(taskReviews.plan, hash)),
    )
    .returning({ id: taskReviews.id, status: taskReviews.status });
  if (old && old.status !== "failed") return;
  const id = old?.id ?? randomUUID();
  const own = eq(taskFindings.reviewId, id);
  if (old)
    // Only what couldn't run to its end runs again.
    await tx
      .update(taskFindings)
      .set({ execution: "waiting", reason: "" })
      .where(and(own, eq(taskFindings.execution, "failed")));
  else {
    await tx
      .insert(taskReviews)
      .values({ id, revisionId, owner, plan: hash, seen, status: "queued" });
    // Every check is there from the start, untested until it has a result.
    await tx.insert(taskFindings).values(
      checks.map(({ id: rule, input, result, ...check }) => ({
        ...{ ...check, reviewId: id, owner, rule },
        input: sha([check.version, input]),
        ...{ execution: "waiting" as const, conclusion: "untested" as const },
        ...(result && kept(result)),
      })),
    );
    // The same check of the same input always finds the same.
    await tx.execute(sql`update task_findings f
      set execution = o.execution, conclusion = o.conclusion,
        reason = o.reason, suggestion = o.suggestion,
        examples = o.examples, count = o.count
      from task_findings o
      where f.review_id = ${id} and f.execution = 'waiting'
        and o.owner_id = f.owner_id and o.input = f.input
        and o.rule = f.rule and o.place = f.place
        and o.execution in ('done', 'unsupported')`);
  }
  const waiting = await tx.$count(
    taskFindings,
    and(own, eq(taskFindings.execution, "waiting")),
  );
  await tx
    .update(taskReviews)
    .set(
      waiting
        ? { status: "queued", claims: 0, due: null, finishedAt: null }
        : { status: "done", finishedAt: sql`now()` },
    )
    .where(eq(taskReviews.id, id))
    // Wakes the worker up as soon as all of this is saved.
    .returning({ wake: sql`pg_notify(${runChannel}, '')` });
  const open = await tx.$count(
    taskReviews,
    and(
      eq(taskReviews.owner, owner),
      sql`${taskReviews.status} in ('queued', 'running')`,
    ),
  );
  if (waiting && open > MAX_OPEN_REVIEWS)
    throw new Refused(
      `${MAX_OPEN_REVIEWS} of your reviews aren’t finished yet. Wait for one of them.`,
    );
}

export type Version = {
  number: number;
  createdAt: string;
  reviewId: string;
  status: typeof taskReviews.$inferSelect.status;
  seen: string;
  waiting: number;
  fails: number;
  questions: number;
};
export type ReviewView = NonNullable<Awaited<ReturnType<typeof getReview>>>;
// A task's versions, the last reviewed one first, and the report on one of
// them. Null before the first review, or for a version that isn't there.
export async function getReview(
  conn: Database,
  owner: string,
  taskId: string,
  number?: number,
) {
  // A version has one more review for each new set of checks. Its last counts.
  const versions = await rows<Version & { id: string }>(
    conn,
    sql`select v.id, v.number, to_json(v.created_at) as "createdAt",
      r.id as "reviewId", r.status, r.seen, f.waiting, f.fails, f.questions
    from task_revisions v
    join lateral (select * from task_reviews where revision_id = v.id
      order by asked_at desc limit 1) r on true
    join lateral (select
        count(*) filter (where execution = 'waiting')::int as waiting,
        count(*) filter (where conclusion = 'fail')::int as fails,
        count(*) filter (where conclusion = 'review'
          and accepted_at is null)::int as questions
      from task_findings where review_id = r.id) f on true
    where v.task_id = ${taskId} and v.owner_id = ${owner}
    order by r.asked_at desc, v.number desc`,
  );
  const shown = number
    ? versions.find((v) => v.number === number)
    : versions[0];
  if (!shown) return null;
  const [[text], files, findings] = await Promise.all([
    conn.select().from(taskRevisions).where(eq(taskRevisions.id, shown.id)),
    conn
      .select({
        name: taskRevisionFiles.name,
        golden: taskRevisionFiles.golden,
        size: taskBlobs.size,
      })
      .from(taskRevisionFiles)
      .innerJoin(
        taskBlobs,
        and(
          eq(taskBlobs.owner, owner),
          eq(taskBlobs.hash, taskRevisionFiles.hash),
        ),
      )
      .where(eq(taskRevisionFiles.revisionId, shown.id))
      .orderBy(taskRevisionFiles.name),
    conn
      .select()
      .from(taskFindings)
      .where(eq(taskFindings.reviewId, shown.reviewId))
      .orderBy(taskFindings.rule, taskFindings.place),
  ]);
  // Deleted since the first read.
  if (!text) return null;
  const { sector, prompt, golden, rubric, spec } = text;
  return {
    ...{ ...shown, sector, prompt, golden, rubric, spec, files, versions },
    findings: findings.map(({ rule, ...f }): Finding => ({ ...f, id: rule })),
  };
}

// Changes with every result of a task's last review. "" before the first one.
export async function reviewStamp(conn: Database, owner: string, id: string) {
  if (!(await hasReviews(conn))) return "";
  const [last] = await conn
    .select({
      id: taskReviews.id,
      status: taskReviews.status,
      waiting: sql<number>`(select count(*)::int from task_findings
        where review_id = ${taskReviews.id} and execution = 'waiting')`,
    })
    .from(taskReviews)
    .innerJoin(taskRevisions, eq(taskRevisions.id, taskReviews.revisionId))
    .where(and(eq(taskRevisions.taskId, id), eq(taskRevisions.owner, owner)))
    .orderBy(desc(taskReviews.askedAt), desc(taskRevisions.number))
    .limit(1);
  return last ? [last.id, last.status, last.waiting].join() : "";
}
// The same value from a loaded report, whichever version it shows.
export function reviewStampOf(report: ReviewView | null) {
  const last = report?.versions[0];
  return last ? [last.reviewId, last.status, last.waiting].join() : "";
}

// The author's answer to an open question. The result itself stays as it is,
// and there is no way around a failed, missing or critical one.
export async function acceptFinding(
  conn: Database,
  owner: string,
  at: { review: string; rule: string; place: string },
  note: string,
) {
  const changed = await conn
    .update(taskFindings)
    .set({ acceptedAt: sql`now()`, acceptedNote: note })
    .where(
      and(
        eq(taskFindings.reviewId, at.review),
        eq(taskFindings.owner, owner),
        eq(taskFindings.rule, at.rule),
        eq(taskFindings.place, at.place),
        eq(taskFindings.conclusion, "review"),
        ne(taskFindings.severity, "critical"),
        isNull(taskFindings.acceptedAt),
      ),
    )
    .returning({ rule: taskFindings.rule });
  return changed.length === 1;
}
