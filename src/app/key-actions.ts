"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { db } from "@/lib/db/store";
import {
  keyFormat,
  keysEnabled,
  removeKey,
  saveKey,
} from "@/lib/db/provider-keys";
import { providers, providerLabel } from "@/lib/eval";

type Result = { ok: boolean; message: string };
const problem = (message: string) => ({ ok: false, message });
export async function updateKey(_: Result, form: FormData): Promise<Result> {
  const { id, access } = await requiredAccount();
  if (!db || id === "local" || access.role === "disabled")
    return problem("A private WorkBench account is required.");
  const input = z
    .object({
      provider: z.enum(providers),
      operation: z.enum(["save", "remove"]),
      version: z.union([z.literal(""), z.string().uuid()]),
    })
    .safeParse({
      provider: form.get("provider"),
      operation: form.get("operation"),
      version: form.get("version"),
    });
  if (!input.success) return problem("Refresh this page and try again.");
  const { provider, operation, version } = input.data;
  const name = providerLabel[provider];
  try {
    let changed = false;
    if (operation === "remove" && version) {
      changed = await removeKey(db, id, provider, version);
    } else if (operation === "save") {
      if (access.role !== "member" || !keysEnabled())
        return problem("Personal key storage is unavailable.");
      const raw = form.get("apiKey");
      if (typeof raw !== "string" || !keyFormat(provider, raw.trim()))
        return problem(`Enter a valid ${name} API key.`);
      changed = await saveKey(db, id, provider, raw.trim(), version || null);
    }
    if (!changed)
      return problem("Your saved key changed. Refresh the page and try again.");
  } catch {
    // Never forward database, crypto or provider details into a form response.
    return problem(
      "Could not update this key. Check the workspace configuration.",
    );
  }
  revalidatePath("/keys");
  revalidatePath("/runs/new");
  return {
    ok: true,
    message:
      operation === "remove"
        ? `${name} key removed.`
        : `${name} key saved. The provider will check it on your next run.`,
  };
}
