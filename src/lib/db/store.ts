import type { Access } from "../access";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { type SQL, eq, sql, and, inArray, desc, count } from "drizzle-orm";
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
import {
  compare as compareRuns,
  countChanges,
  totalsFor,
  type ChangeCounts,
} from "../eval";
import { BATCH_SIZE, DEFAULT_DAILY_CASES, MAX_CASES } from "../limits";
const connection = process.env.DATABASE_URL;
export const db = connection
  ? drizzle(
      postgres(connection, {
        prepare: false,
        max: 3,
        idle_timeout: 60,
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
      .limit(MAX_CASES + 1),
  };
}
// Validate the entire dataset at launch without transferring all the questions
// from Postgres to the web server. The worker reads the inputs as it needs them.
export async function runInputs(owner: string, id: string, conn = db) {
  if (!conn || id === demo.id) {
    const dataset = await getDataset(owner, id, conn);
    const items = dataset?.cases ?? [];
    return {
      total: items.length,
      missing: items.some((c) => !c.expected?.trim()),
      items,
    };
  }
  const [summary] = await conn
    .select({
      total: count(),
      missing: sql<boolean>`bool_or(coalesce(${cases.expected}, '') ~ '^[[:space:]]*$')`,
    })
    .from(datasets)
    .innerJoin(cases, eq(cases.datasetId, datasets.id))
    .where(and(eq(datasets.owner, owner), eq(datasets.id, id)));
  return { ...summary, items: [] };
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
  const caseOffset = (v.page - 1) * BATCH_SIZE;
  if (!conn) {
    localOnly(owner);
    const all = read<Run>("r-").sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const sets = read<Dataset>("d-").sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const full = [...all, ...samples];
    const ds: Dataset[] = [...sets, demo].map((d) => ({
      ...d,
      caseCount: d.cases.length,
      cases: d.cases.slice(caseOffset, caseOffset + BATCH_SIZE),
      runCount: full.filter((r) => r.datasetId === d.id).length,
    }));
    const visible = new Set(ds.flatMap((d) => d.cases.map((c) => c.id)));
    const history: Run[] = full.map((r) => ({
      ...r,
      totals: totalsFor(r.results),
      results: r.results.filter((row) => visible.has(row.caseId)),
    }));
    const done = full.filter((r) => r.status === "completed");
    const a = done.find((r) => r.id === v.a) ?? done[1];
    const b = done.find((r) => r.id === v.b) ?? done[0];
    const changes =
      v.section === "compare" && a.datasetId === b.datasetId && a !== b
        ? countChanges(compareRuns(a, b))
        : null;
    return { ds, runs: history, more: false, changes };
  }

  const { section, id, page } = v;
  const offset = (page - 1) * pageSize;
  const runList = section === "runs" && !id;
  const datasetList = section === "datasets" && !id;
  const compare = section === "compare";
  const runDetail = section === "runs" && id && id !== "new";
  const newRun = section === "runs" && id === "new";
  if (section === "datasets" && id === "new")
    return { ds: [], runs: [], more: false, changes: null };

  // Bound both history windows before joining cases or results. Only list
  // views fetch one extra ID to tell whether there is another page.
  const runLimit = runList ? pageSize : compare ? 30 : !section ? 5 : 0;
  const setLimit = datasetList ? pageSize : newRun ? 30 : !section ? 3 : 0;
  const recentRuns = conn
    .select({ id: runs.id, createdAt: runs.createdAt })
    .from(runs)
    .where(
      and(
        eq(runs.owner, owner),
        compare ? eq(runs.status, "completed") : undefined,
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(runLimit + Number(runList))
    .offset(runList ? offset : 0);
  const recentSets = conn
    .select({ id: datasets.id, createdAt: datasets.createdAt })
    .from(datasets)
    .where(eq(datasets.owner, owner))
    .orderBy(desc(datasets.createdAt), desc(datasets.id))
    .limit(setLimit + Number(datasetList))
    .offset(datasetList ? offset : 0);

  const ids = (compare ? [v.a, v.b] : runDetail ? [id] : []).filter(
    (x): x is string => typeof x === "string" && x.startsWith("r-"),
  );
  const pinned = conn
    .select({ id: runs.id, datasetId: runs.datasetId })
    .from(runs)
    .where(and(eq(runs.owner, owner), inArray(runs.id, ids)));
  const related = runDetail
    ? sql`
    union (select id from runs
      where owner_id = ${owner} and status = 'completed'
        and dataset_id = (select dataset_id from pinned)
      order by created_at desc, id desc limit 2)`
    : sql``;
  const setId = section === "datasets" ? id : newRun ? v.dataset : undefined;
  const selectedSet =
    typeof setId === "string" ? sql`union select ${setId}::text` : sql``;
  const detail = (choice: string | undefined, index: number) =>
    typeof choice === "string" && choice
      ? sql`${choice}::text`
      : sql`(select id from recent_runs order by created_at desc, id desc limit 1 offset ${index})`;
  const showOutput = compare
    ? sql`r.id in (${detail(v.a, 1)}, ${detail(v.b, 0)})`
    : runDetail
      ? sql`r.id = ${id}`
      : sql`false`;
  const showCases =
    section === "datasets" && id
      ? sql`d.id = ${id}`
      : compare || runDetail
        ? sql`d.id in (select dataset_id from selected_runs where detailed)`
        : sql`false`;

  // A single statement keeps the page consistent and pays network latency
  // once. Resolve all client-supplied IDs against the owner before reading
  // their child rows. The shared samples are appended separately below.
  const demoCountQuery =
    !section || datasetList
      ? sql`(select count(*)::int from runs where owner_id = ${owner} and dataset_id = ${demo.id})`
      : sql`0`;
  const hasMore = runList
    ? sql`(select count(*) from recent_runs) > ${pageSize}`
    : datasetList
      ? sql`(select count(*) from recent_sets) > ${pageSize}`
      : sql`false`;
  // The totals cover the entire comparison. Only page-sized answer text is
  // sent to the application, even when both runs contain 10,000 results.
  const diff = compare
    ? sql`(
    select json_build_object(
      'Fixed', count(*) filter (where change = 'Fixed'),
      'Broken', count(*) filter (where change = 'Broken'),
      'Unchanged', count(*) filter (where change = 'Unchanged'),
      'Error', count(*) filter (where change = 'Error')
    ) from (
      select case
        when y.id is null or x.error is not null or y.error is not null then 'Error'
        when x.passed = y.passed then 'Unchanged'
        when x.passed then 'Broken' else 'Fixed' end as change
      from selected_runs a join selected_runs b on a.dataset_id = b.dataset_id
      join results x on x.run_id = a.id
      left join results y on y.run_id = b.id and y.case_id = x.case_id
      where a.id = ${detail(v.a, 1)} and b.id = ${detail(v.b, 0)}
    ) pairs having count(*) > 0
  )`
    : sql`null`;
  const query = sql`
    with recent_runs as (${recentRuns}), recent_sets as (${recentSets}),
    pinned as (${pinned}),
    selected_runs as (
      select r.id, r.dataset_id, r.created_at, r.model, r.grader, r.status,
        r.prompt, ${showOutput} as detailed
      from runs r where r.owner_id = ${owner} and r.id in (
        (select id from recent_runs order by created_at desc, id desc limit ${runLimit})
        union select id from pinned
        ${related}
      )
    ),
    selected_sets as (
      select d.id, d.name, d.created_at from datasets d
      where d.owner_id = ${owner} and d.id in (
        (select id from recent_sets order by created_at desc, id desc limit ${setLimit})
        union select dataset_id from selected_runs
        ${selectedSet}
      )
    ),
    case_page as (
      select c.* from selected_sets d
      cross join lateral (
        select * from cases where dataset_id = d.id
        order by position limit ${BATCH_SIZE} offset ${caseOffset}
      ) c where ${showCases}
    )
    select
      array_to_json(array(
        select json_build_object(
          'id', r.id, 'datasetId', r.dataset_id, 'createdAt', r.created_at,
          'model', r.model, 'grader', r.grader, 'status', r.status, 'prompt', r.prompt,
          'totals', (
            select json_build_object(
              'completed', count(*),
              'answered', count(*) filter (where error is null),
              'passed', count(*) filter (where passed and error is null),
              'totalLatency', coalesce(sum(latency_ms) filter (where error is null),0),
              'tokens', coalesce(sum(tokens_in::bigint + tokens_out),0)
            ) from results where run_id = r.id
          ),
          'results', array(
            select json_build_object(
              'id', id, 'runId', run_id, 'caseId', case_id, 'passed', passed, 'error', error,
              'latency', latency_ms, 'tokensIn', tokens_in, 'tokensOut', tokens_out,
              'output', case when r.detailed then output else '' end
            ) from results where run_id = r.id and (
              not r.detailed or r.dataset_id = ${demo.id}
              or case_id in (select id from case_page)
            ) limit ${BATCH_SIZE}
          )
        ) from selected_runs r order by r.created_at desc, r.id desc
      )) as history,
      array_to_json(array(
        select json_build_object(
          'id', d.id, 'name', d.name, 'createdAt', d.created_at,
          'caseCount', (select count(*) from cases where dataset_id = d.id),
          'runCount', (select count(*) from runs where owner_id = ${owner} and dataset_id = d.id),
          'cases', array(
            select json_build_object(
              'id', id, 'datasetId', dataset_id, 'position', position, 'input', input, 'expected', expected
            ) from case_page where dataset_id = d.id order by position
          )
        ) from selected_sets d order by d.created_at desc, d.id desc
      )) as ds,
      ${demoCountQuery} as "demoCount", ${hasMore} as more, ${diff} as changes
  `;
  const { ds, history, demoCount, more, changes } = await readPage(conn, query);
  ds.push({ ...demo, runCount: samples.length + demoCount });
  return { ds, runs: [...history, ...samples], more, changes };
}

type ViewRow = {
  changes: ChangeCounts | null;
  history: Run[];
  ds: Dataset[];
  demoCount: number;
  more: boolean;
};

function firstRow(result: ViewRow[] | { rows: ViewRow[] }) {
  return Array.isArray(result) ? result[0] : result.rows[0];
}

async function readPage(conn: Database, query: SQL) {
  const statement = conn.execute<ViewRow>(query);
  const client = conn.$client;
  if (!client.typed) {
    // The embedded PGlite test driver wraps rows in a result object.
    return firstRow(await statement);
  }
  // Explicit PostgreSQL text (25) and int4 (23) types let postgres-js bind
  // and execute without a separate network trip for parameter discovery.
  // Keep Drizzle's generated placeholders and bound values separate.
  const { sql: text, params } = statement.getQuery();
  const bound = params.map((value) => {
    if (typeof value === "string") return client.typed(value, 25);
    if (Number.isSafeInteger(value)) return client.typed(value, 23);
    throw Error("Unexpected workspace parameter type");
  });
  const [page] = await client.unsafe<ViewRow[]>(text, bound);
  return page;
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
  if (!d.cases.length || d.cases.length > MAX_CASES) return false;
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
    // Coalesce ten batches per write. A failed chunk rolls back the dataset,
    // earlier chunks and the single upload reservation together.
    const chunkSize = BATCH_SIZE * 10;
    for (let i = 0; i < d.cases.length; i += chunkSize)
      await tx.insert(cases).values(d.cases.slice(i, i + chunkSize));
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
      if (!size.n || size.n > MAX_CASES) return false;
      if (
        !(await reserve(tx, "run:" + owner + ":" + day, 1, max)) ||
        !(await reserve(
          tx,
          "cases:" + day,
          size.n,
          limit("GLOBAL_DAILY_CASE_LIMIT", DEFAULT_DAILY_CASES),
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
