// The Runs page filter: a status, one model and some text. Stored runs are
// filtered in SQL, the samples and file-only runs here. Both follow the
// same rules, and tests/dashboard.test.ts checks that they agree.
import { type SQL, type SQLWrapper, and, sql } from "drizzle-orm";
import { runs, type Run } from "./db/schema";
import { displayStatus } from "./db/queue-status";
import { aiRunModels } from "./ai-models";
import { demo } from "./demo";
import {
  chatbotPrefix,
  decisionModel,
  geminiModel,
  modelLabel,
  runModelName,
  uploadedPrefix,
} from "./eval";

export const statusChoices = [
  ["", "All"],
  ["completed", "Completed"],
  ["active", "In progress"],
  ["failed", "Failed"],
] as const;
type StatusChoice = Exclude<(typeof statusChoices)[number][0], "">;
// The statuses a page shows for each choice, as displayStatus() gives them.
const statusGroups: Record<StatusChoice, string[]> = {
  completed: ["completed"],
  active: ["queued", "running", "retrying"],
  failed: ["failed"],
};
export type RunFilter = {
  status?: StatusChoice;
  model?: string;
  text?: string;
};
// Enough for any label, run ID, model or dataset name a person would type.
// Cutting longer text keeps it a part of what it was meant to find.
export const MAX_FILTER_TEXT = 100;
const MAX_MODEL = 300;
// PostgreSQL text can't hold a NUL character, and no run name has control
// characters, so text loses them and a model with them is ignored.
const control = /[\0-\x1f\x7f]/;
const one = (value: unknown) => (typeof value === "string" ? value : undefined);

// Reads the page's URL parameters. A repeated parameter arrives as a list
// and is ignored, like any value that isn't one of the choices.
export function readFilter(params: Record<string, unknown>): RunFilter {
  const status = one(params.status);
  const model = one(params.model);
  const text = Array.from(
    (one(params.q) ?? "").replace(/[\0-\x1f\x7f\s]+/g, " ").trim(),
  )
    .slice(0, MAX_FILTER_TEXT)
    .join("")
    .trimEnd();
  return {
    ...(statusChoices.some(([key]) => key && key === status)
      ? { status: status as StatusChoice }
      : {}),
    ...(model && model.length <= MAX_MODEL && !control.test(model)
      ? { model }
      : {}),
    ...(text ? { text } : {}),
  };
}
// The filter as URL parameters, for links that keep it.
export function filterParams(f: RunFilter): Record<string, string> {
  return {
    ...(f.text ? { q: f.text } : {}),
    ...(f.status ? { status: f.status } : {}),
    ...(f.model ? { model: f.model } : {}),
  };
}
export const isFiltered = (f: RunFilter) => !!(f.text || f.status || f.model);

// What the text is matched against: the names a page shows for the run,
// its dataset and its model, and the IDs behind them. Joined by line
// breaks, which the text can't contain, so a match never spans two names.
function searchText(r: Run, dataset: string) {
  return [
    r.settings?.label,
    r.id,
    r.id.startsWith("sample-")
      ? "Sample " + r.id.slice("sample-".length)
      : "Run " + r.id.slice(2),
    dataset,
    r.model,
    runModelName(r),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}
export function runMatches(r: Run, dataset: string, f: RunFilter) {
  if (f.status && !statusGroups[f.status].includes(displayStatus(r.status)))
    return false;
  if (f.model && r.model !== f.model) return false;
  return !f.text || searchText(r, dataset).includes(f.text.toLowerCase());
}

// displayStatus() in SQL: without the worker prefix, then without the
// mode or v2 prefix.
export const shownStatus = (status: SQLWrapper) =>
  sql`regexp_replace(${status}, '^(decision:|chatbot:|ai:)?(large:|grouped:|v2:)?', '')`;

// The same rules as runMatches, for a query on the runs table.
export function filterSql(f: RunFilter): SQL | undefined {
  const text =
    f.text &&
    sql`strpos(lower(concat_ws(chr(10),
      ${runs.settings}->>'label',
      ${runs.id},
      'Run ' || substr(${runs.id}, 3),
      coalesce(
        (select d.name from datasets d
          where d.id = ${runs.datasetId} and d.owner_id = ${runs.owner}),
        case when ${runs.datasetId} = ${demo.id} then ${demo.name}::text end
      ),
      ${runs.model},
      case
        when starts_with(${runs.model}, ${chatbotPrefix}::text)
          then 'Chatbot · ' || coalesce(${runs.settings}->'connection'->>'name', 'Deleted connection')
        when starts_with(${runs.model}, ${uploadedPrefix}::text)
          then 'Uploaded · ' || substr(${runs.model}, ${sql.raw(String(uploadedPrefix.length + 1))})
        when ${runs.model} = ${decisionModel}::text then ${modelLabel(decisionModel)}::text
        when ${runs.model} = ${geminiModel}::text then ${modelLabel(geminiModel)}::text
        ${sql.join(
          aiRunModels.map(
            (m) => sql`when ${runs.model} = ${m.id}::text then ${m.name}::text`,
          ),
          sql` `,
        )}
        else upper(replace(${runs.model}, 'openai/gpt-oss-', 'GPT-OSS '))
      end
    )), lower(${f.text}::text)) > 0`;
  return and(
    f.status
      ? sql`${shownStatus(runs.status)} in ${statusGroups[f.status]}`
      : undefined,
    f.model ? sql`${runs.model} = ${f.model}::text` : undefined,
    text || undefined,
  );
}
