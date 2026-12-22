"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { db } from "@/lib/db/store";
import { createToken, deleteToken } from "@/lib/db/tokens";
import { cleanLabel, MAX_LABEL_LENGTH } from "@/lib/eval";

export type TokenResult = {
  ok: boolean;
  message: string;
  // Sent once, to the person who made it. Never stored in plain text.
  token?: string;
};
const problem = (message: string) => ({ ok: false, message });

export async function makeToken(
  _: TokenResult,
  form: FormData,
): Promise<TokenResult> {
  const { id: owner, access } = await requiredAccount();
  if (!db || owner === "local" || access.role !== "member")
    return problem("A private WorkBench account is required.");
  const name = cleanLabel(form.get("name"));
  if (!name)
    return problem(
      `Name the token, up to ${MAX_LABEL_LENGTH} characters, such as GitHub Actions.`,
    );
  try {
    const made = await createToken(db, owner, name);
    if ("problem" in made) return problem(made.problem);
    revalidatePath("/ci");
    return {
      ok: true,
      message: `Token "${name}" made. Copy it now: it won't be shown again.`,
      token: made.token,
    };
  } catch {
    // Never forward database details into a form response.
    return problem("Could not make the token. Try again.");
  }
}

export async function removeToken(
  _: TokenResult,
  form: FormData,
): Promise<TokenResult> {
  const { id: owner, access } = await requiredAccount();
  // Like keys and connections, any active account can delete its own.
  if (!db || owner === "local" || access.role === "disabled")
    return problem("A private WorkBench account is required.");
  const id = z.uuid().safeParse(form.get("id"));
  if (!id.success) return problem("Refresh this page and try again.");
  try {
    if (!(await deleteToken(db, owner, id.data)))
      return problem("This token was already deleted.");
  } catch {
    return problem("Could not delete the token. Try again.");
  }
  revalidatePath("/ci");
  return { ok: true, message: "Token deleted. Requests that use it now fail." };
}
