// Server and background worker only. Browsers receive ConnectionView.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { and, asc, count, eq, sql } from "drizzle-orm";
import {
  connections,
  usage,
  type ConnectionSettings,
  type RunSettings,
} from "./schema";
import { masterKey } from "./provider-keys";
import { rows, type Database } from "./store";
import {
  connectionFormats,
  priceSettings,
  waitText,
  LONG_WAIT_SECONDS,
  MAX_CONNECTIONS,
  type ChatbotTarget,
  type ConnectionFormat,
  type ConnectionView,
} from "../connections";
import { chatbotModel } from "../eval";

// The worker's pause after this chatbot asked it to wait: the chatbot
// branch of cooldownKey in queue.ts.
export const chatbotPauseKey = (id: string) =>
  "chatbot:resume:" + chatbotModel(id);

// Bind each key to its owner, connection and address. A database change
// can't move a key to another account or send it to another address.
function aad(owner: string, id: string, url: string) {
  return Buffer.from(JSON.stringify(["connection-v1", owner, id, url]));
}

function seal(
  secret: Buffer,
  owner: string,
  id: string,
  url: string,
  key: string,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(aad(owner, id, url));
  const data = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function unseal(
  secret: Buffer,
  owner: string,
  id: string,
  url: string,
  sealed: string,
) {
  try {
    const data = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      data.subarray(0, 12),
    );
    decipher.setAAD(aad(owner, id, url));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

// A short key gets no hint, so a hint never reveals much of a key.
const hintOf = (key: string) => (key.length >= 12 ? key.slice(-4) : null);
const storage =
  "Key storage is unavailable. Ask the administrator to configure the encryption secret.";

export type ConnectionInput = {
  name: string;
  format: ConnectionFormat;
  url: string;
  settings: ConnectionSettings;
  rpm: number;
  timeoutMs: number;
  // A new key, null to remove the saved key, or undefined to keep it.
  key?: string | null;
};

// A unique constraint refused the row, such as a name already in use.
export function duplicate(error: unknown) {
  const e = error as { code?: string; cause?: { code?: string } };
  return (e.code ?? e.cause?.code) === "23505";
}
const nameTaken = (name: string) =>
  `You already have a connection named "${name}". Choose another name.`;

// Compare the settings that shape requests, whatever order the database
// returns their keys in. Prices only change cost estimates, so they're
// left out: a new price keeps unfinished runs going.
const notSent = new Set<string>(priceSettings);
function sameSettings(a: ConnectionSettings, b: ConnectionSettings) {
  const canonical = (s: ConnectionSettings) =>
    JSON.stringify(
      Object.entries(s)
        .filter(
          ([key, value]) =>
            value !== undefined && value !== null && !notSent.has(key),
        )
        .sort(([x], [y]) => x.localeCompare(y)),
    );
  return canonical(a) === canonical(b);
}
// The prices a run saves for its cost estimate, only those that are set.
function prices(s: ConnectionSettings) {
  const saved: Pick<ConnectionSettings, (typeof priceSettings)[number]> = {};
  for (const field of priceSettings) {
    const value = s[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0)
      saved[field] = value;
  }
  return saved;
}

export async function connectionList(
  conn: Database | null,
  owner: string,
): Promise<ConnectionView[]> {
  if (!conn) return [];
  const list = await conn
    .select({
      id: connections.id,
      name: connections.name,
      format: connections.format,
      url: connections.url,
      settings: connections.settings,
      hasKey: sql<boolean>`${connections.sealed} is not null`,
      hint: connections.hint,
      rpm: connections.rpm,
      timeoutMs: connections.timeoutMs,
      version: connections.version,
      updatedAt: connections.updatedAt,
    })
    .from(connections)
    .where(eq(connections.owner, owner))
    .orderBy(asc(connections.createdAt), asc(connections.id));
  return list.filter((c): c is ConnectionView =>
    connectionFormats.includes(c.format as ConnectionFormat),
  );
}

export async function createConnection(
  conn: Database,
  owner: string,
  input: ConnectionInput,
): Promise<{ id: string } | { problem: string }> {
  const secret = input.key ? masterKey() : null;
  if (input.key && !secret) return { problem: storage };
  const id = randomUUID();
  try {
    return await conn.transaction(async (tx) => {
      // One create at a time per owner, so the limit holds under races.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${"connections:" + owner}))`,
      );
      const [{ total }] = await tx
        .select({ total: count() })
        .from(connections)
        .where(eq(connections.owner, owner));
      if (total >= MAX_CONNECTIONS)
        return {
          problem: `You can save up to ${MAX_CONNECTIONS} connections. Delete one to add another.`,
        };
      await tx.insert(connections).values({
        id,
        owner,
        name: input.name,
        format: input.format,
        url: input.url,
        settings: input.settings,
        sealed:
          input.key && secret
            ? seal(secret, owner, id, input.url, input.key)
            : null,
        hint: input.key ? hintOf(input.key) : null,
        rpm: input.rpm,
        timeoutMs: input.timeoutMs,
      });
      return { id };
    });
  } catch (error) {
    if (duplicate(error)) return { problem: nameTaken(input.name) };
    throw error;
  }
}

// Returns a problem to show, or null once saved. A version from a stale
// tab never overwrites newer settings.
export async function updateConnection(
  conn: Database,
  owner: string,
  id: string,
  version: number,
  input: ConnectionInput,
): Promise<string | null> {
  try {
    return await conn.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(connections)
        .where(and(eq(connections.id, id), eq(connections.owner, owner)))
        .for("update");
      if (!current) return "This connection was deleted. Refresh the page.";
      if (current.version !== version)
        return "This connection changed in another tab. Refresh the page and try again.";
      const moved = current.url !== input.url;
      // A saved key is only ever sent to the address it was saved with.
      if (moved && current.sealed && input.key === undefined)
        return "Enter the key again to use it with the new address, or remove the saved key.";
      let { sealed, hint } = current;
      if (input.key === null) {
        sealed = null;
        hint = null;
      } else if (input.key) {
        const secret = masterKey();
        if (!secret) return storage;
        sealed = seal(secret, owner, id, input.url, input.key);
        hint = hintOf(input.key);
      }
      // Requests change, so unfinished runs on the old version stop.
      // Renaming alone keeps them going.
      const changed =
        moved ||
        sealed !== current.sealed ||
        current.format !== input.format ||
        current.rpm !== input.rpm ||
        current.timeoutMs !== input.timeoutMs ||
        !sameSettings(current.settings, input.settings);
      await tx
        .update(connections)
        .set({
          name: input.name,
          format: input.format,
          url: input.url,
          settings: input.settings,
          sealed,
          hint,
          rpm: input.rpm,
          timeoutMs: input.timeoutMs,
          version: changed ? current.version + 1 : current.version,
          updatedAt: sql`now()`,
        })
        .where(and(eq(connections.id, id), eq(connections.owner, owner)));
      // A pause came from the old requests, such as a model whose daily
      // limit is used up. The next run tries the new ones right away.
      if (changed)
        await tx.delete(usage).where(eq(usage.key, chatbotPauseKey(id)));
      return null;
    });
  } catch (error) {
    if (duplicate(error)) return nameTaken(input.name);
    throw error;
  }
}

export async function deleteConnection(
  conn: Database,
  owner: string,
  id: string,
) {
  const removed = await conn
    .delete(connections)
    .where(and(eq(connections.id, id), eq(connections.owner, owner)))
    .returning({ id: connections.id });
  return removed.length === 1;
}

// Saved with a new run: the version it must use, what its pages show and
// the prices its cost is estimated with. A later price change only
// affects new runs.
export async function connectionSnapshot(
  conn: Database,
  owner: string,
  id: string,
): Promise<NonNullable<RunSettings["connection"]> | null> {
  const [row] = await conn
    .select({
      id: connections.id,
      version: connections.version,
      name: connections.name,
      rpm: connections.rpm,
      timeoutMs: connections.timeoutMs,
      settings: connections.settings,
    })
    .from(connections)
    .where(and(eq(connections.id, id), eq(connections.owner, owner)));
  if (!row) return null;
  const { settings, ...snapshot } = row;
  return { ...snapshot, ...prices(settings) };
}

// A run started during a long pause would sit queued for hours with no
// word, so it is refused with the time left. One primary-key read, on the
// same database clock as clockSeconds in queue.ts.
export async function pauseProblem(conn: Database, id: string) {
  const [row] = await rows<{ wait: number }>(
    conn,
    sql`select ${usage.used} - floor(extract(epoch from now() - timestamptz '2025-01-01 00:00:00+00'))::int as wait
      from ${usage} where ${usage.key} = ${chatbotPauseKey(id)}`,
  );
  const wait = Number(row?.wait ?? 0);
  return wait > LONG_WAIT_SECONDS
    ? `This chatbot asked WorkBench to wait ${waitText(wait)} before sending more messages. Start the run after that, or edit the connection, for example to use another model or key.`
    : null;
}

// Everything needed to send messages, including the key. Never send the
// result to a browser. With a version, a changed connection is refused.
export async function chatbotTarget(
  conn: Database,
  owner: string,
  id: string,
  version?: number,
): Promise<ChatbotTarget | string> {
  const [row] = await conn
    .select({
      format: connections.format,
      url: connections.url,
      settings: connections.settings,
      sealed: connections.sealed,
      version: connections.version,
      timeoutMs: connections.timeoutMs,
    })
    .from(connections)
    .where(and(eq(connections.id, id), eq(connections.owner, owner)));
  if (!row)
    return "This chatbot connection was deleted. Start a new run with another connection.";
  if (version !== undefined && row.version !== version)
    return "This connection changed after the run started. Start a new run to use the new settings.";
  if (!connectionFormats.includes(row.format as ConnectionFormat))
    return "This connection uses an unsupported format. Check it in Connections.";
  let key: string | null = null;
  if (row.sealed) {
    const secret = masterKey();
    key = secret && unseal(secret, owner, id, row.url, row.sealed);
    if (!key)
      return "The saved chatbot key could not be read. Enter the key again in Connections.";
  }
  return {
    format: row.format as ConnectionFormat,
    url: row.url,
    settings: row.settings,
    key,
    timeoutMs: row.timeoutMs,
  };
}

// At most 10 test messages per account per minute. One small write.
export async function testAllowed(conn: Database, owner: string) {
  const minute = Math.floor(Date.now() / 60000);
  const allowed = await rows<{ key: string }>(
    conn,
    sql`
    insert into usage_limits as u ("key", used)
    values (${"test:" + owner + ":" + minute}, 1)
    on conflict ("key") do update set used = u.used + 1 where u.used < 10
    returning "key"`,
  );
  return allowed.length === 1;
}
