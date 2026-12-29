// Tasks: the account's list, the form for a new one, and a task's own page,
// where its text is edited beside its grades.
import { notFound } from "next/navigation";
import { Check, ClipboardCheck, Plus, Square, Swords, X } from "lucide-react";
import { ActionButton, Watch } from "./ai-test-forms";
import {
  accountPage,
  Banner,
  day,
  Delete,
  Entries,
  Head,
  notUpdated,
  Reply,
  Spent,
  spentOn,
  status,
  TryPanel,
} from "./ai-tests";
import { WorkspaceLink as Link } from "./navigation";
import { Review } from "./review";
import { TaskForm } from "./task-form";
import { groupLimits, type AiProvider } from "@/lib/ai-models";
import {
  aiModels,
  isOpen,
  modelName,
  tryLimits,
  tryOrder,
} from "@/lib/ai-test";
import { savedProviders, stampOf, type TryView } from "@/lib/db/ai-tests";
import { getReview, reviewStampOf } from "@/lib/db/reviews";
import { monthSpendUsd } from "@/lib/db/spend";
import { db } from "@/lib/db/store";
import { getTask, taskList } from "@/lib/db/tasks";
import { aKey, formatCost, providerLabel } from "@/lib/eval";
import type { FileInfo } from "@/lib/files";
import {
  attemptRequest,
  checkResult,
  inputFiles,
  isLost,
  isTaskId,
  points,
  taskResult,
  typicalAttemptUsd,
  typicalCheckUsd,
  type Grade,
  type TaskText,
} from "@/lib/task";

const intro = (
  <div className="key-intro">
    <ClipboardCheck aria-hidden size={22} />
    <p>
      Write a task from your own work, your best answer, and the rubric it is
      graded with. A free review shows what is missing. Then an AI grades your
      answer three times, to see if its grade stays the same, and does the task
      itself.
    </p>
  </div>
);
const all = (
  <Link className="btn secondary" href="/tasks">
    All tasks
  </Link>
);
type Props = {
  owner: string;
  member: boolean;
  id?: string;
  page: number;
  // An earlier version of the task to show the review of.
  revision?: number;
};

export function Tasks(props: Props) {
  const { id } = props;
  if (!id || id === "new")
    return accountPage("Tasks", intro, props, () => overview(props));
  if (!isTaskId(id)) notFound();
  return accountPage("Tasks", intro, props, () => task({ ...props, id }));
}

async function overview({ owner, member, id, page }: Props) {
  const [{ tasks, more }, keys, spent] = await Promise.all([
    taskList(db!, owner, page),
    savedProviders(db!, owner),
    monthSpendUsd(db!, owner),
  ]);
  // Before the first task is saved, the list shows its form right away.
  const adding = member && (id || (page === 1 && !tasks.length));
  return (
    <>
      <Head title={adding && id ? "New task" : "Tasks"}>
        {member && !adding && (
          <Link className="btn" href="/tasks/new">
            <Plus aria-hidden />
            New task
          </Link>
        )}
        {id && all}
      </Head>
      {intro}
      {adding ? (
        <div className="ai-start">
          <TaskForm
            submission={crypto.randomUUID()}
            member
            price={checkPrice(keys)}
          />
          <Steps provider={keys[0]} spent={spent} />
        </div>
      ) : (
        <Entries
          path="/tasks"
          page={page}
          more={more}
          none="None yet. Each saved task is kept here."
          items={tasks.map((t) => ({
            ...t,
            facts: [t.sector, spentOn(t.tries), day(t.changedAt)],
            result: taskResult(t.tries),
          }))}
        />
      )}
    </>
  );
}

const checkPrice = ([p]: AiProvider[], files?: FileInfo[]) =>
  p && formatCost(typicalCheckUsd(aiModels[p], files));

// What a check does.
function Steps({ provider, spent }: { provider?: AiProvider; spent: number }) {
  const model = aiModels[provider ?? "openai"];
  return (
    <aside className="panel ai-steps" aria-label="How a check works">
      <h2>What happens</h2>
      <ol>
        <li>
          <b>You write three texts</b>
          <p>
            The task, your best answer and the rubric. Files can go with the
            first two. Saving is free, and you can finish later.
          </p>
        </li>
        <li>
          <b>WorkBench reviews it for free</b>
          <p>
            It finds what is missing or doesn’t fit together, and says what
            nobody has proven yet. No AI is asked.
          </p>
        </li>
        <li>
          <b>{model.name} grades your answer</b>
          <p>
            Three separate times, line by line, with a reason for each line.
            Full marks every time show that its grade is repeatable. They don’t
            prove that your answer is right.
          </p>
        </li>
        <li>
          <b>AI does the task itself</b>
          <p>
            It gets only the task and its input files, and your rubric grades
            its answer. One try shows what happened once, not how hard the task
            is.
          </p>
        </li>
      </ol>
      <p>
        A check usually takes less than a minute.{" "}
        {providerLabel[model.provider]} charges your own account for it.
      </p>
      <Spent usd={spent} />
    </aside>
  );
}

async function task({ owner, member, id, revision }: Props & { id: string }) {
  const [found, keys, spent, review] = await Promise.all([
    getTask(db!, owner, id),
    savedProviders(db!, owner),
    monthSpendUsd(db!, owner),
    getReview(db!, owner, id, revision).catch((e) => {
      if (!notUpdated(e)) throw e;
      return undefined;
    }),
  ]);
  if (!found || (revision && !review)) notFound();
  const { owner: _, tries, ...saved } = found;
  const attempts = tries.filter((t) => t.attempt);
  const gradings = tries.filter((t) => !t.attempt);
  const { state } = checkResult(gradings);
  const checking = tries.some(isOpen);
  const last = review?.versions[0];
  const reviewing = !!last && /queued|running/.test(last.status);
  const stamp = stampOf(tries) + "|" + reviewStampOf(review ?? null);
  return (
    <>
      <Head title={saved.title}>
        <a className="btn secondary" href="#review">
          Review
        </a>
        {all}
      </Head>
      <Banner result={taskResult(tries)} />
      {(checking || reviewing) && (
        <Watch id={id} stamp={stamp} quick={reviewing} />
      )}
      <div className={"ai-columns" + (tries.length ? " task-graded" : "")}>
        <TaskForm
          submission={crypto.randomUUID()}
          saved={saved}
          member={member}
          price={checkPrice(keys, saved.files)}
          state={checking ? "testing" : state}
        />
        <div className="ai-tries">
          {checking && member && (
            <ActionButton id={id} operation="stop" pending="Stopping…">
              <Square aria-hidden />
              Stop
            </ActionButton>
          )}
          {!checking && member && state === "passed" && keys.length > 0 && (
            <LetAiTry task={saved} keys={keys} again={attempts.length > 0} />
          )}
          {[attempts, gradings].map((list) =>
            list.map((t, i) => {
              const before = list
                .slice(0, i)
                .filter((x) => x.model === t.model);
              return <Graded key={t.id} t={t} n={before.length + 1} />;
            }),
          )}
          {!tries.length && <Steps provider={keys[0]} spent={spent} />}
        </div>
      </div>
      <Review
        task={saved}
        member={member}
        review={review}
        old={!!review && review.number !== last!.number}
      />
      {member && (
        <Delete id={id} what="task">
          Its text, files, grades and reviewed versions are deleted for good.
        </Delete>
      )}
    </>
  );
}

// The next step, once the golden answer has passed.
function LetAiTry({
  task,
  keys,
  again,
}: {
  task: TaskText & { id: string; files: FileInfo[] };
  keys: AiProvider[];
  again: boolean;
}) {
  const [first] = keys;
  const next = tryOrder.find((p) => p !== first)!;
  const files = inputFiles(task.files).length > 0;
  return (
    <section className="panel ai-card">
      <h2>Can AI do this task?</h2>
      <p>
        {aiModels[first].name} gets only the task
        {files && " and its input files"}, and your rubric grades the answer it
        writes. If it gets full marks, {aiModels[next].name} tries too
        {!keys.includes(next) && `, if you add ${aKey(next)}`}. A lost point is
        one observation, so let it try again before you call the task hard.
        {task.files.some((f) => f.golden) &&
          " AI can only answer with text for now, so it always loses a line about the file itself, such as its name."}
      </p>
      {keys.map((p) => (
        <p key={p}>
          {aiModels[p].name}: usually about{" "}
          {formatCost(typicalAttemptUsd(p, task.files))}, rarely more than{" "}
          {formatCost(attemptRequest(p, task).mostUsd)}.
        </p>
      ))}
      <ActionButton
        id={task.id}
        operation="again"
        pending="Starting…"
        className=""
      >
        <Swords aria-hidden />
        {again ? "Let AI try again" : "Let AI try it"}
      </ActionButton>
    </section>
  );
}

// A grading of the golden answer, or a model's own answer with its grades.
function Graded({ t, n }: { t: TryView; n: number }) {
  const full = t.verdict === "solved";
  const { grades = [], answer = t.attempt ? t.reply : null } = (
    full || t.verdict === "wrong" ? JSON.parse(t.reply!) : {}
  ) as { grades?: Grade[]; answer?: string };
  const lost = grades.filter(isLost);
  return (
    <TryPanel
      t={t}
      title={
        <>
          {t.attempt ? modelName(t) + "’s answer" : "Your answer"}
          <small>
            {t.attempt ? "try " + n : `grading ${n} by ${modelName(t)}`}
          </small>
        </>
      }
      state={
        t.status !== "done"
          ? status(t)
          : grades.length
            ? [
                full ? "Full marks" : t.final + " points",
                // Lost points are good news only for an attempt.
                full !== t.attempt ? "good" : full ? "" : "warn",
              ]
            : ["No grade", "warn"]
      }
      minutes={(t.attempt ? tryLimits : groupLimits).timeoutMs / 60_000}
      result={
        <>
          {t.status === "waiting" && (
            <p>It runs only if {aiModels[tryOrder[0]].name} gets full marks.</p>
          )}
          {lost.length > 0 && <Lines grades={lost} />}
        </>
      }
    >
      {grades.length > 0 && (
        <details>
          <summary>Show all {grades.length} lines</summary>
          <Lines grades={grades} />
        </details>
      )}
      {answer && <Reply text={answer} what="answer" />}
    </TryPanel>
  );
}

const Lines = ({ grades }: { grades: Grade[] }) => (
  <ul className="task-lines">
    {grades.map((g, i) => (
      <li key={i}>
        {isLost(g) ? (
          <X role="img" aria-label="Lost" className="worse" />
        ) : (
          <Check role="img" aria-label="Right" className="better" />
        )}
        <div>
          <b>{points(g.points)}</b> {g.text}
          <small>{g.reason}</small>
        </div>
      </li>
    ))}
  </ul>
);
