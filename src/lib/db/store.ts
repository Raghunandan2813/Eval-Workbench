import type { Access } from "../access";
import { balance, caseProblem, runProblem, type DailyQuota } from "../quota";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { type SQL, eq, sql, and, inArray, desc, count } from "drizzle-orm";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import {
  connections,
  datasets,
  providerKeys,
  usage,
  cases,
  runs,
  results,
  type CaseExtra,
  type Dataset,
  type Run,
  type TableColumns,
} from "./schema";
import type { TableRow } from "../table";
import { EXPORT_PAGE, type ExportInfo, type ExportRow } from "../export";
import { demo, samples } from "../demo";
import { importStatement } from "./imports";
import { decisionLabels, readDecision, type Decision } from "../decisions";
import { datasetPlaceholders, promptProblem } from "../prompt";
import {
  filterSql,
  runMatches,
  shownStatus,
  type RunFilter,
} from "../run-filter";
import {
  completedStatuses,
  displayStatus,
  runChannel,
  statusMode,
  queueStatus,
} from "./queue-status";
import {
  compare as compareRuns,
  decisionModel,
  connectionOf,
  countChanges,
  isChatbot,
  measuresFor,
  providerFor,
  totalsFor,
  ERROR_GROUPS,
  type ChangeCounts,
} from "../eval";
import {
  BATCH_SIZE,
  CASE_RANGE,
  DEFAULT_DAILY_CASES,
  DEFAULT_RPM,
  MAX_CASES,
} from "../limits";
// Supabase's transaction pooler (port 6543) gives the database connection
// to another client as soon as one query is answered. A second query sent
// on the same connection before that answer never gets its own, and the
// request hangs until the host stops it. Postgres.js sends one that way
// whenever more queries run at once than it has connections (New run reads
// four things at once), so max_pipeline: 1 makes an extra query wait for a
// free connection instead. query_timeout is the backstop if the database
// ever goes silent: the query fails and its connection is replaced. Two
// minutes is far above the slowest real statement (grading 10 columns of
// 10,000 rows takes seconds) and below the host's 5-minute limit.
export const poolOptions = {
  prepare: false,
  max: 3,
  idle_timeout: 60,
  connect_timeout: 10,
  max_pipeline: 1,
  query_timeout: 120,
} satisfies postgres.Options<Record<string, never>>;
const connection = process.env.DATABASE_URL;
export const db = connection
  ? drizzle(postgres(connection, poolOptions))
  : null;
// Local mode keeps each record in one JSON file. The browser tests point
// this at a throwaway folder, so they never touch a person's own files.
const localDir = process.env.WORKBENCH_LOCAL_DIR || ".local";
const localPath = (id: string) => join(localDir, id + ".json");
function localFiles() {
  if (process.env.VERCEL)
    throw Error("Configure DATABASE_URL before deploying.");
  mkdirSync(localDir, { recursive: true });
  return readdirSync(localDir).filter((f) => f.endsWith(".json"));
}
function save(record: Dataset | Run) {
  localFiles();
  const path = localPath(record.id);
  writeFileSync(path + ".tmp", JSON.stringify(record));
  renameSync(path + ".tmp", path);
}
function read<T>(prefix: string): T[] {
  return localFiles()
    .filter((f) => f.startsWith(prefix))
    .map((f) => JSON.parse(readFileSync(join(localDir, f), "utf8")));
}
export type Database = NonNullable<typeof db>;
export function limit(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1)
    throw Error("Invalid limit " + name);
  return value;
}
export const pageSize = 12;
export function providerRates() {
  const groq = limit("MODEL_CALLS_PER_MINUTE", DEFAULT_RPM);
  const gemini = limit("GEMINI_CALLS_PER_MINUTE", groq);
  return {
    groq,
    gemini,
    decision: limit("GEMINI_DECISION_CALLS_PER_MINUTE", gemini),
    // Per account, because these only use its own keys. Even a new paid
    // account may send far more.
    openai: limit("OPENAI_CALLS_PER_MINUTE", 60),
    anthropic: limit("ANTHROPIC_CALLS_PER_MINUTE", 60),
  };
}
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
  const { pending, columns, ...record } = d;
  return {
    ...record,
    ...(columns ? { columns } : {}),
    cases: pending
      ? pending.map(([input, expected], position) => ({
          id: d.id + ":" + position,
          datasetId: d.id,
          input,
          expected,
          position,
        }))
      : await conn
          .select()
          .from(cases)
          .where(eq(cases.datasetId, d.id))
          .orderBy(cases.position)
          .limit(MAX_CASES + 1),
  };
}
function summaryFields(labels?: string[]) {
  return {
    total: count(),
    missing: sql<boolean>`bool_or(coalesce(${cases.expected}, '') ~ '^[[:space:]]*$')`,
    incompatible: labels
      ? sql<boolean>`bool_or(lower(trim(coalesce(${cases.expected},''))) not in (${sql.join(
          labels.map((label) => sql`lower(${label}::text)`),
          sql`,`,
        )}))`
      : sql<boolean>`false`,
  };
}

export function inputProblem(
  summary: { total: number; missing: boolean; incompatible: boolean },
  decision: Decision | null,
  grader: string,
) {
  if (!summary.total || summary.total > MAX_CASES)
    return `Select a dataset with ${CASE_RANGE} cases.`;
  if (summary.incompatible)
    return decision?.type === "noul"
      ? "Every expected answer must be Yes or No. Use Flash-Lite for mixed or open-ended questions."
      : "Every expected answer must match one of the listed choices. Use Flash-Lite for open-ended answers.";
  if (!decision && grader !== "json_valid" && summary.missing)
    return "Missing expected answers. Choose Valid JSON or upload expected answers.";
  return null;
}

export async function runInputs(
  owner: string,
  id: string,
  conn = db,
  labels?: string[],
) {
  if (conn && id !== demo.id) {
    const [summary] = await conn
      .select(summaryFields(labels))
      .from(datasets)
      .innerJoin(cases, eq(cases.datasetId, datasets.id))
      .where(and(eq(datasets.owner, owner), eq(datasets.id, id)));
    if (summary.total) return { ...summary, items: [] };
  }
  // File-only data, samples and a just-accepted import.
  const dataset = await getDataset(owner, id, conn);
  const items = dataset?.cases ?? [];
  return {
    columns: dataset?.columns ?? null,
    total: items.length,
    missing: items.some((c) => !c.expected?.trim()),
    incompatible: labels
      ? items.some(
          (c) =>
            !labels.some(
              (l) => l.toLowerCase() === c.expected?.trim().toLowerCase(),
            ),
        )
      : false,
    items: conn && id !== demo.id ? [] : items,
  };
}
type View = {
  section: string;
  id?: string;
  page: number;
  dataset?: string;
  a?: string;
  b?: string;
  // Only the Runs list reads it.
  filter?: RunFilter;
};
// The overview's summary tiles, over every run and dataset of the account.
// The shared samples aren't counted.
export type Overview = {
  runs: number;
  completed: number;
  failed: number;
  datasets: number;
  // Null without a database, where there are no connections.
  connections: number | null;
  connection: string | null;
};
// The overview's pass rate chart shows this many finished runs.
export const CHART_RUNS = 8;
type WorkspaceView = {
  ds: Dataset[];
  runs: Run[];
  more: boolean;
  changes: ChangeCounts | null;
  overview: Overview | null;
};
export async function workspace(
  owner: string,
  v: View,
  conn = db,
): Promise<WorkspaceView> {
  // These pages load their own data.
  if (["keys", "connections", "ci", "ai-tests", "tasks"].includes(v.section))
    return { ds: [], runs: [], more: false, changes: null, overview: null };
  const caseOffset = (v.page - 1) * BATCH_SIZE;
  const filter =
    v.section === "runs" && !v.id && v.filter && Object.keys(v.filter).length
      ? v.filter
      : undefined;
  if (!conn) {
    localOnly(owner);
    const all = read<Run & { grouped?: boolean }>("r-").sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    // File-only runs predating the mode selector stored a boolean.
    for (const run of all) {
      if (!run.mode && run.grouped) run.mode = "grouped";
    }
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
      measures: measuresFor(r.results),
      results: r.results.filter((row) => visible.has(row.caseId)),
    }));
    const done = full.filter((r) => r.status === "completed");
    const a = done.find((r) => r.id === v.a) ?? done[1];
    const b = done.find((r) => r.id === v.b) ?? done[0];
    const changes =
      v.section === "compare" && a.datasetId === b.datasetId && a !== b
        ? countChanges(compareRuns(a, b))
        : null;
    const shown = all.map((r) => displayStatus(r.status));
    const overview = v.section
      ? null
      : {
          runs: all.length,
          completed: shown.filter((s) => s === "completed").length,
          failed: shown.filter((s) => s === "failed").length,
          datasets: sets.length,
          connections: null,
          connection: null,
        };
    const named = (r: Run) => ds.find((d) => d.id === r.datasetId)?.name ?? "";
    return {
      ds,
      runs: filter
        ? history.filter((r) => runMatches(r, named(r), filter))
        : history,
      more: false,
      changes,
      overview,
    };
  }

  const { section, id, page } = v;
  const offset = (page - 1) * pageSize;
  const home = !section;
  const runList = section === "runs" && !id;
  const datasetList = section === "datasets" && !id;
  const compare = section === "compare";
  const runDetail = section === "runs" && id && id !== "new";
  const newRun = section === "runs" && id === "new";
  // Opening a dataset after upload needs just one owner-checked page. Avoid
  // planning the run history, comparison and summary queries on this path.
  if (section === "datasets" && id) {
    const empty = { runs: [], more: false, changes: null, overview: null };
    if (id === "new") return { ...empty, ds: [] };
    if (id === demo.id) return { ...empty, ds: [demo] };
    // Only multi-column datasets look up extra cells. Their cases are
    // inserted directly, so they never have pending rows.
    const ds = await rows<Dataset>(
      conn,
      sql`
      select d.id, d.name, to_json(d.created_at) as "createdAt", d.columns,
        coalesce(jsonb_array_length(d.pending_cases),
          (select count(*)::int from cases where dataset_id = d.id)) as "caseCount",
        case when d.pending_cases is not null then array_to_json(array(
          select json_build_object(
            'id', d.id || ':' || (ord - 1), 'datasetId', d.id, 'position', ord - 1,
            'input', item->>0, 'expected', item->>1
          ) from jsonb_array_elements(d.pending_cases) with ordinality as pending(item, ord)
          order by ord limit ${BATCH_SIZE} offset ${caseOffset}
        )) else array_to_json(array(
          select json_build_object(
            'id', c.id, 'datasetId', c.dataset_id, 'position', c.position,
            'input', c.input, 'expected', c.expected,
            'extra', case when d.columns is not null then
              (select x.data from case_extras x where x.case_id = c.id) end
          ) from cases c where c.dataset_id = d.id
          order by c.position limit ${BATCH_SIZE} offset ${caseOffset}
        )) end as cases
      from datasets d where d.id = ${id} and d.owner_id = ${owner}`,
    );
    return { ...empty, ds: tidy(ds) };
  }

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
        compare ? inArray(runs.status, completedStatuses) : undefined,
        filter && filterSql(filter),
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
      where owner_id = ${owner} and status in ${completedStatuses}
        and dataset_id = (select dataset_id from pinned)
      order by created_at desc, id desc limit 2)`
    : sql``;
  // The overview's chart reads the latest finished runs, which may be
  // older than the five recent runs it lists.
  const chartRuns = home
    ? sql`
    union (select id from runs
      where owner_id = ${owner} and status in ${completedStatuses}
      order by created_at desc, id desc limit ${CHART_RUNS})`
    : sql``;
  const setId = newRun ? v.dataset : undefined;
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
    compare || runDetail
      ? sql`d.id in (select dataset_id from selected_runs where detailed)`
      : sql`false`;

  // A single statement keeps the page consistent and pays network latency
  // once. Resolve all client-supplied IDs against the owner before reading
  // their child rows. The shared samples are appended separately below.
  const demoCountQuery =
    !section || datasetList
      ? sql`(select count(*)::int from runs where owner_id = ${owner} and dataset_id = ${demo.id})`
      : sql`0`;
  // The tiles count every run, dataset and connection of the account. Run
  // counts read only an index range and each run's status.
  const overviewQuery = home
    ? sql`(
    select json_build_object(
      'runs', count(*)::int,
      'completed', (count(*) filter (where shown = 'completed'))::int,
      'failed', (count(*) filter (where shown = 'failed'))::int,
      'datasets', (select count(*)::int from datasets where owner_id = ${owner}),
      'connections', (select count(*)::int from connections where owner_id = ${owner}),
      'connection', (select name from connections where owner_id = ${owner}
        order by created_at desc, id desc limit 1)
    ) from (
      select ${shownStatus(sql`status`)} as shown from runs where owner_id = ${owner}
    ) counted
  )`
    : sql`null`;
  // The overview's latency chart uses each run's median. Its rows are
  // already read for the totals, so this adds only a sort of them.
  const median = home
    ? sql`, 'median', percentile_disc(0.5) within group (order by latency_ms)
                filter (where error is null)`
    : sql``;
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
  // History cards use totals. Only load answers for the current page of
  // the requested run(s), even when the comparison picker lists 30 runs.
  // Measures (response times and errors) read and sort every result of a
  // run, so only those detailed runs get them. Lists show the average.
  const pageResults =
    runDetail || compare
      ? sql`
    case when r.detailed then array(
      select json_build_object(
        'id', id, 'runId', run_id, 'caseId', case_id, 'passed', passed, 'error', error,
        'latency', latency_ms, 'tokensIn', tokens_in, 'tokensOut', tokens_out,
        'output', output
      ) from results where run_id = r.id and (
        r.dataset_id = ${demo.id} or case_id in (select id from case_page)
      ) limit ${BATCH_SIZE}
    ) else array[]::json[] end`
      : sql`array[]::json[]`;
  const query = sql`
    with recent_runs as (${recentRuns}), recent_sets as (${recentSets}),
    pinned as (${pinned}),
    selected_runs as (
      select r.id, r.dataset_id, r.created_at, r.model, r.grader, r.status, r.settings,
        ${runDetail ? sql`r.prompt, r.provider_key_id` : sql`''::text as prompt, null::text as provider_key_id`},
        ${showOutput} as detailed
      from runs r where r.owner_id = ${owner} and r.id in (
        (select id from recent_runs order by created_at desc, id desc limit ${runLimit})
        union select id from pinned
        ${related}
        ${chartRuns}
      )
    ),
    selected_sets as (
      select d.id, d.name, d.created_at, d.columns, jsonb_array_length(d.pending_cases) as pending_count from datasets d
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
          'model', r.model, 'grader', r.grader, 'status', r.status,
          'prompt', case when r.detailed then r.prompt else '' end,
          'providerKeyId', case when r.detailed then r.provider_key_id end,
          'settings', r.settings,
          'totals', (
            select json_build_object(
              'completed', count(*),
              'answered', count(*) filter (where error is null),
              'passed', count(*) filter (where passed and error is null),
              'totalLatency', coalesce(sum(latency_ms) filter (where error is null),0),
              'tokens', coalesce(sum(tokens_in::bigint + tokens_out),0)
              ${median}
            ) from results where run_id = r.id
          ),
          'measures', case when r.detailed then (
            select json_build_object(
              'median', percentile_disc(0.5) within group (order by latency_ms)
                filter (where error is null),
              'p95', percentile_disc(0.95) within group (order by latency_ms)
                filter (where error is null),
              'tokensIn', coalesce(sum(tokens_in),0),
              'tokensOut', coalesce(sum(tokens_out),0),
              'errors', array(
                select json_build_object('message', error, 'count', count(*))
                from results where run_id = r.id and error is not null
                group by error order by count(*) desc, error collate "C"
                limit ${ERROR_GROUPS}
              )
            ) from results where run_id = r.id
          ) end,
          'results', ${pageResults}
        ) from selected_runs r order by r.created_at desc, r.id desc
      )) as history,
      array_to_json(array(
        select json_build_object(
          'id', d.id, 'name', d.name, 'createdAt', d.created_at, 'columns', d.columns,
          'caseCount', coalesce(d.pending_count, (select count(*) from cases where dataset_id = d.id)),
          'runCount', (select count(*) from runs where owner_id = ${owner} and dataset_id = d.id),
          'cases', array(
            select json_build_object(
              'id', id, 'datasetId', dataset_id, 'position', position, 'input', input, 'expected', expected,
              'extra', case when d.columns is not null then
                (select x.data from case_extras x where x.case_id = case_page.id) end
            ) from case_page where dataset_id = d.id order by position
          )
        ) from selected_sets d order by d.created_at desc, d.id desc
      )) as ds,
      ${demoCountQuery} as "demoCount", ${hasMore} as more, ${diff} as changes,
      ${overviewQuery} as overview
  `;
  const [{ ds, history, demoCount, more, changes, overview }] =
    await rows<ViewRow>(conn, query);
  for (const run of history) {
    run.mode = statusMode(run.status);
    run.status = displayStatus(run.status);
    // Many runs have no settings, and only the runs a page is about have
    // measures. Other runs keep their shape.
    if (run.settings == null) delete run.settings;
    if (run.measures == null) delete run.measures;
  }
  tidy(ds).push({ ...demo, runCount: samples.length + demoCount });
  return {
    ds,
    runs: [
      ...history,
      ...(filter
        ? samples.filter((r) => runMatches(r, demo.name, filter))
        : samples),
    ],
    more,
    changes,
    overview,
  };
}

// Older datasets keep exactly the shape they had before V1.2.
function tidy(ds: Dataset[]) {
  for (const d of ds) {
    if (d.columns == null) delete d.columns;
    for (const c of d.cases) if (c.extra == null) delete c.extra;
  }
  return ds;
}

type ViewRow = {
  changes: ChangeCounts | null;
  history: Run[];
  ds: Dataset[];
  demoCount: number;
  more: boolean;
  overview: Overview | null;
};

// Run one statement and return its rows. In a transaction, pass the
// transaction, or the statement would run outside it.
export async function rows<T extends Record<string, unknown>>(
  conn: Pick<Database, "execute"> & { $client?: Database["$client"] },
  query: SQL,
): Promise<T[]> {
  const statement = conn.execute<T>(query);
  const client = conn.$client;
  if (!client?.typed) {
    // A transaction has no client of its own. The embedded PGlite test
    // driver wraps rows in a result object.
    const result = (await statement) as unknown as T[] | { rows: T[] };
    return Array.isArray(result) ? result : result.rows;
  }
  // Explicit PostgreSQL text (25) and int4 (23) types let postgres-js bind
  // and execute without a separate network trip for parameter discovery.
  // Keep Drizzle's generated placeholders and bound values separate.
  const { sql: text, params } = statement.getQuery();
  const bound = params.map((value) => {
    if (typeof value === "string") return client.typed(value, 25);
    if (Number.isSafeInteger(value)) return client.typed(value, 23);
    throw Error("Unexpected query parameter type");
  });
  return client.unsafe<T[]>(text, bound);
}
function allowances(access?: Access) {
  return {
    runs: Math.min(limit("DAILY_RUN_LIMIT", 10), access?.runs ?? Infinity),
    uploads: Math.min(
      limit("DAILY_UPLOAD_LIMIT", 20),
      access?.uploads ?? Infinity,
    ),
    cases: limit("GLOBAL_DAILY_CASE_LIMIT", DEFAULT_DAILY_CASES),
  };
}
function localRunCount(day: string) {
  return read<Run>("r-").filter((r) => r.createdAt.startsWith(day)).length;
}
export async function dailyQuota(
  owner: string,
  access: Access,
  conn = db,
  day = new Date().toISOString().slice(0, 10),
): Promise<DailyQuota> {
  const max = allowances(access);
  if (!conn) {
    localOnly(owner);
    return {
      day,
      runs: balance(max.runs, localRunCount(day)),
      cases: null,
      uploads: null,
    };
  }
  const keys = [
    "run:" + owner + ":" + day,
    "cases:" + day,
    "upload:" + owner + ":" + day,
  ];
  const counters = await conn
    .select()
    .from(usage)
    .where(inArray(usage.key, keys));
  const [runCount, caseCount, uploads] = keys.map(
    (key) => counters.find((row) => row.key === key)?.used ?? 0,
  );
  return {
    day,
    runs: balance(max.runs, runCount),
    cases: balance(max.cases, caseCount),
    uploads: balance(max.uploads, uploads),
  };
}
type UploadInfo = Pick<Dataset, "id" | "createdAt" | "name">;

export async function storeUpload(
  owner: string,
  d: UploadInfo,
  items: Pick<Dataset["cases"][number], "input" | "expected">[],
  conn = db,
  access?: Access,
) {
  if (
    !items.length ||
    items.length > MAX_CASES ||
    (access && (access.role !== "member" || access.uploads === 0))
  )
    return false;
  let saved: boolean;
  try {
    if (conn && items.length > 500) {
      const data = JSON.stringify(
        items.map(({ input, expected }) => [input, expected]),
      );
      saved = await persistDataset(owner, d, conn, access, data, true);
    } else {
      saved = await insertDataset(
        owner,
        {
          ...d,
          cases: items.map((item, position) => ({
            ...item,
            position,
            datasetId: d.id,
            id: d.id + ":" + position,
          })),
        },
        conn,
        access,
      );
    }
  } catch (error) {
    // The primary key protects simultaneous retries. A conflict rolls
    // back this whole statement, including any upload allowance.
    const e = error as { code?: string; cause?: { code?: string } };
    if ((e.code ?? e.cause?.code) !== "23505") throw error;
    saved = false;
  }
  if (saved || !conn) return saved;
  // Another request may have committed after our snapshot or used the
  // last daily slot. Only ever return an upload belonging to this owner.
  const [existing] = await conn
    .select({ id: datasets.id })
    .from(datasets)
    .where(and(eq(datasets.id, d.id), eq(datasets.owner, owner)));
  return !!existing;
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
    if (existsSync(localPath(d.id))) return true;
    save(d);
    return true;
  }
  const data = JSON.stringify(d.cases, ["id", "position", "input", "expected"]);
  return persistDataset(owner, d, conn, access, data, false);
}

async function persistDataset(
  owner: string,
  d: UploadInfo,
  conn: Database,
  access: Access | undefined,
  data: string,
  staged: boolean,
) {
  if (access && (access.role !== "member" || access.uploads === 0))
    return false;
  const max = allowances(access).uploads;
  if (max < 1) return false;
  const key = "upload:" + owner + ":" + d.createdAt.slice(0, 10);
  // One statement is atomic. If the daily allowance is exhausted, allowed
  // returns no row and neither insert runs. A bad case rolls everything back.
  // Bind one JSON value instead of building thousands of SQL parameters.
  const addCases = staged
    ? sql``
    : sql`, added as (
      insert into cases (id, dataset_id, position, input, expected)
      select c.id, saved.id, c.position, c.input, c.expected from saved
      cross join json_to_recordset(${data}::json)
        as c(id text, "position" integer, input text, expected text)
    )`;
  const saved = await rows<{ id: string }>(
    conn,
    sql`
    with existing as (
      select id from datasets where id = ${d.id} and owner_id = ${owner}
    ), allowed as (
      insert into usage_limits as u ("key", used)
      select ${key}, 1 where not exists (select 1 from existing)
      on conflict ("key") do update set used = u.used + 1
        where u.used < ${max}
      returning "key"
    ), saved as (
      insert into datasets (id, owner_id, name, created_at, pending_cases)
      select ${d.id}, ${owner}, ${d.name}, ${d.createdAt}::timestamptz,
        ${staged ? sql`${data}::jsonb` : sql`null`} from allowed
      returning id
    ) ${addCases}
    select id from saved`,
  );
  return saved.length === 1;
}

// A multi-column upload. Every case and its extra cells are inserted in
// the same statement, never through the background importer, so an older
// worker can't import the rows without their extra cells.
export async function storeTable(
  owner: string,
  d: UploadInfo,
  table: { columns: TableColumns; rows: TableRow[] },
  conn = db,
  access?: Access,
) {
  const { columns, rows: items } = table;
  if (
    !items.length ||
    items.length > MAX_CASES ||
    (access && (access.role !== "member" || access.uploads === 0))
  )
    return false;
  if (!conn) {
    localOnly(owner);
    if (existsSync(localPath(d.id))) return true;
    save({
      ...d,
      columns,
      cases: items.map(({ input, expected, extra }, position) => ({
        id: d.id + ":" + position,
        datasetId: d.id,
        position,
        input,
        expected,
        ...(extra ? { extra } : {}),
      })),
    });
    return true;
  }
  let saved: boolean;
  try {
    saved = await persistTable(owner, d, table, conn, access);
  } catch (error) {
    // As in storeUpload: a simultaneous retry rolls back the whole statement.
    const e = error as { code?: string; cause?: { code?: string } };
    if ((e.code ?? e.cause?.code) !== "23505") throw error;
    saved = false;
  }
  if (saved) return true;
  const [existing] = await conn
    .select({ id: datasets.id })
    .from(datasets)
    .where(and(eq(datasets.id, d.id), eq(datasets.owner, owner)));
  return !!existing;
}

async function persistTable(
  owner: string,
  d: UploadInfo,
  { columns, rows: items }: { columns: TableColumns; rows: TableRow[] },
  conn: Database,
  access: Access | undefined,
) {
  const max = allowances(access).uploads;
  if (max < 1) return false;
  const key = "upload:" + owner + ":" + d.createdAt.slice(0, 10);
  // One JSON value instead of thousands of SQL parameters, as for uploads.
  const data = JSON.stringify(
    items.map(({ input, expected, extra }) => [input, expected, extra ?? null]),
  );
  const saved = await rows<{ id: string }>(
    conn,
    sql`
    with existing as (
      select id from datasets where id = ${d.id} and owner_id = ${owner}
    ), allowed as (
      insert into usage_limits as u ("key", used)
      select ${key}, 1 where not exists (select 1 from existing)
      on conflict ("key") do update set used = u.used + 1
        where u.used < ${max}
      returning "key"
    ), saved as (
      insert into datasets (id, owner_id, name, created_at, columns)
      select ${d.id}, ${owner}, ${d.name}, ${d.createdAt}::timestamptz,
        ${JSON.stringify(columns)}::jsonb from allowed
      returning id
    ), parsed as (
      select saved.id || ':' || (r.ord - 1) as id, saved.id as dataset_id,
        r.ord - 1 as position, r.item->>0 as input, r.item->>1 as expected,
        r.item->2 as extra
      from saved cross join json_array_elements(${data}::json) with ordinality as r(item, ord)
    ), added as (
      insert into cases (id, dataset_id, position, input, expected)
      select id, dataset_id, position, input, expected from parsed
    ), extras as (
      insert into case_extras (case_id, data)
      select id, extra::jsonb from parsed where json_typeof(extra) = 'object'
    )
    select id from saved`,
  );
  return saved.length === 1;
}

export type GradingRow = {
  position: number;
  input: string;
  expected: string | null;
  extra: CaseExtra | null;
};
// Every row of an owner's multi-column dataset, in order. One query.
export async function tableRows(
  owner: string,
  id: string,
  conn = db,
): Promise<{ columns: TableColumns; rows: GradingRow[] } | null> {
  if (!conn) {
    localOnly(owner);
    const d = read<Dataset>("d-").find((x) => x.id === id);
    if (!d?.columns) return null;
    return {
      columns: d.columns,
      rows: d.cases.map((c) => ({
        position: c.position,
        input: c.input,
        expected: c.expected,
        extra: c.extra ?? null,
      })),
    };
  }
  // The column names come back once, on the first row.
  const items = await rows<GradingRow & { columns: TableColumns | null }>(
    conn,
    sql`
    select case when c.position = 0 then d.columns end as columns,
      c.position, c.input, c.expected, x.data as extra
    from datasets d join cases c on c.dataset_id = d.id
    left join case_extras x on x.case_id = c.id
    where d.id = ${id} and d.owner_id = ${owner} and d.columns is not null
    order by c.position`,
  );
  const columns = items[0]?.columns;
  if (!columns) return null;
  // Grades are stored by position, so positions must be 0, 1, 2…
  if (items.some((row, i) => row.position !== i))
    throw Error("Dataset rows are out of order");
  return { columns, rows: items };
}

export type InstantRun = Pick<Run, "id" | "model" | "grader" | "prompt"> & {
  // Index into the dataset's output columns, and "1"/"0" per row.
  column: number;
  passes: string;
};
// Graded uploads become completed runs with their results, in one
// statement. A run counts toward the daily run allowance but uses no
// model calls, so it doesn't use the shared case allowance.
export async function saveInstantRuns(
  owner: string,
  plan: {
    datasetId: string;
    createdAt: string;
    total: number;
    runs: InstantRun[];
  },
  conn = db,
  access?: Access,
): Promise<string | null | typeof replayed> {
  if (access && (access.role !== "member" || access.runs === 0))
    return "This account cannot start runs.";
  const n = plan.runs.length,
    max = allowances(access).runs,
    day = plan.createdAt.slice(0, 10);
  if (!n || plan.runs.some((r) => r.passes.length !== plan.total))
    throw Error("Invalid grading plan");
  const shortfall = (left: number) =>
    left === 0
      ? runProblem(0)
      : `Grading ${n} output columns needs ${n} runs. You have ${left} left today.`;
  if (!conn) {
    localOnly(owner);
    const d = read<Dataset>("d-").find((x) => x.id === plan.datasetId);
    if (!d?.columns || d.cases.length !== plan.total)
      return "This dataset is unavailable.";
    if (plan.runs.every((r) => existsSync(localPath(r.id)))) return replayed;
    const used = localRunCount(day);
    if (used + n > max) return shortfall(Math.max(0, max - used));
    for (const r of plan.runs)
      save({
        id: r.id,
        datasetId: plan.datasetId,
        model: r.model,
        grader: r.grader,
        prompt: r.prompt,
        status: "completed",
        createdAt: plan.createdAt,
        results: d.cases.map((c) => ({
          id: r.id + ":" + c.position,
          runId: r.id,
          caseId: c.id,
          output: c.extra?.outputs?.[r.column] ?? "",
          passed: r.passes[c.position] === "1",
          error: null,
          latency: 0,
          tokensIn: 0,
          tokensOut: 0,
        })),
      });
    return null;
  }
  const runKey = "run:" + owner + ":" + day;
  const planned = JSON.stringify(
    plan.runs.map(({ id, column, passes, model, grader, prompt }) => ({
      id,
      col: column,
      passes,
      model,
      grader,
      prompt,
    })),
  );
  let saved: { existing: number; ready: number; added: number } | undefined;
  try {
    // Nothing is written unless the dataset still belongs to this owner
    // and has exactly the graded rows, none of these runs exist yet, and
    // the allowance has room, including on the day's first reservation.
    // Result IDs are derived from the run ID. Each grade string becomes a
    // boolean array once, so reading a row's grade doesn't rescan the text.
    [saved] = await rows<{ existing: number; ready: number; added: number }>(
      conn,
      sql`
      with planned as (
        select p.*, string_to_array(p.passes, null)::boolean[] as bits
        from json_to_recordset(${planned}::json)
          as p(id text, col integer, passes text, model text, grader text, prompt text)
      ), existing as (
        select r.id from runs r join planned p on p.id = r.id
      ), ready as (
        select 1 from datasets d
        where d.id = ${plan.datasetId} and d.owner_id = ${owner}
          and (select count(*) from cases where dataset_id = d.id) = ${plan.total}
          and not exists (select 1 from existing)
      ), allowed as (
        insert into usage_limits as u ("key", used)
        select ${runKey}, ${n} from ready where ${n}::int <= ${max}::int
        on conflict ("key") do update set used = u.used + excluded.used
          where u.used + excluded.used <= ${max}
        returning "key"
      ), added as (
        insert into runs (id, dataset_id, owner_id, model, grader, prompt, status, created_at)
        select p.id, ${plan.datasetId}, ${owner}, p.model, p.grader, p.prompt,
          'completed', ${plan.createdAt}::timestamptz
        from planned p cross join allowed
        returning id
      ), graded as (
        insert into results (id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
        select p.id || ':' || c.position, p.id, c.id,
          coalesce(x.data->'outputs'->>p.col, ''),
          coalesce(p.bits[c.position + 1], false), null, 0, 0, 0
        from planned p cross join allowed
        join cases c on c.dataset_id = ${plan.datasetId}
        left join case_extras x on x.case_id = c.id
      )
      select (select count(*)::int from existing) as existing,
        (select count(*)::int from ready) as ready,
        (select count(*)::int from added) as added`,
    );
  } catch (error) {
    // An identical submission committed first. Check it below.
    const e = error as { code?: string; cause?: { code?: string } };
    if ((e.code ?? e.cause?.code) !== "23505") throw error;
  }
  if (saved?.added === n) return null;
  if (!saved || saved.existing) {
    const ids = plan.runs.map((r) => r.id);
    const found = await conn
      .select()
      .from(runs)
      .where(and(inArray(runs.id, ids), eq(runs.owner, owner)));
    const same = plan.runs.every((r) =>
      found.some(
        (x) =>
          x.id === r.id &&
          x.datasetId === plan.datasetId &&
          x.model === r.model &&
          x.grader === r.grader &&
          x.prompt === r.prompt,
      ),
    );
    return same
      ? replayed
      : "This submission is unavailable. Open the dataset again.";
  }
  if (!saved.ready) return "This dataset is unavailable.";
  const [row] = await conn.select().from(usage).where(eq(usage.key, runKey));
  return shortfall(balance(max, row?.used ?? 0).remaining);
}
class Capacity extends Error {}
export const replayed = Symbol("replayed");
// A quota denial throws inside the transaction so previous reservations
// roll back. Only the safe, actionable explanation leaves this function.
export async function submitRun(
  owner: string,
  r: Run,
  conn = db,
  access?: Access,
): Promise<string | null | typeof replayed> {
  if (access && (access.role !== "member" || access.runs === 0))
    return "This account cannot start runs.";
  const max = allowances(access),
    day = r.createdAt.slice(0, 10);
  if (!conn) {
    localOnly(owner);
    if (r.providerKeyId != null)
      return "Personal keys require a private account.";
    if (isChatbot(r.model))
      return "Chatbot connections require a private account.";
    if (existsSync(localPath(r.id))) return replayed;
    if (localRunCount(day) >= max.runs) return runProblem(0);
    save(r);
    return null;
  }
  const decision = r.model === decisionModel ? readDecision(r.prompt) : null;
  if (r.model === decisionModel && !decision)
    return "Check your decision type and criteria.";
  const datasetOwner = r.datasetId === demo.id ? "demo" : owner;
  try {
    return await conn.transaction<string | null | typeof replayed>(
      async (tx) => {
        if (r.datasetId === demo.id) {
          await tx
            .insert(datasets)
            .values({ ...demo, owner: "demo" })
            .onConflictDoNothing();
          await tx.insert(cases).values(demo.cases).onConflictDoNothing();
        }
        // One owner-scoped scan validates all labels and gives the exact
        // reservation size. Lock the chosen key version through commit.
        const inspect = () =>
          tx
            .select({
              ...summaryFields(decision ? decisionLabels(decision) : undefined),
              keyAvailable:
                r.providerKeyId == null
                  ? sql<boolean>`true`
                  : sql<boolean>`exists (select 1 from ${providerKeys}
              where ${providerKeys.id} = ${r.providerKeyId}
              and ${providerKeys.owner} = ${owner}
              and ${providerKeys.provider} = ${providerFor(r.model)}
              for share)`,
              // The column names decide which placeholders the prompt can use.
              columns: sql<TableColumns | null>`(select d.columns from datasets d
                where d.id = ${r.datasetId} and d.owner_id = ${datasetOwner})`,
              // The run uses exactly the connection version the form saw.
              // Lock it so it can't change or go away during admission.
              connectionAvailable: isChatbot(r.model)
                ? sql<boolean>`exists (select 1 from ${connections}
              where ${connections.id} = ${connectionOf(r.model)}
              and ${connections.owner} = ${owner}
              and ${connections.version} = ${r.settings?.connection?.version ?? -1}
              for share)`
                : sql<boolean>`true`,
            })
            .from(datasets)
            .innerJoin(cases, eq(cases.datasetId, datasets.id))
            .where(
              and(
                eq(datasets.id, r.datasetId),
                eq(datasets.owner, datasetOwner),
              ),
            );
        let [dataset] = await inspect();
        if (!dataset?.total) {
          // A recent upload is immediately runnable even if the background
          // worker has not reached it yet. Re-read after any competing import.
          await tx.execute(importStatement({ owner, id: r.datasetId }));
          [dataset] = await inspect();
        }
        if (!dataset?.total) return "This dataset is unavailable.";
        if (!dataset.keyAvailable)
          return "That personal key is unavailable. Refresh and choose a key again.";
        if (!dataset.connectionAvailable)
          return "That chatbot connection changed or was deleted. Refresh and choose it again.";
        const problem =
          promptProblem(
            decision ? decision.prompt : r.prompt,
            datasetPlaceholders(dataset.columns),
          ) ?? inputProblem(dataset, decision, r.grader);
        if (problem) return problem;
        // The primary key serializes identical requests before either
        // allowance is touched. Quota denial rolls back the job and NOTIFY.
        const [added] = await tx
          .insert(runs)
          .values({ ...r, owner, status: queueStatus(r, "queued") })
          .onConflictDoNothing({ target: runs.id })
          .returning({ wake: sql`pg_notify(${runChannel}, '')` });
        if (!added) {
          const [existing] = await tx
            .select()
            .from(runs)
            .where(and(eq(runs.id, r.id), eq(runs.owner, owner)));
          if (
            existing &&
            existing.datasetId === r.datasetId &&
            existing.prompt === r.prompt &&
            existing.model === r.model &&
            existing.grader === r.grader &&
            existing.providerKeyId === (r.providerKeyId ?? null) &&
            existing.settings?.connection?.version ===
              r.settings?.connection?.version &&
            existing.settings?.label === r.settings?.label &&
            statusMode(existing.status) === (r.mode ?? statusMode(r.status))
          )
            return replayed;
          return "This submission is unavailable. Open a new run form.";
        }
        const runKey = "run:" + owner + ":" + day;
        const key = "cases:" + day;
        // One round trip for both counters, always in member/workspace order.
        // Don't insert a first reservation larger than the workspace limit.
        const reservations = [{ key: runKey, used: 1 }];
        if (dataset.total <= max.cases)
          reservations.push({ key, used: dataset.total });
        const reserved = await tx
          .insert(usage)
          .values(reservations)
          .onConflictDoUpdate({
            target: usage.key,
            set: { used: sql`${usage.used} + excluded.used` },
            setWhere: sql`${usage.used} + excluded.used <=
          case when ${usage.key} = ${runKey} then ${max.runs}::int else ${max.cases}::int end`,
          })
          .returning({ key: usage.key });
        if (!reserved.some((row) => row.key === runKey))
          throw new Capacity(runProblem(0));
        if (!reserved.some((row) => row.key === key)) {
          const [row] = await tx.select().from(usage).where(eq(usage.key, key));
          throw new Capacity(
            caseProblem(balance(max.cases, row?.used ?? 0), dataset.total),
          );
        }
        return null;
      },
    );
  } catch (e) {
    if (e instanceof Capacity) return e.message;
    throw e;
  }
}
export async function admitRun(...args: Parameters<typeof submitRun>) {
  const result = await submitRun(...args);
  return result === replayed ? null : result;
}
export async function startRun(...args: Parameters<typeof admitRun>) {
  return (await admitRun(...args)) === null;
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
  return row ? { ...row, status: displayStatus(row.status) } : null;
}

// The run an owner wants to export, with its dataset's column names.
export async function exportRun(
  owner: string,
  id: string,
  conn = db,
): Promise<ExportInfo | null> {
  if (!conn) {
    localOnly(owner);
    const r = read<Run>("r-").find((x) => x.id === id);
    if (!r) return null;
    const d =
      r.datasetId === demo.id
        ? demo
        : read<Dataset>("d-").find((x) => x.id === r.datasetId);
    if (!d) return null;
    return {
      id: r.id,
      model: r.model,
      status: displayStatus(r.status),
      datasetId: d.id,
      columns: d.columns ?? null,
    };
  }
  const [row] = await rows<ExportInfo>(
    conn,
    sql`
    select u.id, u.model, u.status, u.dataset_id as "datasetId", d.columns
    from runs u join datasets d on d.id = u.dataset_id
    where u.id = ${id} and u.owner_id = ${owner}`,
  );
  return row ? { ...row, status: displayStatus(row.status) } : null;
}

// One page of an export, from a position onwards. Indexed by dataset
// position and by (run, case), so each page is one short query.
export async function exportPage(
  owner: string,
  run: ExportInfo,
  from: number,
  conn = db,
): Promise<ExportRow[]> {
  if (!conn) {
    localOnly(owner);
    const r = read<Run>("r-").find((x) => x.id === run.id);
    const d =
      run.datasetId === demo.id
        ? demo
        : read<Dataset>("d-").find((x) => x.id === run.datasetId);
    if (!r || !d) return [];
    const answers = new Map(r.results.map((x) => [x.caseId, x]));
    return d.cases
      .filter((c) => c.position >= from)
      .slice(0, EXPORT_PAGE)
      .map((c) => {
        const x = answers.get(c.id);
        return {
          position: c.position,
          input: c.input,
          expected: c.expected,
          extra: c.extra ?? null,
          output: x?.output ?? null,
          passed: x ? x.passed : null,
          error: x?.error ?? null,
          latency: x?.latency ?? null,
          tokensIn: x?.tokensIn ?? null,
          tokensOut: x?.tokensOut ?? null,
        };
      });
  }
  return rows<ExportRow>(
    conn,
    sql`
    select c.position, c.input, c.expected, x.data as extra,
      r.output, r.passed, r.error, r.latency_ms as latency,
      r.tokens_in as "tokensIn", r.tokens_out as "tokensOut"
    from cases c
    left join case_extras x on x.case_id = c.id
    left join results r on r.run_id = ${run.id} and r.case_id = c.id
    where c.dataset_id = ${run.datasetId} and c.position >= ${from}
      and exists (select 1 from runs where id = ${run.id} and owner_id = ${owner})
    order by c.position limit ${EXPORT_PAGE}`,
  );
}

// At most 10 exports per account per minute. One small write.
export async function exportAllowed(owner: string, conn = db) {
  if (!conn) return true;
  const minute = Math.floor(Date.now() / 60000);
  const allowed = await rows<{ key: string }>(
    conn,
    sql`
    insert into usage_limits as u ("key", used)
    values (${"export:" + owner + ":" + minute}, 1)
    on conflict ("key") do update set used = u.used + 1 where u.used < 10
    returning "key"`,
  );
  return allowed.length === 1;
}
