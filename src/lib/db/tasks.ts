// Server only: tasks, their versions and practice grades. Every query
// names the owner, so an account can never read or change another's.
import { createHash, randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { rows, type Database } from "./store";
import { instantChecks } from "../task-checks";
import {
  LIMITS,
  WEIGHTS,
  normalize,
  scoreTicks,
  type Criterion,
  type TaskContent,
} from "../task";

export const MAX_TASKS = 50;
// Kept per task. Saving more removes the oldest version without grades.
export const MAX_VERSIONS = 50;
export const MAX_GRADES = 20;
// Saves and grades per account per day, so a script can't fill the
// database. A person saving every two minutes for ten hours uses 300.
export const DAILY_WRITES = 300;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
// Raw SQL inside a transaction. The PGlite test driver wraps rows in a
// result object; postgres.js returns them as an array.
async function run<T>(tx: Tx, query: SQL): Promise<T[]> {
  const result = (await tx.execute(query)) as unknown as T[] | { rows: T[] };
  return Array.isArray(result) ? result : result.rows;
}

// Shapes and sizes only. Whether the task is good enough is for the
// checks, so a draft can always be saved.
const ID = /^[a-z0-9]{4,20}$/;
const text = (max: number) => z.string().max(max);
const shape = z
  .object({
    title: text(LIMITS.title),
    sector: text(100),
    occupation: text(20),
    occupationTitle: text(LIMITS.occupationTitle),
    tasks: z.array(text(LIMITS.line)).max(LIMITS.lines),
    skills: z.array(text(LIMITS.line)).max(LIMITS.lines),
    effort: z.number().min(0).max(LIMITS.effort),
    prompt: text(LIMITS.prompt),
    asks: z
      .array(z.object({ id: z.string().regex(ID), text: text(LIMITS.ask) }))
      .max(LIMITS.asks),
    golden: text(LIMITS.golden),
    criteria: z
      .array(
        z.object({
          id: z.string().regex(ID),
          text: text(LIMITS.criterion),
          weight: z
            .number()
            .int()
            .refine((w) => WEIGHTS.includes(w)),
          kind: z.enum(["objective", "subjective"]),
          aspect: z.enum(["content", "style"]),
          ask: z.string().regex(ID).nullable(),
        }),
      )
      .max(LIMITS.criteria),
  })
  .refine((t) => {
    const ids = [...t.asks, ...t.criteria].map((x) => x.id);
    return new Set(ids).size === ids.length;
  });

// What the editor sent, normalized, or null when it isn't a task.
export function readTask(json: string): TaskContent | null {
  if (json.length > 500_000) return null;
  try {
    const parsed = shape.safeParse(JSON.parse(json));
    return parsed.success ? normalize(parsed.data) : null;
  } catch {
    return null;
  }
}

// One shared daily allowance per account for saves and grades. The key
// ends with the day's last second, so old keys can be swept.
async function allowWrite(tx: Tx, owner: string, now: number) {
  const end = (Math.floor(now / 86_400_000) + 1) * 86_400;
  const allowed = await run<{ key: string }>(
    tx,
    sql`insert into usage_limits as u ("key", used)
      values (${"tasks:" + end + ":" + owner}, 1)
      on conflict ("key") do update set used = u.used + 1
      where u.used < ${DAILY_WRITES}
      returning "key"`,
  );
  return allowed.length === 1;
}
const writesUsed = `You can save tasks and grades ${DAILY_WRITES} times a day. Try again tomorrow.`;
export async function sweepTaskCounters(conn: Database, now = Date.now()) {
  await rows(
    conn,
    sql`delete from usage_limits where "key" like 'tasks:%'
      and case when split_part("key", ':', 2) ~ '^[0-9]{1,12}$'
        then split_part("key", ':', 2)::bigint end
        <= ${String(Math.floor(now / 1000))}::bigint`,
  );
}
// Housekeeping never fails a request.
const sweepSometimes = (conn: Database, now: number) =>
  Math.random() < 0.02
    ? sweepTaskCounters(conn, now).catch(() => undefined)
    : undefined;

export type SaveResult =
  | { id: string; number: number; unchanged?: boolean }
  | { problem: string; head?: number };

// Saves a task as its next version. base is the version the editor
// started from (0 for a new task): a tab that is behind is told, so it
// never overwrites newer text without asking. An unchanged task adds
// nothing, so a double click is harmless.
export async function saveTask(
  conn: Database,
  owner: string,
  id: string,
  base: number,
  content: TaskContent,
  now = Date.now(),
): Promise<SaveResult> {
  const json = JSON.stringify(content);
  const hash = createHash("sha256").update(json).digest("hex");
  const { blocking, warnings } = instantChecks(content);
  const result = await conn.transaction(async (tx): Promise<SaveResult> => {
    // An account's saves run one at a time, so the task limit holds and a
    // second click on Save finds the task the first one made.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${"tasks:" + owner}))`,
    );
    const [task] = await run<{ head: number; hash: string }>(
      tx,
      sql`select t.head, v.hash from tasks t
        join task_versions v on v.task_id = t.id and v.number = t.head
        where t.id = ${id} and t.owner_id = ${owner}
        for update of t`,
    );
    let prune: string | undefined;
    if (task) {
      if (task.hash === hash) return { id, number: task.head, unchanged: true };
      if (task.head !== base)
        return {
          problem: `This task was saved in another tab as version ${task.head}.`,
          head: task.head,
        };
      const [kept] = await run<{ total: number; oldest: string | null }>(
        tx,
        sql`select count(*)::int as total, (
            select v.id from task_versions v
            where v.task_id = ${id} and v.number <> ${task.head}
              and not exists (select 1 from practice_grades g where g.version_id = v.id)
            order by v.number limit 1) as oldest
          from task_versions where task_id = ${id}`,
      );
      if (kept.total >= MAX_VERSIONS) {
        if (!kept.oldest)
          return {
            problem: `This task keeps ${MAX_VERSIONS} versions, and each one has grades. Delete the grades on an old version to save a new one.`,
          };
        prune = kept.oldest;
      }
    } else {
      if (base !== 0)
        return {
          problem:
            "This task was deleted. Copy anything you want to keep before leaving the page.",
        };
      const [{ total }] = await run<{ total: number }>(
        tx,
        sql`select count(*)::int as total from tasks where owner_id = ${owner}`,
      );
      if (total >= MAX_TASKS)
        return {
          problem: `You can keep up to ${MAX_TASKS} tasks. Delete one to add another.`,
        };
    }
    if (!(await allowWrite(tx, owner, now))) return { problem: writesUsed };
    if (!task) {
      const made = await run<{ id: string }>(
        tx,
        sql`insert into tasks (id, owner_id, title, head)
          values (${id}, ${owner}, ${content.title}, 0)
          on conflict (id) do nothing returning id`,
      );
      // Only possible with an ID that another account already uses.
      if (!made.length) return { problem: "Refresh the page and try again." };
    }
    if (prune)
      await tx.execute(sql`delete from task_versions where id = ${prune}`);
    const number = (task?.head ?? 0) + 1;
    await tx.execute(
      sql`insert into task_versions
        (id, task_id, number, content, hash, blocking, warnings)
        values (${randomUUID()}, ${id}, ${number}, ${json}::jsonb, ${hash},
          ${blocking}, ${warnings})`,
    );
    await tx.execute(
      sql`update tasks set head = ${number}, title = ${content.title},
        updated_at = now() where id = ${id}`,
    );
    return { id, number };
  });
  if ("number" in result && !result.unchanged) sweepSometimes(conn, now);
  return result;
}

export async function deleteTask(conn: Database, owner: string, id: string) {
  const removed = await rows<{ id: string }>(
    conn,
    sql`delete from tasks where id = ${id} and owner_id = ${owner}
      returning id`,
  );
  return removed.length === 1;
}

export type GradeInput = {
  task: string;
  number: number;
  source: "model" | "golden";
  label: string;
  answer: string | null;
  ticks: Record<string, boolean>;
};
// Grades an answer against one version's rubric. The score is worked out
// here from the stored rubric, never taken from the browser.
export async function saveGrade(
  conn: Database,
  owner: string,
  input: GradeInput,
  now = Date.now(),
): Promise<{ score: number; solved: boolean } | { problem: string }> {
  const result = await conn.transaction(async (tx) => {
    // Locking the version makes the per-version limit hold under races.
    const [v] = await run<{
      id: string;
      criteria: Criterion[];
      grades: number;
    }>(
      tx,
      sql`select v.id, v.content->'criteria' as criteria,
          (select count(*)::int from practice_grades g
            where g.version_id = v.id) as grades
        from task_versions v join tasks t on t.id = v.task_id
        where t.id = ${input.task} and t.owner_id = ${owner}
          and v.number = ${input.number}
        for update of v`,
    );
    if (!v) return { problem: "This version was removed. Refresh the page." };
    if (!v.criteria.length)
      return { problem: "Add criteria to the rubric first, then grade." };
    const ids = new Set(v.criteria.map((c) => c.id));
    if (Object.keys(input.ticks).some((k) => !ids.has(k)))
      return {
        problem: "The rubric changed. Refresh the page and grade again.",
      };
    if (v.grades >= MAX_GRADES)
      return {
        problem: `A version keeps up to ${MAX_GRADES} grades. Delete one to add another.`,
      };
    if (!(await allowWrite(tx, owner, now))) return { problem: writesUsed };
    const { score, solved } = scoreTicks(v.criteria, input.ticks);
    // Every criterion of the rubric, so the stored ticks are complete.
    const ticks = Object.fromEntries(
      v.criteria.map((c) => [c.id, input.ticks[c.id] === true]),
    );
    await tx.execute(
      sql`insert into practice_grades
        (id, version_id, source, label, answer, ticks, score, solved)
        values (${randomUUID()}, ${v.id}, ${input.source}, ${input.label},
          ${input.answer}, ${JSON.stringify(ticks)}::jsonb,
          ${Math.floor(score * 10000 + 1e-6)}, ${solved})`,
    );
    return { score, solved };
  });
  if ("score" in result) sweepSometimes(conn, now);
  return result;
}

export async function deleteGrade(conn: Database, owner: string, id: string) {
  const removed = await rows<{ id: string }>(
    conn,
    sql`delete from practice_grades g using task_versions v, tasks t
      where g.id = ${id} and v.id = g.version_id and t.id = v.task_id
        and t.owner_id = ${owner}
      returning g.id`,
  );
  return removed.length === 1;
}

export type TaskRow = {
  id: string;
  title: string;
  head: number;
  updatedAt: string;
  blocking: number;
  warnings: number;
  // Model answers graded on the newest version, and how many missed.
  answers: number;
  beaten: number;
};
// The list page: one query, newest first.
export function taskList(conn: Database, owner: string) {
  return rows<TaskRow>(
    conn,
    sql`select t.id, t.title, t.head, to_json(t.updated_at) as "updatedAt",
        v.blocking, v.warnings, g.answers, g.beaten
      from tasks t
      join task_versions v on v.task_id = t.id and v.number = t.head
      cross join lateral (
        select count(*)::int as answers,
          (count(*) filter (where not p.solved))::int as beaten
        from practice_grades p
        where p.version_id = v.id and p.source = 'model'
      ) g
      where t.owner_id = ${owner}
      order by t.updated_at desc, t.id desc`,
  );
}

export type Grade = {
  id: string;
  source: "model" | "golden";
  label: string;
  // The start of the answer, for telling grades apart.
  preview: string | null;
  ticks: Record<string, boolean>;
  score: number;
  solved: boolean;
  createdAt: string;
};
export type VersionRow = {
  number: number;
  blocking: number;
  warnings: number;
  grades: number;
  createdAt: string;
};
export type OpenTask = {
  id: string;
  title: string;
  head: number;
  createdAt: string;
  version: {
    number: number;
    content: TaskContent;
    createdAt: string;
  } | null;
  versions: VersionRow[];
  grades: Grade[];
};
// A task with one version (0 for the newest), its version list and that
// version's grades, in one query.
export async function openTask(
  conn: Database,
  owner: string,
  id: string,
  number = 0,
): Promise<OpenTask | null> {
  const [task] = await rows<OpenTask>(
    conn,
    sql`with t as (
        select id, title, head, created_at from tasks
        where id = ${id} and owner_id = ${owner}
      ), v as (
        select v.id, v.number, v.content, v.created_at from task_versions v
        join t on v.task_id = t.id
        where v.number = case when ${number}::int = 0 then t.head
          else ${number}::int end
      )
      select t.id, t.title, t.head, to_json(t.created_at) as "createdAt",
        (select json_build_object('number', v.number, 'content', v.content,
          'createdAt', v.created_at) from v) as version,
        (select coalesce(json_agg(json_build_object(
            'number', x.number, 'blocking', x.blocking,
            'warnings', x.warnings, 'createdAt', x.created_at,
            'grades', (select count(*) from practice_grades p
              where p.version_id = x.id))
            order by x.number desc), '[]')
          from task_versions x where x.task_id = t.id) as versions,
        (select coalesce(json_agg(json_build_object(
            'id', g.id, 'source', g.source, 'label', g.label,
            'preview', left(g.answer, 300), 'ticks', g.ticks,
            'score', g.score, 'solved', g.solved, 'createdAt', g.created_at)
            order by g.created_at desc, g.id), '[]')
          from practice_grades g join v on g.version_id = v.id) as grades
      from t`,
  );
  if (!task) return null;
  // Scores are stored in hundredths of a percent.
  for (const g of task.grades) g.score /= 10000;
  if (task.version) task.version.content = normalize(task.version.content);
  return task;
}
