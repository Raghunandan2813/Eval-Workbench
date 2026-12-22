"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { db } from "@/lib/db/store";
import { probeChatbot } from "@/lib/chatbot";
import {
  chatbotTarget,
  createConnection,
  deleteConnection,
  testAllowed,
  updateConnection,
} from "@/lib/db/connections";
import { parseConnectionForm } from "@/lib/connection-form";

export type ConnectionResult = { ok: boolean; message: string };
export type TestResult = ConnectionResult & {
  reply?: string;
  latency?: number;
};
const problem = (message: string) => ({ ok: false, message });
const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

async function member() {
  const { id, access } = await requiredAccount();
  return db && id !== "local" && access.role === "member" ? id : null;
}

export async function saveConnection(
  _: ConnectionResult,
  form: FormData,
): Promise<ConnectionResult> {
  const owner = await member();
  if (!owner || !db) return problem("A private WorkBench account is required.");
  const parsed = parseConnectionForm(form);
  if (parsed.problem !== undefined) return problem(parsed.problem);
  const { id, version, input } = parsed;
  let created: string | null = null;
  try {
    if (id) {
      const failed = await updateConnection(db, owner, id, version, input);
      if (failed) return problem(failed);
    } else {
      const result = await createConnection(db, owner, input);
      if ("problem" in result) return problem(result.problem);
      created = result.id;
    }
  } catch {
    // Never forward database or crypto details into a form response.
    return problem(
      "Could not save this connection. Check the workspace configuration.",
    );
  }
  revalidatePath("/connections");
  revalidatePath("/runs/new");
  if (created) redirect("/connections/" + created + "?saved=1");
  return { ok: true, message: "Connection saved." };
}

export async function removeConnection(
  _: ConnectionResult,
  form: FormData,
): Promise<ConnectionResult> {
  const { id: owner, access } = await requiredAccount();
  // Like personal keys, any active account can delete its own secret.
  if (!db || owner === "local" || access.role === "disabled")
    return problem("A private WorkBench account is required.");
  const id = z.uuid().safeParse(form.get("id"));
  if (!id.success) return problem("Refresh this page and try again.");
  try {
    if (!(await deleteConnection(db, owner, id.data)))
      return problem("This connection was already deleted.");
  } catch {
    return problem("Could not delete this connection. Try again.");
  }
  revalidatePath("/connections");
  revalidatePath("/runs/new");
  redirect("/connections");
}

// Sends one message with the saved settings and shows the reply. The key
// never leaves the server.
export async function testConnection(
  _: TestResult,
  form: FormData,
): Promise<TestResult> {
  const owner = await member();
  if (!owner || !db) return problem("A private WorkBench account is required.");
  const id = z.uuid().safeParse(form.get("id"));
  const message = text(form, "message").trim();
  if (!id.success) return problem("Refresh this page and try again.");
  if (!message || message.length > 4000 || message.includes("\0"))
    return problem("Enter a test message up to 4,000 characters.");
  try {
    if (!(await testAllowed(db, owner)))
      return problem("You can send 10 test messages a minute. Wait a moment.");
    const target = await chatbotTarget(db, owner, id.data);
    if (typeof target === "string") return problem(target);
    const reply = await probeChatbot(target, message);
    if ("failure" in reply)
      return problem(reply.failure.error ?? "The test message failed.");
    return {
      ok: true,
      message: `Reply in ${reply.latency.toLocaleString("en-US")} ms.`,
      reply: reply.answer.slice(0, 2000),
      latency: reply.latency,
    };
  } catch {
    return problem("Could not send the test message. Try again.");
  }
}
