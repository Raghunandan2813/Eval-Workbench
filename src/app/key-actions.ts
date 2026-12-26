"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requiredAccount } from "@/lib/auth";
import { db } from "@/lib/db/store";
import {
  adminKey,
  keyFormat,
  keysEnabled,
  personalKey,
  removeKey,
  saveKey,
} from "@/lib/db/provider-keys";
import { keyTestGate } from "@/lib/attempts";
import { aiProviders, isAiProvider } from "@/lib/ai-models";
import { aiModels } from "@/lib/ai-test";
import { formatCost, providerLabel, providers } from "@/lib/eval";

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
      const value = typeof raw === "string" ? raw.trim() : "";
      if (!keyFormat(provider, value))
        return problem(
          adminKey(value)
            ? "That's an admin key. It can control a whole organization, so WorkBench doesn't store it. Create a normal API key instead."
            : `Enter a valid ${name} API key.`,
        );
      changed = await saveKey(db, id, provider, value, version || null);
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
        : isAiProvider(provider)
          ? `${name} key saved. Send a test question to check it.`
          : `${name} key saved. The provider will check it on your next run.`,
  };
}

export type KeyTest = Result & { detail?: string };
// One tiny question shows the key works before a real test. Low effort and
// a 2,000-token limit cap it at a few cents; it usually costs far less.
const TEST_QUESTION = "What is 17 × 23? Reply with the number only.";
export async function testKey(_: KeyTest, form: FormData): Promise<KeyTest> {
  const { id, access } = await requiredAccount();
  if (!db || id === "local" || access.role !== "member" || !keysEnabled())
    return problem("A private WorkBench account with key storage is required.");
  const input = z
    .object({ provider: z.enum(aiProviders), version: z.string().uuid() })
    .safeParse({
      provider: form.get("provider"),
      version: form.get("version"),
    });
  if (!input.success) return problem("Refresh this page and try again.");
  const { provider, version } = input.data;
  const model = aiModels[provider].name;
  try {
    const wait = await keyTestGate(id);
    if (wait)
      return problem(
        `That's 20 tests this hour. Try again in ${Math.ceil(wait / 60)} min.`,
      );
    const key = await personalKey(db, id, provider, version);
    if (!key)
      return problem("Your saved key changed. Refresh the page and try again.");
    // Loaded only here, so no other page loads the provider SDKs.
    const { askModel } = await import("@/lib/ai-call");
    const reply = await askModel(provider, key, {
      question: TEST_QUESTION,
      effort: "low",
      maxTokens: 2000,
      timeoutMs: 45_000,
    });
    if (!reply.ok) return problem(reply.error);
    const { usage: u } = reply;
    const answer = reply.answer.replace(/\s+/g, " ").trim();
    const shown = answer.length > 80 ? answer.slice(0, 79) + "…" : answer;
    const n = (k: number) => k.toLocaleString("en-US");
    return {
      ok: true,
      message:
        reply.finish === "refused"
          ? `Your key works, but ${model} declined to answer.`
          : reply.finish === "cut_off"
            ? `Your key works, but ${model} reached the token limit first.`
            : shown
              ? `Your key works. ${model} answered “${shown}” in ${(reply.ms / 1000).toFixed(1)} s.`
              : `Your key works, but ${model} sent an empty answer.`,
      detail: `${n(u.input + u.cached + u.cacheWrite)} input and ${n(u.output)} output tokens · ${formatCost(reply.costUsd)}, billed to your ${providerLabel[provider]} account.`,
    };
  } catch {
    // Never forward database, crypto or provider details into a form response.
    return problem(
      "Could not run the test. Check the workspace configuration.",
    );
  }
}
