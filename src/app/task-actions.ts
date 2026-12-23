"use server";
import { refresh, revalidatePath } from "next/cache";
import { redirect, RedirectType } from "next/navigation";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { db } from "@/lib/db/store";
import {
  deleteGrade,
  deleteTask,
  readTask,
  saveGrade,
  saveTask,
} from "@/lib/db/tasks";
import { LIMITS, clean, percent } from "@/lib/task";

export type TaskResult = {
  ok: boolean;
  message: string;
  // After a save: the version the editor is now on.
  number?: number;
  // When another tab saved first: the newest version.
  head?: number;
};
const problem = (message: string, head?: number): TaskResult =>
  head ? { ok: false, message, head } : { ok: false, message };
const field = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};
const ID = /^[a-z0-9]{4,20}$/;
const account = "A private WorkBench account is required.";

// Writing tasks needs a database and a member account. Read-only accounts
// can open their tasks but not change them.
async function member() {
  const { id, access } = await requiredAccount();
  return db && id !== "local" && access.role === "member" ? id : null;
}

export async function saveTaskAction(
  _: TaskResult,
  form: FormData,
): Promise<TaskResult> {
  const owner = await member();
  if (!owner || !db) return problem(account);
  const id = z.uuid().safeParse(form.get("id"));
  const base = Number(field(form, "base"));
  const content = readTask(field(form, "content"));
  if (!id.success || !Number.isSafeInteger(base) || base < 0 || !content)
    return problem(
      "This task could not be read. Refresh the page and try again.",
    );
  let saved;
  try {
    saved = await saveTask(db, owner, id.data, base, content);
  } catch {
    // Never forward database details into a form response.
    return problem("Could not save the task. Try again.");
  }
  if ("problem" in saved) return problem(saved.problem, saved.head);
  // A new task gets its own address, so a reload keeps it. The address
  // replaces /tasks/new in the history, so Back never opens a form that
  // holds the saved task's ID.
  if (base === 0) {
    revalidatePath("/tasks");
    redirect(
      `/tasks/${saved.id}/edit?saved=${saved.number}`,
      RedirectType.replace,
    );
  }
  // Pages kept for Back and Forward now show an older version, so they
  // go. The editor keeps its own state, with anything typed meanwhile.
  if (!saved.unchanged) refresh();
  return {
    ok: true,
    number: saved.number,
    message: saved.unchanged
      ? `No changes since version ${saved.number}.`
      : `Saved as version ${saved.number}.`,
  };
}

export async function removeTask(
  _: TaskResult,
  form: FormData,
): Promise<TaskResult> {
  const owner = await member();
  if (!owner || !db) return problem(account);
  const id = z.uuid().safeParse(form.get("id"));
  if (!id.success) return problem("Refresh this page and try again.");
  try {
    if (!(await deleteTask(db, owner, id.data)))
      return problem("This task was already deleted.");
  } catch {
    return problem("Could not delete this task. Try again.");
  }
  revalidatePath("/tasks");
  redirect("/tasks");
}

const ticksShape = z.record(z.string().regex(ID), z.boolean());

export async function gradeAnswer(
  _: TaskResult,
  form: FormData,
): Promise<TaskResult> {
  const owner = await member();
  if (!owner || !db) return problem(account);
  const task = z.uuid().safeParse(form.get("task"));
  const number = Number(field(form, "number"));
  const source = field(form, "source") === "golden" ? "golden" : "model";
  let ticks: Record<string, boolean> | null = null;
  try {
    const parsed = ticksShape.safeParse(JSON.parse(field(form, "ticks")));
    if (parsed.success && Object.keys(parsed.data).length <= LIMITS.criteria)
      ticks = parsed.data;
  } catch {}
  if (!task.success || !Number.isSafeInteger(number) || number < 1 || !ticks)
    return problem("Refresh the page and try again.");
  const golden = source === "golden";
  const label = golden ? "Golden answer" : clean(field(form, "label"));
  const answer = golden ? null : clean(field(form, "answer"));
  if (!golden) {
    if (!label)
      return problem("Name the model and the app the answer came from.");
    if (label.length > LIMITS.label)
      return problem(`Keep the model's name under ${LIMITS.label} characters.`);
    if (!answer) return problem("Paste the model's answer.");
    if (answer.length > LIMITS.answer)
      return problem(
        `Answers can be up to ${LIMITS.answer.toLocaleString("en-US")} characters.`,
      );
  }
  let graded;
  try {
    graded = await saveGrade(db, owner, {
      task: task.data,
      number,
      source,
      label,
      answer,
      ticks,
    });
  } catch {
    return problem("Could not save the grade. Try again.");
  }
  if ("problem" in graded) return problem(graded.problem);
  revalidatePath(`/tasks/${task.data}`);
  revalidatePath("/tasks");
  const score = percent(graded.score);
  return {
    ok: true,
    message: golden
      ? graded.solved
        ? "Saved. Your golden answer meets every criterion."
        : `Saved. Your golden answer scored ${score}. It should meet every criterion, so fix the answer or the rubric.`
      : graded.solved
        ? "Saved. This answer scored 100%, so it solved the task."
        : `Saved. This answer scored ${score}, so your task beat it.`,
  };
}

export async function removeGrade(
  _: TaskResult,
  form: FormData,
): Promise<TaskResult> {
  const owner = await member();
  if (!owner || !db) return problem(account);
  const id = z.uuid().safeParse(form.get("id"));
  const task = z.uuid().safeParse(form.get("task"));
  if (!id.success || !task.success)
    return problem("Refresh this page and try again.");
  try {
    if (!(await deleteGrade(db, owner, id.data)))
      return problem("This grade was already deleted.");
  } catch {
    return problem("Could not delete this grade. Try again.");
  }
  revalidatePath(`/tasks/${task.data}`);
  revalidatePath("/tasks");
  return { ok: true, message: "Grade deleted." };
}
