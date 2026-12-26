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
import { db } from "@/lib/db/store";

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

// Every button on a question's own page.
export async function changeTest(_: string, form: FormData): Promise<string> {
  const owner = await member();
  if (!owner || !db) return noAccount;
  const id = text(form, "id"),
    target = text(form, "target"),
    operation = text(form, "operation");
  const refused = "Refresh this page and try again.";
  if (!isTestId(id)) return refused;
  let problem = "";
  try {
    if (operation === "again" && isAiProvider(target))
      problem = (await startTry(db, owner, id, target))?.problem ?? "";
    else if (operation === "stop") await stopTest(db, owner, id);
    else if (
      operation === "solved" ||
      operation === "wrong" ||
      operation === "none"
    )
      problem = (await decideTry(db, owner, target, operation)) ? "" : refused;
    else if (operation === "delete") await deleteTest(db, owner, id);
    else return refused;
  } catch {
    // Never forward database details into a page.
    return "Could not save this. Try again.";
  }
  revalidatePath("/ai-tests");
  if (operation === "delete") redirect("/ai-tests");
  revalidatePath("/ai-tests/" + id);
  return problem;
}
