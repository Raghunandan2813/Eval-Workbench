// Server only. Tasks: saving one, starting its check and having AI attempt it.
// The check is three gradings of the golden answer. They and the attempts are
// in the same line as the tries of Test against AI, so ai-worker.ts asks, stops
// and charges them the same way.
import { and, count, eq, notInArray, sql } from "drizzle-orm";
import { groupLimits, type AiProvider } from "../ai-models";
import { aiModels, isOpen, MAX_TRIES } from "../ai-test";
import { submissionId } from "../submission";
import {
  attemptRequest,
  checkResult,
  gradeRequest,
  GRADINGS,
  isGraded,
  MAX_TASKS,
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
import { aiTasks, aiTries } from "./schema";
import { budgetProblem } from "./spend";
import { pageSize, rows, type Database } from "./store";

// Saves a task and, with `check`, has its golden answer graded. `from.id` is
// empty for a new task. The form's nonce and text then make its ID, so a
// second click finds the same one. `from.seen` is the `changedAt` the form
// last had, so a tab left open never overwrites newer text.
export async function saveTask(
  conn: Database,
  owner: string,
  from: { id: string; seen: string; nonce: string },
  text: TaskText,
  check: boolean,
): Promise<{ id: string; changedAt: string } | Problem> {
  const id = from.id || submissionId("t", owner, from.nonce, text);
  const [provider] = check ? await savedProviders(conn, owner) : [];
  if (check) {
    if (!provider)
      return { problem: "Save an OpenAI or Anthropic API key first." };
    const { mostUsd } = gradeRequest(aiModels[provider], text);
    const most = GRADINGS * mostUsd;
    const problem = await budgetProblem(conn, owner, most, "check");
    if (problem) return { problem };
  }
  return conn.transaction(async (tx) => {
    await lockOwner(tx, owner);
    const own = and(eq(aiTasks.id, id), eq(aiTasks.owner, owner));
    const [old] = await tx.select().from(aiTasks).where(own);
    let changedAt = old?.changedAt;
    if (old) {
      const differs = (name: keyof TaskText) => old[name] !== text[name];
      const regrade = (["prompt", "golden", "rubric"] as const).some(differs);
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
    if (provider) await startCheck(tx, owner, id, provider);
    return { id, changedAt };
  });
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
  return task ? { ...task, tries: await triesOf(conn, id) } : null;
}
