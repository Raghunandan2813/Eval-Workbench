// Server and background worker only. Client components receive KeyOptions.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  providers,
  type KeyOptions,
  type Provider,
  type WorkspaceProvider,
} from "../eval";
import { providerKeys } from "./schema";
import type { Database } from "./store";

// Also seals chatbot connection keys, with a different binding.
export function masterKey() {
  const encoded = process.env.PROVIDER_KEY_ENCRYPTION_KEY?.trim();
  if (!encoded) return null;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === 32 && bytes.toString("base64") === encoded
    ? bytes
    : null;
}

export function keysEnabled() {
  return masterKey() !== null;
}

export function workspaceKey(provider: WorkspaceProvider) {
  // Keep the web form and server action in sync with personal-only workers.
  const scope = process.env.WORKER_SCOPE?.trim();
  if (scope && scope !== "all") return null;
  const keys: Record<WorkspaceProvider, string | undefined> = {
    groq: process.env.GROQ_API_KEY,
    gemini: process.env.GEMINI_API_KEY,
  };
  return keys[provider]?.trim() || null;
}

export async function keyOptions(
  conn: Database | null,
  owner: string,
): Promise<KeyOptions> {
  const personal: KeyOptions["personal"] = {};
  if (conn) {
    const entries = await conn
      .select({
        id: providerKeys.id,
        provider: providerKeys.provider,
        saved: providerKeys.createdAt,
      })
      .from(providerKeys)
      .where(eq(providerKeys.owner, owner));
    for (const { id, provider, saved } of entries) {
      if ((providers as readonly string[]).includes(provider))
        personal[provider as Provider] = { id, saved: saved.slice(0, 10) };
    }
  }
  return {
    enabled: !!conn && keysEnabled(),
    personal,
    workspace: {
      groq: !!workspaceKey("groq"),
      gemini: !!workspaceKey("gemini"),
    },
  };
}

// Bind each ciphertext to the account, provider and immutable key version.
// A database change cannot move a key to a different user or provider.
function aad(owner: string, provider: Provider, id: string) {
  return Buffer.from(JSON.stringify(["v1", owner, provider, id]));
}

// Anthropic and OpenAI admin keys can control a whole organization, so
// WorkBench never stores one, even encrypted. Prefixes from their docs.
export const adminKey = (value: string) =>
  value.startsWith("sk-ant-admin") || value.startsWith("sk-admin-");

export function keyFormat(provider: Provider, value: string) {
  if (!/^[!-~]{16,512}$/.test(value)) return false;
  // Catch a key pasted into another provider's field before any request.
  // Anthropic keys start "sk-ant-"; other OpenAI keys start "sk-".
  switch (provider) {
    case "groq":
      return value.startsWith("gsk_");
    case "gemini":
      return !value.startsWith("gsk_") && !value.startsWith("sk-");
    case "anthropic":
      return value.startsWith("sk-ant-") && !adminKey(value);
    case "openai":
      return (
        value.startsWith("sk-") &&
        !value.startsWith("sk-ant-") &&
        !adminKey(value)
      );
  }
}

export async function saveKey(
  conn: Database,
  owner: string,
  provider: Provider,
  value: string,
  previous: string | null,
) {
  const secret = masterKey();
  if (!secret || !keyFormat(provider, value)) return false;
  const id = randomUUID(),
    iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(aad(owner, provider, id));
  const encrypted = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
    "base64",
  );
  const entry = {
    id,
    owner,
    provider,
    sealed,
    createdAt: new Date().toISOString(),
  };
  // A stale settings tab must never replace a newer key.
  const changed = previous
    ? await conn
        .update(providerKeys)
        .set(entry)
        .where(
          and(
            eq(providerKeys.owner, owner),
            eq(providerKeys.provider, provider),
            eq(providerKeys.id, previous),
          ),
        )
        .returning({ id: providerKeys.id })
    : await conn
        .insert(providerKeys)
        .values(entry)
        .onConflictDoNothing()
        .returning({ id: providerKeys.id });
  return changed.length === 1;
}

export async function removeKey(
  conn: Database,
  owner: string,
  provider: Provider,
  id: string,
) {
  const removed = await conn
    .delete(providerKeys)
    .where(
      and(
        eq(providerKeys.owner, owner),
        eq(providerKeys.provider, provider),
        eq(providerKeys.id, id),
      ),
    )
    .returning({ id: providerKeys.id });
  return removed.length === 1;
}

export async function personalKey(
  conn: Database,
  owner: string,
  provider: Provider,
  id: string,
) {
  const secret = masterKey();
  if (!secret) return null;
  const [row] = await conn
    .select({ sealed: providerKeys.sealed })
    .from(providerKeys)
    .where(
      and(
        eq(providerKeys.owner, owner),
        eq(providerKeys.provider, provider),
        eq(providerKeys.id, id),
      ),
    );
  if (!row) return null;
  try {
    const data = Buffer.from(row.sealed, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      data.subarray(0, 12),
    );
    decipher.setAAD(aad(owner, provider, id));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
