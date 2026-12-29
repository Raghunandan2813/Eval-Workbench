"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { MAX_ANSWER } from "@/lib/ai-check";
import { isAiProvider } from "@/lib/ai-models";
import { isTestId, MAX_QUESTION } from "@/lib/ai-test";
import {
  createTest,
  decideTry,
  deleteTest,
  startTry,
  stopTest,
} from "@/lib/db/ai-tests";
import * as reviews from "@/lib/db/reviews";
import { db } from "@/lib/db/store";
import * as tasks from "@/lib/db/tasks";
import { contentProblem, readFile } from "@/lib/file-contents";
import { filesProblem } from "@/lib/files";
import { MAX_NOTE } from "@/lib/limits";
import { readDirections, specProblem } from "@/lib/review";
import { isTaskId } from "@/lib/task";

const num = (n: number) => n.toLocaleString("en-US");
const text = (form: FormData, name: string) => {
  const value = form.get(name);
  // Browsers send line breaks as CRLF. One form keeps one ID either way.
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";
};
async function member() {
  const { id, access } = await requiredAccount();
  return db && id !== "local" && access.role === "member" ? id : null;
}
const noAccount = "A private WorkBench account is required.";

// Both actions return what went wrong, or "".
export async function addTest(_: string, form: FormData): Promise<string> {
  const owner = await member();
  if (!owner || !db) return noAccount;
  const nonce = z.uuid().safeParse(form.get("submission"));
  if (!nonce.success) return "Refresh the page before testing a question.";
  const question = text(form, "question"),
    answer = text(form, "answer");
  if (!question || question.length > MAX_QUESTION)
    return `Enter a question up to ${num(MAX_QUESTION)} characters.`;
  if (!answer || answer.length > MAX_ANSWER)
    return `Enter your exact answer, up to ${num(MAX_ANSWER)} characters.`;
  if ((question + answer).includes("\0"))
    return "The text has an unreadable character. Type it again without it.";
  const made = await createTest(db, owner, nonce.data, {
    question,
    answer,
    runCode: form.has("runCode"),
  }).catch(() => null);
  if (!made)
    return "Could not confirm this. Look in Your questions before trying again.";
  if ("problem" in made) return made.problem;
  revalidatePath("/ai-tests");
  redirect("/ai-tests/" + made.id);
}

// Saves a task, and checks it when that button was pressed. `problem` is null
// before the first save and "" after a good one. `seen` is the saved text the
// form knows.
export type Saved = { problem: string | null; seen: string };
export async function saveTask(last: Saved, form: FormData): Promise<Saved> {
  const no = (problem: string) => ({ ...last, problem });
  const owner = await member();
  if (!owner || !db) return no(noAccount);
  const nonce = z.uuid().safeParse(form.get("submission"));
  const id = text(form, "id");
  if (!nonce.success || (id && !isTaskId(id)))
    return no("Refresh the page, then try again.");
  const task = {
    title: text(form, "title"),
    sector: text(form, "sector"),
    prompt: text(form, "prompt"),
    golden: text(form, "golden"),
    rubric: text(form, "rubric"),
  };
  const files = (field: string) =>
    form.getAll(field).filter((f) => f instanceof File);
  const added = await Promise.all([
    ...files("input-file").map((f) => readFile(f, false)),
    ...files("golden-file").map((f) => readFile(f, true)),
  ]);
  const problem =
    filesProblem(added) ||
    added.map((f) => contentProblem(f.name, f.data)).find(Boolean);
  if (problem) return no(problem);
  const from = { id, seen: String(last.seen), nonce: nonce.data };
  const removed = form.getAll("removed-file").map(String);
  const saved = await tasks
    .saveTask(db, owner, from, task, form.has("check"), added, removed)
    .catch(() => null);
  if (!saved) return no("Could not save this. Try again.");
  if ("problem" in saved) return no(saved.problem);
  revalidatePath("/tasks");
  if (!id) redirect("/tasks/" + saved.id);
  revalidatePath("/tasks/" + id);
  return { problem: "", seen: saved.changedAt };
}

// Freezes the task as it is saved and checks it, without AI and for free.
export async function reviewTask(_: string, form: FormData): Promise<string> {
  const owner = await member();
  if (!owner || !db) return noAccount;
  const id = text(form, "id");
  if (!isTaskId(id)) return "Refresh the page, then try again.";
  const directions = readDirections(text(form, "directions"));
  if (!directions)
    return "Write one direction in each line, such as RESERVE > SHELF.";
  const spec = {
    ...{ deliverable: text(form, "deliverable"), rules: text(form, "rules") },
    // One choice for each file, by its name.
    roles: Object.fromEntries(
      [...form.keys()]
        .filter((name) => name.startsWith("role:"))
        .map((name) => [name.slice(5), text(form, name)]),
    ),
    ...{ directions, repair: form.has("repair") },
    proof: form.getAll("proof").map(String),
  };
  const problem = specProblem(spec);
  if (problem) return problem;
  const made = await reviews
    .reviewTask(db, owner, id, text(form, "seen"), spec)
    .catch(() => null);
  if (!made) return "Could not start the review. Try again.";
  if ("problem" in made) return made.problem;
  revalidatePath("/tasks/" + id);
  return "";
}

// The author's reason why an open question of a review is fine.
export async function acceptFinding(_: string, form: FormData) {
  const owner = await member();
  if (!owner || !db) return noAccount;
  const id = text(form, "id"),
    note = text(form, "note");
  if (!note || note.length > MAX_NOTE || note.includes("\0"))
    return `Write why this is fine, in up to ${MAX_NOTE} characters.`;
  const at = {
    ...{ review: text(form, "review"), rule: text(form, "rule") },
    place: text(form, "place"),
  };
  const saved = await reviews
    .acceptFinding(db, owner, at, note)
    .catch(() => null);
  if (saved === null) return "Could not save this. Try again.";
  if (isTaskId(id)) revalidatePath("/tasks/" + id);
  return saved ? "" : "This was already accepted, or its result has changed.";
}

// Every button on a question's own page. A task's has "again", which lets AI
// attempt it, "stop" and "delete".
export async function changeTest(_: string, form: FormData): Promise<string> {
  const owner = await member();
  if (!owner || !db) return noAccount;
  const id = text(form, "id"),
    target = text(form, "target"),
    operation = text(form, "operation");
  const refused = "Refresh this page and try again.";
  if (!isTestId(id) && !isTaskId(id)) return refused;
  const path = isTaskId(id) ? "/tasks" : "/ai-tests";
  let problem = "";
  try {
    if (operation === "again" && isTaskId(id))
      problem = (await tasks.startAttempt(db, owner, id))?.problem ?? "";
    else if (operation === "again" && isAiProvider(target))
      problem = (await startTry(db, owner, id, target))?.problem ?? "";
    else if (operation === "stop") await stopTest(db, owner, id);
    else if (
      operation === "solved" ||
      operation === "wrong" ||
      operation === "none"
    )
      problem = (await decideTry(db, owner, target, operation)) ? "" : refused;
    else if (operation === "delete" && isTaskId(id))
      await tasks.deleteTask(db, owner, id);
    else if (operation === "delete") await deleteTest(db, owner, id);
    else return refused;
  } catch {
    // Never forward database details into a page.
    return "Could not save this. Try again.";
  }
  revalidatePath(path);
  if (operation === "delete") redirect(path);
  revalidatePath(path + "/" + id);
  return problem;
}
