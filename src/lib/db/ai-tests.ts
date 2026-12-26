// Server only. Test against AI: saved questions, the tries at them and what
// they cost this month. ai-worker.ts makes the model calls.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { isAiProvider, type AiProvider } from "../ai-models";
import {
  aiModels,
  MAX_TRIES,
  tryLimits,
  tryOrder,
  worstCaseUsd,
  type Try,
  type TryVerdict,
} from "../ai-test";
import { aKey } from "../eval";
import { submissionId } from "../submission";
import { aiQuestions, aiTries, providerKeys } from "./schema";
import { budgetProblem } from "./spend";
import { pageSize, rows, type Database } from "./store";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Problem = { problem: string };
// Questions one account can have in line or running, and keep.
export const MAX_OPEN_TESTS = 5;
export const MAX_TESTS = 1000;

// The models an account has a key for, in the order they run.
export async function savedProviders(conn: Database, owner: string) {
  const saved = await conn
    .select({ provider: providerKeys.provider })
    .from(providerKeys)
    .where(
      and(
        eq(providerKeys.owner, owner),
        inArray(providerKeys.provider, tryOrder),
      ),
    );
  return tryOrder.filter((p) => saved.some((s) => s.provider === p));
}

const newTry = (
  questionId: string,
  owner: string,
  provider: AiProvider,
  status: "queued" | "waiting",
) => ({
  id: randomUUID(),
  questionId,
  owner,
  provider,
  model: aiModels[provider].id,
  effort: tryLimits.effort,
  status,
});

// One change at a time per account, so its limits hold under double clicks.
const lockOwner = (tx: Transaction, owner: string) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${"ai-tests:" + owner}))`,
  );

// Saves a question and puts the first model in line. The next model waits
// until the first is wrong. The form's nonce makes a double click, or a
// retry after a lost reply, open the same test instead of paying twice.
export async function createTest(
  conn: Database,
  owner: string,
  nonce: string,
  input: { question: string; answer: string; runCode: boolean },
): Promise<{ id: string } | Problem> {
  const id = submissionId("q", owner, nonce, input);
  const models = await savedProviders(conn, owner);
  if (!models.length)
    return { problem: "Save an OpenAI or Anthropic API key first." };
  const most = worstCaseUsd(models[0], input.question, input.runCode);
  const budget = await budgetProblem(conn, owner, most, "try");
  return conn.transaction(async (tx) => {
    await lockOwner(tx, owner);
    const [count] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        same: sql<boolean>`coalesce(bool_or(${aiQuestions.id} = ${id}), false)`,
        open: sql<number>`(select count(distinct question_id)::int
          from ai_tries where owner_id = ${owner}
          and status in ('queued', 'running'))`,
      })
      .from(aiQuestions)
      .where(eq(aiQuestions.owner, owner));
    if (count.same) return { id };
    if (count.open >= MAX_OPEN_TESTS)
      return {
        problem: `${MAX_OPEN_TESTS} of your questions are being tested. Wait for one to finish.`,
      };
    if (count.total >= MAX_TESTS)
      return {
        problem: `You can keep ${MAX_TESTS.toLocaleString("en-US")} questions. Delete one to add another.`,
      };
    if (budget) return { problem: budget };
    await tx.insert(aiQuestions).values({ id, owner, ...input });
    await tx
      .insert(aiTries)
      .values(
        models.map((p, i) => newTry(id, owner, p, i ? "waiting" : "queued")),
      );
    return { id };
  });
}

// Another try by one model: the one that was waiting, or a new one.
export async function startTry(
  conn: Database,
  owner: string,
  questionId: string,
  provider: AiProvider,
): Promise<Problem | null> {
  const [question] = await conn
    .select({ question: aiQuestions.question, runCode: aiQuestions.runCode })
    .from(aiQuestions)
    .where(and(eq(aiQuestions.id, questionId), eq(aiQuestions.owner, owner)));
  if (!question) return { problem: "This question was deleted." };
  if (!(await savedProviders(conn, owner)).includes(provider))
    return { problem: `Save ${aKey(provider)} on the API keys page first.` };
  const most = worstCaseUsd(provider, question.question, question.runCode);
  const budget = await budgetProblem(conn, owner, most, "try");
  if (budget) return { problem: budget };
  return conn.transaction(async (tx) => {
    await lockOwner(tx, owner);
    const tries = await tx
      .select({ id: aiTries.id, status: aiTries.status })
      .from(aiTries)
      .where(
        and(eq(aiTries.questionId, questionId), eq(aiTries.provider, provider)),
      );
    if (tries.some((t) => t.status === "queued" || t.status === "running"))
      return null;
    const waiting = tries.find((t) => t.status === "waiting");
    if (waiting)
      await tx
        .update(aiTries)
        .set({ status: "queued" })
        .where(and(eq(aiTries.id, waiting.id), eq(aiTries.status, "waiting")));
    else if (tries.length >= MAX_TRIES)
      return {
        problem: `${aiModels[provider].name} has tried this question ${MAX_TRIES} times already.`,
      };
    else
      await tx
        .insert(aiTries)
        .values(newTry(questionId, owner, provider, "queued"));
    return null;
  });
}

// After a try is judged: a solved question needs no other model, and a wrong
// or missing answer lets the waiting one run. "check" waits for the expert.
export async function advance(
  tx: Transaction,
  questionId: string,
  verdict: TryVerdict,
) {
  const waiting = and(
    eq(aiTries.questionId, questionId),
    eq(aiTries.status, "waiting"),
  );
  if (verdict === "solved") await tx.delete(aiTries).where(waiting);
  else if (verdict !== "check")
    await tx.update(aiTries).set({ status: "queued" }).where(waiting);
}

// The expert's word is final, whoever compared the answers before. A reply
// that was cut off, refused or empty was never compared: nothing to decide.
export async function decideTry(
  conn: Database,
  owner: string,
  id: string,
  verdict: "solved" | "wrong" | "none",
) {
  return conn.transaction(async (tx) => {
    const [changed] = await tx
      .update(aiTries)
      .set({ verdict, checkedBy: "you", note: null })
      .where(
        and(
          eq(aiTries.id, id),
          eq(aiTries.owner, owner),
          eq(aiTries.status, "done"),
          or(ne(aiTries.verdict, "none"), isNotNull(aiTries.checkedBy)),
        ),
      )
      .returning({ questionId: aiTries.questionId });
    if (changed) await advance(tx, changed.questionId, verdict);
    return !!changed;
  });
}

// The worker notices within seconds and cancels the call.
export async function stopTest(
  conn: Database,
  owner: string,
  questionId: string,
) {
  const stopped = await conn
    .update(aiTries)
    .set({ status: "failed", note: "You stopped this try.", due: null })
    .where(
      and(
        eq(aiTries.questionId, questionId),
        eq(aiTries.owner, owner),
        inArray(aiTries.status, ["queued", "running"]),
      ),
    )
    .returning({ id: aiTries.id });
  return stopped.length > 0;
}

export async function deleteTest(conn: Database, owner: string, id: string) {
  const removed = await conn
    .delete(aiQuestions)
    .where(and(eq(aiQuestions.id, id), eq(aiQuestions.owner, owner)))
    .returning({ id: aiQuestions.id });
  return removed.length === 1;
}

// The two first tries are saved at the same moment. "openai" sorts after
// "anthropic", so this shows them in the order they run.
const inOrder = sql`t.created_at, t.provider desc, t.id`;

export type TestRow = {
  id: string;
  question: string;
  answer: string;
  runCode: boolean;
  createdAt: string;
  tries: (Try & { cost: number })[];
};
export async function testList(conn: Database, owner: string, page: number) {
  const found = await rows<TestRow>(
    conn,
    sql`select q.id, left(q.question, 300) as question,
      left(q.answer, 120) as answer, q.run_code as "runCode",
      to_json(q.created_at) as "createdAt",
      coalesce((select json_agg(json_build_object('id', t.id,
          'provider', t.provider, 'model', t.model, 'status', t.status,
          'verdict', t.verdict, 'checkedBy', t.checked_by,
          'cost', t.cost_micros) order by ${inOrder})
        from ai_tries t where t.question_id = q.id), '[]'::json) as tries
    from ai_questions q where q.owner_id = ${owner}
    order by q.created_at desc, q.id desc
    limit ${pageSize + 1} offset ${(page - 1) * pageSize}`,
  );
  return { tests: found.slice(0, pageSize), more: found.length > pageSize };
}

export type TryView = Try & {
  effort: string;
  final: string | null;
  reply: string | null;
  codeRuns: number | null;
  note: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number;
  costKnown: boolean;
  latency: number | null;
  // Milliseconds since it started, or got in line, when the page was made.
  elapsed: number;
};
export type TestView = Omit<TestRow, "tries"> & { tries: TryView[] };
export async function getTest(
  conn: Database,
  owner: string,
  id: string,
): Promise<TestView | null> {
  const [question] = await rows<Omit<TestRow, "tries">>(
    conn,
    sql`select id, question, answer, run_code as "runCode",
      to_json(created_at) as "createdAt"
    from ai_questions where id = ${id} and owner_id = ${owner}`,
  );
  if (!question) return null;
  const tries = await rows<TryView>(
    conn,
    sql`select id, provider, model, effort, status, verdict,
      checked_by as "checkedBy", final_answer as final, reply,
      code_runs as "codeRuns", note,
      tokens_in as "tokensIn", tokens_out as "tokensOut",
      cost_micros as cost, cost_known as "costKnown", latency_ms as latency,
      greatest(0, extract(epoch from
        now() - coalesce(started_at, created_at)) * 1000)::float8 as elapsed
    from ai_tries t where question_id = ${id} order by ${inOrder}`,
  );
  return { ...question, tries: tries.filter((t) => isAiProvider(t.provider)) };
}

// Changes whenever the page of a question would. Null once it's deleted.
export async function testStamp(conn: Database, owner: string, id: string) {
  const [row] = await rows<{ stamp: string }>(
    conn,
    sql`select coalesce((select string_agg(t.id || t.status
        || coalesce(t.verdict, ''), ',' order by ${inOrder})
      from ai_tries t where t.question_id = q.id), '') as stamp
    from ai_questions q where q.id = ${id} and q.owner_id = ${owner}`,
  );
  return row?.stamp ?? null;
}
// The same value from a loaded question, so the page knows where it stands.
export const stampOf = (tries: Pick<Try, "id" | "status" | "verdict">[]) =>
  tries.map((t) => t.id + t.status + (t.verdict ?? "")).join(",");
