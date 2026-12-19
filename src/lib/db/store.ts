import type { Access } from "../access";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql, and, inArray, desc, count, asc } from "drizzle-orm";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import {
  datasets,
  usage,
  cases,
  runs,
  results,
  type Dataset,
  type Run,
} from "./schema";
import { demo, samples } from "../demo";
const connection = process.env.DATABASE_URL;
export const db = connection
  ? drizzle(
      postgres(connection, {
        prepare: false,
        max: 3,
        idle_timeout: 20,
        connect_timeout: 10,
      }),
    )
  : null;
function localFiles() {
  if (process.env.VERCEL)
    throw Error("Configure DATABASE_URL before deploying.");
  mkdirSync(".local", { recursive: true });
  return readdirSync(".local").filter((f) => f.endsWith(".json"));
}
function save(record: Dataset | Run) {
  localFiles();
  const path = ".local/" + record.id + ".json";
  writeFileSync(path + ".tmp", JSON.stringify(record));
  renameSync(path + ".tmp", path);
}
function read<T>(prefix: string): T[] {
  return localFiles()
    .filter((f) => f.startsWith(prefix))
    .map((f) => JSON.parse(readFileSync(".local/" + f, "utf8")));
}
export type Database = NonNullable<typeof db>;
export function limit(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1)
    throw Error("Invalid limit " + name);
  return value;
}
export const pageSize = 12;
function localOnly(owner: string) {
  if (owner !== "local") throw Error("Missing database");
}
export async function getDataset(
  owner: string,
  id: string,
  conn = db,
): Promise<Dataset | undefined> {
  if (id === demo.id) return demo;
  if (!conn) {
    localOnly(owner);
    return read<Dataset>("d-").find((d) => d.id === id);
  }
  const [d] = await conn
    .select()
    .from(datasets)
    .where(and(eq(datasets.id, id), eq(datasets.owner, owner)));
  if (!d) return;
  return {
    ...d,
    cases: await conn
      .select()
      .from(cases)
      .where(eq(cases.datasetId, d.id))
      .orderBy(cases.position)
      .limit(51),
  };
}
type View = {
  section: string;
  id?: string;
  page: number;
  dataset?: string;
  a?: string;
  b?: string;
};
export async function workspace(owner: string, v: View, conn = db) {
  const { section, id, page } = v;
  const offset = (page - 1) * pageSize;
  const runList = section === "runs" && !id,
    datasetList = section === "datasets" && !id;
  const compare = section === "compare";
  const runIds = [
    section === "runs" ? id : null,
    compare ? v.a : null,
    compare ? v.b : null,
  ].filter((x): x is string => typeof x === "string" && x.startsWith("r-"));
  const datasetId = section === "datasets" ? id : v.dataset;
  if (!conn) {
    localOnly(owner);
    const all = read<Run>("r-").sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const sets = read<Dataset>("d-").sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const full = [...all, ...samples];
    const ds = [...sets, demo].map((d) => ({
      ...d,
      runCount: full.filter((r) => r.datasetId === d.id).length,
    }));
    return { ds, runs: full, more: false };
  }
  const ownerFilter = eq(runs.owner, owner);
  const runQuery = conn.select().from(runs);
  const recent =
    section === "datasets" || id === "new"
      ? []
      : await runQuery
          .where(
            and(
              ownerFilter,
              compare ? eq(runs.status, "completed") : undefined,
            ),
          )
          .orderBy(desc(runs.createdAt), desc(runs.id))
          .offset(runList ? offset : 0)
          .limit(runList ? pageSize + 1 : compare ? 30 : id ? 0 : 5);
  const extra = runIds.length
    ? await conn
        .select()
        .from(runs)
        .where(and(ownerFilter, inArray(runs.id, runIds)))
    : [];
  if (section === "runs" && id && extra[0]) {
    const previous = await conn
      .select()
      .from(runs)
      .where(
        and(
          ownerFilter,
          eq(runs.datasetId, extra[0].datasetId),
          eq(runs.status, "completed"),
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(2);
    extra.push(...previous);
  }
  const selected = Array.from(
    new Map(
      [...(runList ? recent.slice(0, pageSize) : recent), ...extra].map((r) => [
        r.id,
        r,
      ]),
    ).values(),
  );
  const keys = selected.map((r) => r.id);
  const fullIds = compare
    ? [v.a ?? selected[1]?.id, v.b ?? selected[0]?.id]
    : [id];
  const detailed = selected.filter((r) => fullIds.includes(r.id));
  const detailKeys = detailed.map((r) => r.id);
  const items = keys.length
    ? await conn
        .select({
          id: results.id,
          caseId: results.caseId,
          runId: results.runId,
          output: detailKeys.length
            ? sql<string>`case when ${inArray(results.runId, detailKeys)} then ${results.output} else '' end`
            : sql<string>`''`,
          passed: results.passed,
          error: results.error,
          latency: results.latency,
          tokensIn: results.tokensIn,
          tokensOut: results.tokensOut,
        })
        .from(results)
        .where(inArray(results.runId, keys))
    : [];
  const history: Run[] = selected.map((r) => ({
    ...r,
    results: items.filter((x) => x.runId === r.id),
  }));
  const owned = eq(datasets.owner, owner);
  const sets =
    datasetList || !section || id === "new"
      ? await conn
          .select()
          .from(datasets)
          .where(owned)
          .orderBy(desc(datasets.createdAt), desc(datasets.id))
          .offset(datasetList ? offset : 0)
          .limit(datasetList ? pageSize + 1 : !section ? 3 : 30)
      : [];
  const needed = [
    ...new Set([
      ...selected.map((r) => r.datasetId),
      ...(typeof datasetId === "string" ? [datasetId] : []),
    ]),
  ];
  const others = needed.length
    ? await conn
        .select()
        .from(datasets)
        .where(and(owned, inArray(datasets.id, needed)))
    : [];
  const chosen = Array.from(
    new Map(
      [...(datasetList ? sets.slice(0, pageSize) : sets), ...others].map(
        (d) => [d.id, d],
      ),
    ).values(),
  );
  const ids = chosen.map((d) => d.id);
  const detailSets = ids.filter((k) =>
    section === "datasets" ? k === id : detailed.some((r) => r.datasetId === k),
  );
  const [data, totals, counts] = ids.length
    ? await Promise.all([
        detailSets.length
          ? conn
              .select()
              .from(cases)
              .where(inArray(cases.datasetId, detailSets))
              .orderBy(asc(cases.position))
          : [],
        conn
          .select({ id: cases.datasetId, n: count() })
          .from(cases)
          .where(inArray(cases.datasetId, ids))
          .groupBy(cases.datasetId),
        conn
          .select({ id: runs.datasetId, n: count() })
          .from(runs)
          .where(and(ownerFilter, inArray(runs.datasetId, ids)))
          .groupBy(runs.datasetId),
      ])
    : [[], [], []];
  const ds: Dataset[] = chosen.map((d) => ({
    ...d,
    cases: data.filter((c) => c.datasetId === d.id),
    caseCount: totals.find((x) => x.id === d.id)?.n || 0,
    runCount: counts.find((x) => x.id === d.id)?.n || 0,
  }));
  const [demoCount] =
    section === "datasets" || !section
      ? await conn
          .select({ n: count() })
          .from(runs)
          .where(and(ownerFilter, eq(runs.datasetId, demo.id)))
      : [];
  ds.push({ ...demo, runCount: samples.length + (demoCount?.n || 0) });
  return {
    ds,
    runs: [...history, ...samples],
    more:
      (runList && recent.length > pageSize) ||
      (datasetList && sets.length > pageSize),
  };
}
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
async function reserve(tx: Tx, key: string, n: number, max: number) {
  if (n > max) return false;
  const rows = await tx
    .insert(usage)
    .values({ key, used: n })
    .onConflictDoUpdate({
      target: usage.key,
      set: { used: sql`${usage.used} + ${n}` },
      setWhere: sql`${usage.used} + ${n} <= ${max}`,
    })
    .returning();
  return !!rows.length;
}
export async function insertDataset(
  owner: string,
  d: Dataset,
  conn = db,
  access?: Access,
) {
  if (access && (access.role !== "member" || access.uploads === 0))
    return false;
  if (!conn) {
    localOnly(owner);
    save(d);
    return true;
  }
  return conn.transaction(async (tx) => {
    if (
      !(await reserve(
        tx,
        "upload:" + owner + ":" + d.createdAt.slice(0, 10),
        1,
        Math.min(limit("DAILY_UPLOAD_LIMIT", 20), access?.uploads ?? Infinity),
      ))
    )
      return false;
    await tx.insert(datasets).values({ ...d, owner });
    await tx.insert(cases).values(d.cases);
    return true;
  });
}
class Capacity extends Error {}
export async function startRun(
  owner: string,
  r: Run,
  conn = db,
  access?: Access,
) {
  if (access && (access.role !== "member" || access.runs === 0)) return false;
  const max = Math.min(limit("DAILY_RUN_LIMIT", 10), access?.runs ?? Infinity),
    day = r.createdAt.slice(0, 10);
  if (!conn) {
    localOnly(owner);
    if (
      read<Run>("r-").filter((x) => x.createdAt.startsWith(day)).length >= max
    )
      return false;
    save(r);
    return true;
  }
  try {
    return await conn.transaction(async (tx) => {
      if (r.datasetId === demo.id) {
        await tx
          .insert(datasets)
          .values({ ...demo, owner: "demo" })
          .onConflictDoNothing();
        await tx.insert(cases).values(demo.cases).onConflictDoNothing();
      } else {
        const [owned] = await tx
          .select()
          .from(datasets)
          .where(and(eq(datasets.id, r.datasetId), eq(datasets.owner, owner)));
        if (!owned) return false;
      }
      const [size] = await tx
        .select({ n: count() })
        .from(cases)
        .where(eq(cases.datasetId, r.datasetId));
      if (!size.n || size.n > 50) return false;
      if (
        !(await reserve(tx, "run:" + owner + ":" + day, 1, max)) ||
        !(await reserve(
          tx,
          "cases:" + day,
          size.n,
          limit("GLOBAL_DAILY_CASE_LIMIT", 10000),
        ))
      )
        throw new Capacity();
      await tx.insert(runs).values({ ...r, owner, status: "queued" });
      return true;
    });
  } catch (e) {
    if (e instanceof Capacity) return false;
    throw e;
  }
}
export function saveLocal(r: Run) {
  if (db) throw Error("Local only");
  save(r);
}

export async function progress(owner: string, id: string, conn = db) {
  if (!conn) {
    localOnly(owner);
    const r = read<Run>("r-").find((x) => x.id === id);
    return r ? { status: r.status, count: r.results.length } : null;
  }
  const [row] = await conn
    .select({ status: runs.status, count: count(results.id) })
    .from(runs)
    .leftJoin(results, eq(results.runId, runs.id))
    .where(and(eq(runs.owner, owner), eq(runs.id, id)))
    .groupBy(runs.id, runs.status);
  return row ?? null;
}
