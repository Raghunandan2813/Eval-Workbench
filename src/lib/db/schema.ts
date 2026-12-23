import { sql } from "drizzle-orm";
import type { EvaluationMode } from "../limits";
import type { TaskContent } from "../task";
import {
  pgTable,
  text,
  integer,
  jsonb,
  boolean,
  timestamp,
  unique,
  index,
} from "drizzle-orm/pg-core";
const id = () => text().primaryKey();
const createdAt = () =>
  timestamp("created_at", { withTimezone: true, mode: "string" })
    .defaultNow()
    .notNull();
// Column names of a multi-column upload, in file order within each role.
// inputs[0] is stored in cases.input, the text a model run receives.
export type TableColumns = {
  inputs: string[];
  answers: string[];
  outputs: string[];
};
// The other cells of one row. `answers` is aligned with every answer
// column and is only stored when there are two or more of them.
export type CaseExtra = {
  inputs?: string[];
  answers?: (string | null)[];
  outputs?: string[];
};
export const datasets = pgTable(
  "datasets",
  {
    id: id(),
    owner: text("owner_id").notNull().default("unassigned"),
    name: text().notNull(),
    // Only the validated input and expected values. Cleared atomically
    // when the importer publishes the indexed case rows.
    pending: jsonb("pending_cases").$type<[string, string | null][]>(),
    // Null for input/expected datasets, including every upload before V1.2.
    columns: jsonb().$type<TableColumns>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("dataset_history").on(t.owner, t.createdAt, t.id),
    index("dataset_import_queue")
      .on(t.createdAt, t.id)
      .where(sql`${t.pending} is not null`),
  ],
).enableRLS();
export const cases = pgTable(
  "cases",
  {
    id: id(),
    datasetId: text("dataset_id")
      .notNull()
      .references(() => datasets.id),
    input: text().notNull(),
    expected: text(),
    position: integer().notNull(),
  },
  (t) => [index("dataset_cases").on(t.datasetId, t.position)],
).enableRLS();
// Extra cells of multi-column uploads, kept out of `cases` so the
// evaluation worker never loads uploaded outputs or unused columns.
export const caseExtras = pgTable("case_extras", {
  caseId: text("case_id")
    .primaryKey()
    .references(() => cases.id),
  data: jsonb().$type<CaseExtra>().notNull(),
}).enableRLS();
export const providerKeys = pgTable(
  "provider_keys",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    provider: text().notNull(),
    sealed: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.owner, t.provider)],
).enableRLS();
// How the worker reaches a chatbot. The key is never stored here.
export type ConnectionSettings = {
  // OpenAI-compatible chat completions.
  model?: string;
  system?: string;
  // Custom JSON: the request body template, the answer field and the
  // header that carries the key.
  body?: string;
  answer?: string;
  header?: string;
  // OpenAI-compatible only: US dollars per million input and output
  // tokens, for cost estimates. Never sent to the chatbot, so changing
  // them doesn't change requests or stop runs.
  priceIn?: number;
  priceOut?: number;
};
export const connections = pgTable(
  "connections",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    name: text().notNull(),
    format: text().notNull(),
    url: text().notNull(),
    settings: jsonb().$type<ConnectionSettings>().notNull(),
    // The encrypted key, bound to the owner, connection and address.
    // Null when the chatbot needs no key.
    sealed: text(),
    // The last characters of the key, so people can tell keys apart.
    hint: text(),
    rpm: integer().notNull().default(30),
    timeoutMs: integer("timeout_ms").notNull().default(30000),
    // Changes whenever requests would change. A run uses one version.
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (t) => [unique().on(t.owner, t.name)],
).enableRLS();
// Fixed when a run starts. Null for a model run without a version label.
export type RunSettings = {
  // Chatbot runs: the connection version the run uses, the name its pages
  // show, and the prices for its cost estimate, if any were entered.
  connection?: {
    id: string;
    version: number;
    name: string;
    rpm: number;
    timeoutMs: number;
    priceIn?: number;
    priceOut?: number;
  };
  // A version label such as "v2", shown instead of the run ID.
  label?: string;
};
// Response times, token counts and the most common request errors of one
// run. Loaded only for the run a page is about, never for whole lists.
export type Measures = {
  // Milliseconds, over rows that got an answer. Null when none did.
  median: number | null;
  p95: number | null;
  tokensIn: number;
  tokensOut: number;
  errors: { message: string; count: number }[];
};
export const runs = pgTable(
  "runs",
  {
    id: id(),
    datasetId: text("dataset_id")
      .notNull()
      .references(() => datasets.id),
    owner: text("owner_id").notNull().default("unassigned"),
    lease: text(),
    due: timestamp("due", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    attempts: integer().notNull().default(0),
    // Immutable reference to the chosen key version. Never null this on
    // deletion: null is reserved for a workspace-funded run.
    providerKeyId: text("provider_key_id"),
    model: text().notNull(),
    grader: text().notNull(),
    prompt: text().notNull(),
    status: text().notNull(),
    settings: jsonb().$type<RunSettings>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("run_history").on(t.owner, t.createdAt, t.id),
    index("run_dataset").on(t.owner, t.datasetId, t.createdAt),
    index("run_queue").on(t.status, t.due),
  ],
).enableRLS();
export const results = pgTable(
  "results",
  {
    id: id(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    caseId: text("case_id")
      .notNull()
      .references(() => cases.id),
    output: text().notNull(),
    passed: boolean().notNull(),
    error: text(),
    latency: integer("latency_ms").notNull(),
    tokensIn: integer("tokens_in").notNull(),
    tokensOut: integer("tokens_out").notNull(),
  },
  (t) => [unique().on(t.runId, t.caseId)],
).enableRLS();
export const usage = pgTable("usage_limits", {
  key: text().primaryKey(),
  used: integer().notNull(),
}).enableRLS();
// Tokens that let CI, such as GitHub Actions, start and check runs. Only a
// SHA-256 hash of each token is kept: the token is shown once, when made.
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    name: text().notNull(),
    hash: text("token_hash").notNull().unique(),
    // The last characters of the token, so people can tell tokens apart.
    hint: text().notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "string",
    }),
  },
  (t) => [unique().on(t.owner, t.name)],
).enableRLS();
// Expert tasks (V2). Every save is a frozen version, so a grade always
// matches the exact text it was made on. A task points at its newest
// version and keeps that version's title for lists.
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    title: text().notNull(),
    head: integer().notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("task_list").on(t.owner, t.updatedAt, t.id)],
).enableRLS();
export const taskVersions = pgTable(
  "task_versions",
  {
    id: id(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    number: integer().notNull(),
    content: jsonb().$type<TaskContent>().notNull(),
    // SHA-256 of the content, so saving an unchanged task adds nothing.
    hash: text().notNull(),
    // The instant checks' counts when it was saved, for lists.
    blocking: integer().notNull(),
    warnings: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.taskId, t.number)],
).enableRLS();
// Practice mode: an answer the expert got from a model in its own app, or
// their own golden answer, graded by ticking one version's rubric.
export const practiceGrades = pgTable(
  "practice_grades",
  {
    id: id(),
    versionId: text("version_id")
      .notNull()
      .references(() => taskVersions.id, { onDelete: "cascade" }),
    // "model", or "golden" for the expert's golden answer.
    source: text().notNull(),
    // The model and app the answer came from.
    label: text().notNull(),
    // Null for the golden answer, which is in the version.
    answer: text(),
    // Each criterion's ID: met for a positive one, happened for a negative.
    ticks: jsonb().$type<Record<string, boolean>>().notNull(),
    // Hundredths of a percent, 0 to 10,000.
    score: integer().notNull(),
    solved: boolean().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("practice_version").on(t.versionId, t.createdAt)],
).enableRLS();
export type Dataset = Omit<
  typeof datasets.$inferSelect,
  "owner" | "pending" | "columns"
> & {
  runCount?: number;
  caseCount?: number;
  // Present only for multi-column uploads.
  columns?: TableColumns | null;
} & {
  cases: (typeof cases.$inferSelect & { extra?: CaseExtra | null })[];
};
export type Run = Omit<
  typeof runs.$inferSelect,
  "owner" | "lease" | "due" | "attempts" | "providerKeyId" | "settings"
> & {
  providerKeyId?: string | null;
  settings?: RunSettings | null;
  mode?: EvaluationMode;
  // Set only while a multi-column dataset is evaluated, never stored:
  // the placeholder name of each input column, from placeholderNames.
  placeholders?: string[];
  totals?: {
    completed: number;
    passed: number;
    answered: number;
    totalLatency: number;
    tokens: number;
    // Only on the overview, for its latency chart: the median response
    // time over answered rows, or null when no row got an answer.
    median?: number | null;
  };
  measures?: Measures;
  results: (typeof results.$inferSelect)[];
};
