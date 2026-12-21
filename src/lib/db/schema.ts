import { sql } from "drizzle-orm";
import type { EvaluationMode } from "../limits";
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
export const datasets = pgTable(
  "datasets",
  {
    id: id(),
    owner: text("owner_id").notNull().default("unassigned"),
    name: text().notNull(),
    // Only the validated input and expected values. Cleared atomically
    // when the importer publishes the indexed case rows.
    pending: jsonb("pending_cases").$type<[string, string | null][]>(),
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
export type Dataset = Omit<
  typeof datasets.$inferSelect,
  "owner" | "pending"
> & {
  runCount?: number;
  caseCount?: number;
} & {
  cases: (typeof cases.$inferSelect)[];
};
export type Run = Omit<
  typeof runs.$inferSelect,
  "owner" | "lease" | "due" | "attempts" | "providerKeyId"
> & {
  providerKeyId?: string | null;
  mode?: EvaluationMode;
  totals?: {
    completed: number;
    passed: number;
    answered: number;
    totalLatency: number;
    tokens: number;
  };
  results: (typeof results.$inferSelect)[];
};
