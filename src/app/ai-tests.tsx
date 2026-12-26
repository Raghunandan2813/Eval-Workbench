// Test against AI: the form with the account's questions, and one question's
// own page. Each view loads only its own data.
import { notFound } from "next/navigation";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  KeyRound,
  LoaderCircle,
  Pencil,
  Square,
  Swords,
} from "lucide-react";
import { ActionButton, Elapsed, TestForm, Watch } from "./ai-test-forms";
import { WorkspaceLink as Link } from "./navigation";
import type { AiProvider } from "@/lib/ai-models";
import {
  aiModels,
  codeFee,
  duration,
  isOpen,
  isTestId,
  judgeModel,
  MAX_REPLY,
  MAX_TRIES,
  modelName,
  outcome,
  tryLimits,
  tryOrder,
  typicalTry,
  worstCaseUsd,
  type Outcome,
} from "@/lib/ai-test";
import {
  getTest,
  savedProviders,
  stampOf,
  testList,
  type TestView,
  type TryView,
} from "@/lib/db/ai-tests";
import { monthlyLimitUsd, monthSpendUsd } from "@/lib/db/spend";
import { db } from "@/lib/db/store";
import { aKey, formatCost } from "@/lib/eval";

const num = (n: number) => n.toLocaleString("en-US");
const usd = (micros: number) => formatCost(micros / 1e6);
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  });
const minutes = tryLimits.timeoutMs / 60_000;

function Head({
  title,
  children,
}: {
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex justify-between items-center flex-wrap gap-4 mb-6">
      <h1>{title}</h1>
      <div className="flex gap-3">{children}</div>
    </div>
  );
}
const intro = (
  <div className="key-intro">
    <Swords aria-hidden size={22} />
    <p>
      Write a question from your own field, with its exact answer. The newest AI
      models try to solve it. If they get it wrong, you’ve found something AI
      can’t do yet.
    </p>
  </div>
);

export async function AiTests(props: {
  owner: string;
  // Members test questions. Read-only accounts only open them.
  member: boolean;
  id?: string;
  page: number;
  // A question to start from, for "Edit and test again".
  from?: string;
}) {
  const { owner, id } = props;
  if (id && !isTestId(id)) notFound();
  // Questions live in the database, so local mode has none.
  if (!db || owner === "local") {
    if (id) notFound();
    return (
      <>
        <Head title="Test against AI" />
        {intro}
        <p>Test against AI requires a signed-in account.</p>
      </>
    );
  }
  try {
    return id ? await question({ ...props, id }) : await overview(props);
  } catch (e) {
    // 42P01: the tables are missing. They're made by hand, before a deploy.
    const codes = [Object(e).code, Object(Object(e).cause).code];
    if (!codes.includes("42P01")) throw e;
    return (
      <>
        <Head title="Test against AI" />
        {intro}
        <p>
          This page isn’t ready yet: its database update hasn’t been applied.
          Run drizzle/0006_ai_tests.sql, then reload.
        </p>
      </>
    );
  }
}

async function overview({
  owner,
  member,
  page,
  from,
}: {
  owner: string;
  member: boolean;
  page: number;
  from?: string;
}) {
  const [{ tests, more }, keys, spent, start] = await Promise.all([
    testList(db!, owner, page),
    savedProviders(db!, owner),
    monthSpendUsd(db!, owner),
    from && isTestId(from) ? getTest(db!, owner, from) : null,
  ]);
  const link = (n: number) => "/ai-tests" + (n > 1 ? "?page=" + n : "");
  return (
    <>
      <Head title="Test against AI" />
      {intro}
      {member && page === 1 && (
        <div className="ai-start">
          {keys.length ? (
            // A new key per question to edit, so its text fills the form.
            <TestForm
              key={start?.id ?? ""}
              submission={crypto.randomUUID()}
              judge={keys.includes("anthropic")}
              initial={start ?? undefined}
            />
          ) : (
            <div className="empty-state">
              <KeyRound aria-hidden />
              <b>First, add an API key</b>
              <p>
                The models run on your own OpenAI or Anthropic account. One key
                is enough to start; with both, two models try each question.
              </p>
              <Link className="btn" href="/keys">
                Open API keys
              </Link>
            </div>
          )}
          <Steps keys={keys} spent={spent} />
        </div>
      )}
      <h2>Your questions</h2>
      {tests.length ? (
        <ul className="ai-list">
          {tests.map((t) => {
            const cost = t.tries
              .filter((x) => !isOpen(x))
              .reduce((sum, x) => sum + x.cost, 0);
            return (
              <li key={t.id}>
                <Link className="panel tile" href={"/ai-tests/" + t.id}>
                  <div>
                    <b>{t.question}</b>
                    <small>
                      Your answer: {t.answer}
                      {!t.runCode && " · Without code"}
                      {cost > 0 && " · " + usd(cost)} · {day(t.createdAt)}
                    </small>
                  </div>
                  <State {...outcome(t.tries)} />
                  <ChevronRight aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>
          {page > 1
            ? "No more questions."
            : "None yet. Each question you test is kept here with its result."}
        </p>
      )}
      <div className="flex gap-4 mt-5">
        {page > 1 && (
          <Link className="btn secondary" href={link(page - 1)}>
            Previous
          </Link>
        )}
        {more && (
          <Link className="btn secondary" href={link(page + 1)}>
            Next
          </Link>
        )}
      </div>
    </>
  );
}

const tones: Record<Outcome["state"], string> = {
  testing: "busy",
  solved: "",
  stumped: "good",
  check: "warn",
  unknown: "",
};
function State({ state, label }: Pick<Outcome, "state" | "label">) {
  return <span className={"ai-state " + tones[state]}>{label}</span>;
}

// What a test does and costs, beside the form.
function Steps({ keys, spent }: { keys: AiProvider[]; spent: number }) {
  return (
    <aside className="panel ai-steps" aria-label="How a test works">
      <h2>What happens</h2>
      <ol>
        {tryOrder.map((p, i) => {
          const { name } = aiModels[p];
          const first = aiModels[tryOrder[0]];
          return (
            <li key={p}>
              <b>{name} tries it</b>
              <p>
                {keys.includes(p) ? (
                  <>
                    {i > 0 &&
                      keys.includes(tryOrder[0]) &&
                      `Only if ${first.name} doesn’t solve it. `}
                    Usually about {formatCost(typicalTry[p].usd + codeFee[p])},
                    rarely more than {formatCost(worstCaseUsd(p, "", true))}.
                  </>
                ) : (
                  <>
                    Not until you <Link href="/keys">add {aKey(p)}</Link>.
                  </>
                )}
              </p>
            </li>
          );
        })}
        <li>
          <b>The answers are compared</b>
          <p>
            Numbers by exact value, the rest by {judgeModel.name} for less than
            a cent. You have the last word.
          </p>
        </li>
      </ol>
      <p>
        A model needs about {typicalTry.openai.minutes} minutes, {minutes} at
        most. OpenAI and Anthropic charge your own accounts.
      </p>
      <p className="ai-spent">
        <b>{formatCost(spent)}</b> of your {formatCost(monthlyLimitUsd())} limit
        used this month, with runs on OpenAI and Claude models included
      </p>
    </aside>
  );
}

async function question({
  owner,
  member,
  id,
}: {
  owner: string;
  member: boolean;
  id: string;
}) {
  const [test, keys] = await Promise.all([
    getTest(db!, owner, id),
    savedProviders(db!, owner),
  ]);
  if (!test) notFound();
  const { tries } = test;
  const result = outcome(tries);
  const testing = tries.some(isOpen);
  const tone = { good: "good", warn: "warn" }[tones[result.state]] ?? "same";
  const Icon = testing
    ? LoaderCircle
    : result.state === "stumped"
      ? CircleCheck
      : result.state === "solved"
        ? Swords
        : CircleAlert;
  return (
    <>
      <Head title="Your question">
        <Link className="btn secondary" href="/ai-tests">
          All questions
        </Link>
      </Head>
      <div className={"verdict " + tone} role="status">
        <Icon aria-hidden className={testing ? "ai-spin" : undefined} />
        <div>
          <b>{result.label}</b>
          <p>{result.text}</p>
        </div>
      </div>
      {testing && <Watch id={id} stamp={stampOf(tries)} />}
      <div className="ai-columns">
        <section className="panel ai-card">
          <h2>Question</h2>
          <p className="reply">{test.question}</p>
          <h2>Your exact answer</h2>
          <p className="reply">{test.answer}</p>
          <p>
            {test.runCode ? "AI may run code" : "AI can’t run code"} for this
            question.
          </p>
          {member && (
            <div className="ai-buttons">
              {testing && (
                <ActionButton id={id} operation="stop" pending="Stopping…">
                  <Square aria-hidden />
                  Stop
                </ActionButton>
              )}
              <Again id={id} tries={tries} keys={keys} />
              <Link className="btn secondary" href={"/ai-tests?from=" + id}>
                <Pencil aria-hidden />
                Edit as a new question
              </Link>
            </div>
          )}
        </section>
        <div className="ai-tries">
          {tries.map((t, i) => (
            <TryCard
              key={t.id}
              test={test}
              t={t}
              count={
                tries.slice(0, i + 1).filter((x) => x.provider === t.provider)
                  .length
              }
              member={member}
            />
          ))}
          {!tries.length && <p>No model has tried this question.</p>}
        </div>
      </div>
      {member && (
        <details className="ai-delete">
          <summary>Delete this question</summary>
          <p>It and every reply to it are deleted for good.</p>
          <ActionButton id={id} operation="delete" pending="Deleting…">
            Confirm delete
          </ActionButton>
        </details>
      )}
    </>
  );
}

// A button for each model that isn't at work, or how to make it ready.
function Again({
  id,
  tries,
  keys,
}: {
  id: string;
  tries: TryView[];
  keys: AiProvider[];
}) {
  return tryOrder.map((p) => {
    const own = tries.filter((t) => t.provider === p);
    const { name } = aiModels[p];
    if (own.some(isOpen)) return null;
    if (!keys.includes(p))
      return (
        <Link key={p} className="btn secondary" href="/keys">
          <KeyRound aria-hidden />
          Add {aKey(p)} to test {name}
        </Link>
      );
    const waiting = own.some((t) => t.status === "waiting");
    if (!waiting && own.length >= MAX_TRIES) return null;
    const before = own.some((t) => t.status !== "waiting");
    return (
      <ActionButton
        key={p}
        id={id}
        operation="again"
        target={p}
        pending="Starting…"
      >
        {before ? `Test ${name} again` : `Test ${name} now`}
      </ActionButton>
    );
  });
}

const checkedBy = {
  code: "Compared by exact value",
  judge: `Compared by ${judgeModel.name}`,
  you: "Decided by you",
};
function status(t: TryView): [string, string] {
  if (t.status === "waiting") return ["Not started", ""];
  if (t.status === "queued") return ["In line", "busy"];
  if (t.status === "running") return ["Working", "busy"];
  if (t.status === "failed") return ["Didn’t finish", "warn"];
  if (t.verdict === "solved") return ["Got it right", ""];
  if (t.verdict === "wrong") return ["Got it wrong", "good"];
  if (t.verdict === "check") return ["Your check", "warn"];
  return ["No answer", "warn"];
}

function TryCard({
  test,
  t,
  count,
  member,
}: {
  test: TestView;
  t: TryView;
  count: number;
  member: boolean;
}) {
  const [label, tone] = status(t);
  // A reply that was cut off, refused or empty was never compared.
  const compared =
    t.status === "done" && (t.verdict !== "none" || !!t.checkedBy);
  const facts = [
    t.checkedBy && checkedBy[t.checkedBy],
    t.latency !== null && duration(t.latency),
    !!t.codeRuns &&
      `ran code ${t.codeRuns === 1 ? "once" : t.codeRuns + " times"}`,
    t.tokensOut !== null && num((t.tokensIn ?? 0) + t.tokensOut) + " tokens",
    t.costKnown && t.cost > 0 && usd(t.cost),
  ].filter(Boolean);
  const whole = t.codeRuns ? "reply and code" : "reply";
  const mark = (operation: "solved" | "wrong" | "none", text: string) => (
    <ActionButton
      id={test.id}
      operation={operation}
      target={t.id}
      pending="Saving…"
    >
      {text}
    </ActionButton>
  );
  return (
    <section className="panel ai-card">
      <div className="key-title">
        <h2>
          {modelName(t)}
          {count > 1 && <small>try {count}</small>}
        </h2>
        <span className={"ai-state " + tone}>{label}</span>
      </div>
      {t.status === "waiting" && (
        <p>It runs only if {aiModels[tryOrder[0]].name} doesn’t solve it.</p>
      )}
      {t.status === "queued" && (
        <p>
          Starts within seconds. In line for <Elapsed ms={t.elapsed} />
          {t.elapsed > 60_000 &&
            ". WorkBench’s worker may be busy or restarting"}
          .
        </p>
      )}
      {t.status === "running" && (
        <p>
          Thinking for <Elapsed ms={t.elapsed} />. It has {minutes} minutes at
          most.
        </p>
      )}
      {compared && (
        <dl className="ai-answers">
          <div>
            <dt>Its answer</dt>
            <dd>{t.final ?? "It named no final answer. See its reply."}</dd>
          </div>
          <div>
            <dt>Your answer</dt>
            <dd>{test.answer}</dd>
          </div>
        </dl>
      )}
      {t.note && <p>{t.note}</p>}
      {!isOpen(t) && !t.costKnown && (
        <p>
          It may have cost up to {usd(t.cost)}. The bill of an unfinished try
          isn’t known, so that much counts toward your limit.
        </p>
      )}
      {!isOpen(t) && facts.length > 0 && <small>{facts.join(" · ")}</small>}
      {t.reply && (
        <details>
          <summary>
            {t.reply.length < MAX_REPLY
              ? `Show its whole ${whole}`
              : `Show the end of its ${whole}`}
          </summary>
          <p className="reply" tabIndex={0}>
            {t.reply}
          </p>
        </details>
      )}
      {member && t.verdict === "check" && (
        <div className="ai-buttons">
          <b>Do the two answers mean the same?</b>
          {mark("solved", "Yes, the AI is right")}
          {mark("wrong", "No, the AI is wrong")}
          {mark("none", "It gave no answer")}
        </div>
      )}
      {member && compared && t.verdict !== "check" && (
        <div className="ai-buttons">
          {t.verdict !== "solved" && mark("solved", "Mark as right")}
          {t.verdict !== "wrong" && mark("wrong", "Mark as wrong")}
          {t.verdict === "wrong" && mark("none", "It gave no answer")}
        </div>
      )}
    </section>
  );
}
