// Server only. The data the CI/CD page and API read.
import { sql } from "drizzle-orm";
import { rows, type Database } from "./store";
import { completedStatuses, displayStatus } from "./queue-status";
import type { RunReport } from "../ci";
import type { TableColumns } from "./schema";
import { demo } from "../demo";

// One of the owner's runs with its counts, in one statement. With a
// baseline, also that run and, once both are complete, how each answer
// changed: the same rules as Compare (eval.ts compare), plus the answers
// that passed in the baseline and got a request error in this run.
export async function runReport(
  conn: Database,
  owner: string,
  id: string,
  baseline?: string,
): Promise<RunReport | null> {
  const done = completedStatuses;
  const before = baseline
    ? sql`(select json_build_object(
        'id', b.id, 'label', b.settings->>'label', 'datasetId', b.dataset_id,
        'completed', b.status in ${done},
        'changes', case when b.dataset_id = r.dataset_id and b.id <> r.id
          and b.status in ${done} and r.status in ${done} then (
          select json_build_object(
            'Fixed', count(*) filter (where change = 'Fixed'),
            'Broken', count(*) filter (where change = 'Broken'),
            'Unchanged', count(*) filter (where change = 'Unchanged'),
            'Error', count(*) filter (where change = 'Error'),
            'lost', count(*) filter (where change = 'Error' and kept)
          ) from (
            select case
              when y.id is null or x.error is not null or y.error is not null then 'Error'
              when x.passed = y.passed then 'Unchanged'
              when x.passed then 'Broken' else 'Fixed' end as change,
              x.passed and x.error is null as kept
            from results x
            left join results y on y.run_id = r.id and y.case_id = x.case_id
            where x.run_id = b.id
          ) pairs
        ) end
      ) from runs b where b.id = ${baseline} and b.owner_id = ${owner})`
    : sql`null`;
  const [row] = await rows<RunReport>(
    conn,
    sql`select r.id, r.status, r.dataset_id as "datasetId",
      r.settings->>'label' as label, d.name as "datasetName",
      coalesce(jsonb_array_length(d.pending_cases),
        (select count(*)::int from cases c where c.dataset_id = r.dataset_id)) as total,
      t.completed, t.answered, t.passed,
      case when r.status like '%failed' then (
        select error from results where run_id = r.id and error is not null
        group by error order by count(*) desc, error collate "C" limit 1
      ) end as "topError",
      ${before} as baseline
    from runs r
    join datasets d on d.id = r.dataset_id
    cross join lateral (
      select count(*)::int as completed,
        count(*) filter (where error is null)::int as answered,
        count(*) filter (where passed and error is null)::int as passed
      from results where run_id = r.id
    ) t
    where r.id = ${id} and r.owner_id = ${owner}`,
  );
  if (!row) return null;
  row.status = displayStatus(row.status);
  if (!baseline) delete row.baseline;
  return row;
}

// The column names of one of the owner's datasets, null for a dataset
// without them, or undefined when there's no such dataset.
export async function datasetColumns(
  conn: Database,
  owner: string,
  id: string,
): Promise<TableColumns | null | undefined> {
  if (id === demo.id) return null;
  const [row] = await rows<{ columns: TableColumns | null }>(
    conn,
    sql`select columns from datasets where id = ${id} and owner_id = ${owner}`,
  );
  return row ? row.columns : undefined;
}

export type CiChoices = {
  datasets: { id: string; name: string; count: number }[];
  runs: {
    id: string;
    datasetId: string;
    label: string | null;
    model: string;
    connection: string | null;
    createdAt: string;
  }[];
};

// What the workflow builder offers: recent datasets, and recent completed
// runs to compare with. One statement.
export async function ciChoices(
  conn: Database,
  owner: string,
): Promise<CiChoices> {
  const [row] = await rows<CiChoices>(
    conn,
    sql`select
      array_to_json(array(
        select json_build_object('id', d.id, 'name', d.name,
          'count', coalesce(jsonb_array_length(d.pending_cases),
            (select count(*) from cases c where c.dataset_id = d.id)))
        from datasets d where d.owner_id = ${owner}
        order by d.created_at desc, d.id desc limit 50
      )) as datasets,
      array_to_json(array(
        select json_build_object('id', r.id, 'datasetId', r.dataset_id,
          'label', r.settings->>'label', 'model', r.model,
          'connection', r.settings->'connection'->>'name',
          'createdAt', r.created_at)
        from runs r where r.owner_id = ${owner} and r.status in ${completedStatuses}
        order by r.created_at desc, r.id desc limit 100
      )) as runs`,
  );
  return row;
}
