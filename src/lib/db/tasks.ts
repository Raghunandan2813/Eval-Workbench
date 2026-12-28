// Server only. Tasks: saving one, starting its check and having AI attempt it.
// The check is three gradings of the golden answer. They and the attempts are
// in the same line as the tries of Test against AI, so ai-worker.ts asks, stops
// and charges them the same way.
import { createHash } from "node:crypto";
import { and, count, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { groupLimits, type AiProvider } from "../ai-models";
import { aiModels, isOpen, MAX_TRIES } from "../ai-test";
import { MAX_STORED_MB, type FileInfo } from "../files";
import { submissionId } from "../submission";
import {
  attemptRequest,
  checkResult,
  gradeRequest,
  GRADINGS,
  isGraded,
  MAX_TASKS,
  taskProblem,
  type TaskText,
  type TaskTry,
} from "../task";
import {
  lockOwner,
  newTry,
  savedProviders,
  stopTest,
  triesOf,
  type Problem,
  type Transaction,
} from "./ai-tests";
import { aiFiles, aiTasks, aiTries } from "./schema";
import { budgetProblem } from "./spend";
import { pageSize, rows, type Database } from "./store";

// A file with its contents. All other reads leave those out.
export type StoredFile = FileInfo & { data: Buffer };
const fileInfo = {
  name: aiFiles.name,
  golden: aiFiles.golden,
  size: aiFiles.size,
  tokens: aiFiles.tokens,
};
const sameFile = (a: FileInfo, b: FileInfo) =>
  a.name === b.name && a.golden === b.golden;

// Saves a task and, with `check`, has its golden answer graded. `from.id` is
// empty for a new task. The form's nonce and text then make its ID, so a
// second click finds the same one. `from.seen` is the `changedAt` the form
// last had, so a tab left open never overwrites newer text. An added file
// replaces one of the same kind and name. Sent again as it was, it changes
// nothing.
export async function saveTask(
  conn: Database,
  owner: string,
  from: { id: string; seen: string; nonce: string },
  text: TaskText,
  check: boolean,
  added: StoredFile[] = [],
  removed: string[] = [],
): Promise<{ id: string; changedAt: string } | Problem> {
  const sent = added.map((f) => ({
    ...f,
    hash: createHash("md5").update(f.data).digest("hex"),
  }));
  const hashes = sent.map((f) => [f.name, f.golden, f.hash]);
  const id =
    from.id || submissionId("t", owner, from.nonce, { ...text, hashes });
  const [provider] = check ? await savedProviders(conn, owner) : [];
  if (check && !provider)
    return { problem: "Save an OpenAI or Anthropic API key first." };
  return conn.transaction(async (tx) => {
    await lockOwner(tx, owner);
    const own = and(eq(aiTasks.id, id), eq(aiTasks.owner, owner));
    const [old] = await tx.select().from(aiTasks).where(own);
    const had = old
      ? await tx
          .select({ ...fileInfo, hash: sql<string>`md5(${aiFiles.data})` })
          .from(aiFiles)
          .where(eq(aiFiles.taskId, id))
      : [];
    const kept = had.filter((f) => {
      const next = sent.find((s) => sameFile(s, f));
      return next ? next.hash === f.hash : !removed.includes(f.name);
    });
    const fresh = sent.filter((s) => !kept.some((f) => sameFile(s, f)));
    const files = [...kept, ...fresh];
    const most =
      provider &&
      GRADINGS * gradeRequest(aiModels[provider], { ...text, files }).mostUsd;
    const problem =
      taskProblem(text, check, files) ||
      (fresh.length && (await storageProblem(tx, owner, id, files))) ||
      (most && (await budgetProblem(tx, owner, most, "check")));
    if (problem) return { problem };
    let changedAt = old?.changedAt;
    if (old) {
      const differs = (name: keyof TaskText) => old[name] !== text[name];
      const regrade =
        fresh.length > 0 ||
        kept.length < had.length ||
        (["prompt", "golden", "rubric"] as const).some(differs);
      if (regrade || differs("title") || differs("sector")) {
        // A new task's form sent again, after the task was edited.
        if (!from.id) return { id, changedAt: old.changedAt };
        if (old.changedAt !== from.seen)
          return {
            problem:
              "This task was changed in another tab. Copy your text, then reload this page.",
          };
        [{ changedAt }] = await tx
          .update(aiTasks)
          .set({ ...text, ...(regrade && { changedAt: sql`now()` }) })
          .where(own)
          .returning({ changedAt: aiTasks.changedAt });
        if (regrade) await stopTest(tx, owner, id, "You changed the task.");
        const gone = had.filter((f) => !kept.includes(f)).map((f) => f.name);
        await tx
          .delete(aiFiles)
          .where(and(eq(aiFiles.taskId, id), inArray(aiFiles.name, gone)));
      }
    } else {
      if (from.id)
        return {
          problem:
            "This task was deleted. Copy your text before you leave this page.",
        };
      const [{ total }] = await tx
        .select({ total: count() })
        .from(aiTasks)
        .where(eq(aiTasks.owner, owner));
      if (total >= MAX_TASKS)
        return {
          problem: `You can keep ${MAX_TASKS} tasks. Delete one to add another.`,
        };
      [{ changedAt }] = await tx
        .insert(aiTasks)
        .values({ id, owner, ...text })
        .returning({ changedAt: aiTasks.changedAt });
    }
    if (fresh.length)
      await tx
        .insert(aiFiles)
        .values(fresh.map(({ hash: _, ...f }) => ({ ...f, taskId: id })));
    if (provider) await startCheck(tx, owner, id, provider);
    return { id, changedAt };
  });
}

// All files of an account share one small database with everyone else's.
async function storageProblem(
  tx: Transaction,
  owner: string,
  id: string,
  files: FileInfo[],
) {
  const [others] = await tx
    .select({ size: sql<number>`coalesce(sum(${aiFiles.size}), 0)::int` })
    .from(aiFiles)
    .innerJoin(aiTasks, eq(aiTasks.id, aiFiles.taskId))
    .where(and(eq(aiTasks.owner, owner), ne(aiTasks.id, id)));
  const size = files.reduce((sum, f) => sum + f.size, others.size);
  return size > MAX_STORED_MB * 1024 * 1024
    ? `The files of all your tasks can have up to ${MAX_STORED_MB} MB together. Delete a task you no longer need.`
    : "";
}

// Puts the missing gradings of the task as it is now in line. After a failed
// one, the others are kept, so nobody pays for them twice. When all are
// there, the check starts over. Attempts at the same text are kept too.
async function startCheck(
  tx: Transaction,
  owner: string,
  taskId: string,
  provider: AiProvider,
) {
  const tries = await triesOf(tx, taskId);
  if (tries.some(isOpen)) return;
  const graded = tries.filter((t) => !t.attempt && isGraded(t));
  const kept = graded.length < GRADINGS ? graded : [];
  const attempts = tries.filter((t) => t.attempt && !t.old);
  const ids = [...kept, ...attempts].map((t) => t.id);
  await tx
    .delete(aiTries)
    .where(and(eq(aiTries.taskId, taskId), notInArray(aiTries.id, ids)));
  await tx
    .insert(aiTries)
    .values(
      Array.from({ length: GRADINGS - kept.length }, () =>
        newTry({ taskId }, owner, provider, "queued", groupLimits.effort),
      ),
    );
}

// Has AI do the task itself, once the golden answer has passed. One model that
// loses points is enough, so the next one waits for the first's full marks.
export async function startAttempt(
  conn: Database,
  owner: string,
  id: string,
): Promise<Problem | null> {
  const [task, models] = await Promise.all([
    getTask(conn, owner, id),
    savedProviders(conn, owner),
  ]);
  if (!task) return { problem: "This task was deleted." };
  if (!models.length)
    return { problem: "Save an OpenAI or Anthropic API key first." };
  const { mostUsd } = attemptRequest(models[0], task);
  const problem = await budgetProblem(conn, owner, mostUsd, "try");
  if (problem) return { problem };
  return conn.transaction(async (tx) => {
    await lockOwner(tx, owner);
    const tries = await triesOf(tx, id);
    if (tries.some(isOpen)) return null;
    if (checkResult(tries.filter((t) => !t.attempt)).state !== "passed")
      return { problem: "Your own answer needs full marks first." };
    if (tries.filter((t) => t.attempt).length >= MAX_TRIES)
      return { problem: `AI has tried this task ${MAX_TRIES} times already.` };
    await tx
      .delete(aiTries)
      .where(and(eq(aiTries.taskId, id), eq(aiTries.status, "waiting")));
    const of = { taskId: id, attempt: true };
    await tx
      .insert(aiTries)
      .values(
        models.map((p, i) => newTry(of, owner, p, i ? "waiting" : "queued")),
      );
    return null;
  });
}

export type TaskRow = {
  id: string;
  title: string;
  sector: string;
  changedAt: string;
  tries: (TaskTry & { cost: number })[];
};
export async function taskList(conn: Database, owner: string, page: number) {
  const found = await rows<TaskRow>(
    conn,
    sql`select k.id, title, sector, to_json(changed_at) as "changedAt",
      coalesce((select json_agg(json_build_object('provider', t.provider,
          'model', t.model, 'status', t.status, 'verdict', t.verdict,
          'old', t.created_at < k.changed_at, 'attempt', t.attempt,
          'cost', t.cost_micros))
        from ai_tries t where t.task_id = k.id), '[]'::json) as tries
    from ai_tasks k where k.owner_id = ${owner}
    order by changed_at desc, k.id desc
    limit ${pageSize + 1} offset ${(page - 1) * pageSize}`,
  );
  return { tasks: found.slice(0, pageSize), more: found.length > pageSize };
}

export type TaskView = NonNullable<Awaited<ReturnType<typeof getTask>>>;
export async function getTask(conn: Database, owner: string, id: string) {
  const [task] = await conn
    .select()
    .from(aiTasks)
    .where(and(eq(aiTasks.id, id), eq(aiTasks.owner, owner)));
  if (!task) return null;
  const [files, tries] = await Promise.all([
    conn
      .select(fileInfo)
      .from(aiFiles)
      .where(eq(aiFiles.taskId, id))
      .orderBy(aiFiles.name),
    triesOf(conn, id),
  ]);
  return { ...task, files, tries };
}

// What one file contains, for the person who added it.
export async function taskFile(
  conn: Database,
  owner: string,
  id: string,
  name: string,
) {
  const [file] = await conn
    .select({ data: aiFiles.data })
    .from(aiFiles)
    .innerJoin(aiTasks, eq(aiTasks.id, aiFiles.taskId))
    .where(
      and(eq(aiTasks.id, id), eq(aiTasks.owner, owner), eq(aiFiles.name, name)),
    );
  return file?.data ?? null;
}
