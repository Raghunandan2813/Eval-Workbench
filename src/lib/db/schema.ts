import { sql } from "drizzle-orm";
import type { EvaluationMode } from "../limits";
import type { AiProvider } from "../ai-models";
import type { TryStatus, TryVerdict } from "../ai-test";
import {
  customType,
  pgTable,
  primaryKey,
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
// Fixed when a run starts. Null for a Groq or Gemini run without a label.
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
  // OpenAI and Claude runs: dollars per million tokens on that day, for the
  // cost estimate.
  price?: { input: number; output: number };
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
// Test against AI: a question with the expert's exact answer.
export const aiQuestions = pgTable(
  "ai_questions",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    question: text().notNull(),
    answer: text().notNull(),
    // Whether the models may run programs on it.
    runCode: boolean("run_code").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("ai_question_history").on(t.owner, t.createdAt, t.id)],
).enableRLS();
// Tasks: a piece of real work, the expert's own answer and its rubric.
export const aiTasks = pgTable(
  "ai_tasks",
  {
    id: id(),
    owner: text("owner_id").notNull(),
    title: text().notNull(),
    sector: text().notNull(),
    prompt: text().notNull(),
    golden: text().notNull(),
    rubric: text().notNull(),
    // The last change to a text that is graded. Older tries graded another.
    changedAt: timestamp("changed_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("ai_task_history").on(t.owner, t.changedAt, t.id)],
).enableRLS();
// A task's files with their contents. lib/files.ts has the rules for them.
const bytes = customType<{ data: Buffer; driverData: Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (value) => Buffer.from(value),
});
export const aiFiles = pgTable(
  "ai_files",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => aiTasks.id, { onDelete: "cascade" }),
    name: text().notNull(),
    // Part of the expert's own answer. A model that does the task never
    // gets it.
    golden: boolean().notNull(),
    size: integer().notNull(),
    tokens: integer().notNull(),
    data: bytes().notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.name] })],
).enableRLS();
// One model's try at a question or a task, or one grading of a task's golden
// answer. lib/ai-test.ts explains the statuses.
export const aiTries = pgTable(
  "ai_tries",
  {
    id: id(),
    // One of these two is set.
    questionId: text("question_id").references(() => aiQuestions.id, {
      onDelete: "cascade",
    }),
    taskId: text("task_id").references(() => aiTasks.id, {
      onDelete: "cascade",
    }),
    // Of a task: the model does the work itself, instead of grading the
    // golden answer.
    attempt: boolean().default(false).notNull(),
    owner: text("owner_id").notNull(),
    provider: text().$type<AiProvider>().notNull(),
    // The model and effort used, so an old result still says what it tested.
    model: text().notNull(),
    effort: text().notNull(),
    status: text().$type<TryStatus>().notNull(),
    verdict: text().$type<TryVerdict>(),
    checkedBy: text("checked_by").$type<"code" | "judge" | "you">(),
    // The model's final answer, the end of its whole reply with the code it
    // ran, and how many programs that was.
    final: text("final_answer"),
    reply: text(),
    codeRuns: integer("code_runs"),
    // Why there is no answer: a fixed sentence, never a provider's message.
    note: text(),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    // Millionths of a dollar. While a try runs, and after one whose bill
    // isn't known, this is the most it could cost.
    cost: integer("cost_micros").notNull().default(0),
    costKnown: boolean("cost_known").notNull().default(true),
    latency: integer("latency_ms"),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    // A running try's worker renews this. Once it passes, the worker is gone.
    due: timestamp({ withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("ai_question_tries").on(t.questionId, t.createdAt),
    index("ai_task_tries").on(t.taskId, t.createdAt),
    // Only the few tries in line or running, however many are finished.
    index("ai_try_queue")
      .on(t.createdAt, t.id)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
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
