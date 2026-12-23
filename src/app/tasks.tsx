// The Tasks pages (V2.0): the list, a new task, the editor and a task's
// own page, where the expert grades answers in practice mode. Each view
// loads only its own data.
import { notFound } from "next/navigation";
import { ChevronRight, ClipboardCheck, Pencil, Plus } from "lucide-react";
import { WorkspaceLink as Link } from "./navigation";
import { ChecksPanel, TaskEditor } from "./task-editor";
import {
  CopyPrompt,
  DeleteGrade,
  DeleteTask,
  PracticeForm,
} from "./task-practice";
import { db } from "@/lib/db/store";
import {
  MAX_GRADES,
  MAX_TASKS,
  MAX_VERSIONS,
  openTask,
  taskList,
  type OpenTask,
  type TaskRow,
} from "@/lib/db/tasks";
import { emptyTask, percent, points } from "@/lib/task";
import { instantChecks } from "@/lib/task-checks";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const num = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many = one + "s") =>
  num(n) + " " + (n === 1 ? one : many);
// A date and time from the database, the same for every visitor. A
// narrow column breaks it only between the date and the time.
function utc(iso: string) {
  const date = new Date(iso);
  const part = (style: Intl.DateTimeFormatOptions) =>
    date
      .toLocaleString("en-US", { ...style, timeZone: "UTC" })
      .replaceAll(" ", "\u00a0");
  return `${part({ dateStyle: "medium" })}, ${part({ timeStyle: "short" })}\u00a0UTC`;
}
const checks = (blocking: number, warnings: number) =>
  [blocking && blocking + " to fix", warnings && plural(warnings, "warning")]
    .filter(Boolean)
    .join(" · ") || "Ready";
const untitled = (title: string) => title || "Untitled task";
// A version number in the address: 1 or more, written plainly, or 0 when
// there is none. Anything else is not a page.
function version(raw?: string) {
  if (raw === undefined) return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== raw) notFound();
  return n;
}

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
    <ClipboardCheck aria-hidden size={22} />
    <p>
      Write a task from your own work, with a rubric that says what a perfect
      answer does. Then give it to a model and grade the answer, to see whether
      your task beats it.
    </p>
  </div>
);
const newTask = (
  <Link className="btn" href="/tasks/new">
    <Plus aria-hidden />
    New task
  </Link>
);

export async function Tasks({
  owner,
  member,
  id,
  extra,
  q,
}: {
  owner: string;
  // Members write tasks and grades. Read-only accounts only open them.
  member: boolean;
  id?: string;
  extra?: string;
  q: { v?: string; from?: string; saved?: string };
}) {
  // Tasks live in the database, so local mode has none.
  if (!db || owner === "local") {
    if (id) notFound();
    return (
      <>
        <Head title="Tasks" />
        {intro}
        <p>Tasks require a signed-in account.</p>
      </>
    );
  }
  if (!id) return <List rows={await taskList(db, owner)} member={member} />;
  if (id === "new") {
    if (!member || extra) notFound();
    const count = (await taskList(db, owner)).length;
    return (
      <>
        <Head title="New task" />
        {count >= MAX_TASKS ? (
          <p>
            You have {MAX_TASKS} tasks, the most an account can keep. Delete one
            to add another.
          </p>
        ) : (
          <TaskEditor base={0} initial={emptyTask()} />
        )}
      </>
    );
  }
  if (!UUID.test(id) || (extra && extra !== "edit")) notFound();
  if (extra) {
    if (!member) notFound();
    const from = version(q.from);
    const task = await openTask(db, owner, id, from);
    if (!task?.version) notFound();
    const saved = Number(q.saved);
    return (
      <>
        <Head title={untitled(task.title)}>
          <Link className="btn secondary" href={"/tasks/" + id}>
            View task
          </Link>
        </Head>
        <TaskEditor
          id={id}
          base={task.head}
          initial={task.version.content}
          // Only right after the first save: a later reload shows the
          // version the task is on.
          saved={!from && saved === task.head ? saved : undefined}
          from={from && from !== task.head ? from : undefined}
        />
      </>
    );
  }
  const task = await openTask(db, owner, id, version(q.v));
  if (!task?.version) notFound();
  return <Overview task={task} member={member} />;
}

function List({ rows, member }: { rows: TaskRow[]; member: boolean }) {
  return (
    <>
      <Head title="Tasks">{member && rows.length < MAX_TASKS && newTask}</Head>
      {intro}
      {!rows.length ? (
        <div className="empty-state">
          <b>No tasks yet</b>
          <p>
            A task is one request from your field, written the way a colleague
            would ask for it, with every fact the answer needs.
          </p>
          {member && newTask}
        </div>
      ) : (
        <>
          <div className="panel overflow-auto task-list">
            <table>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Version</th>
                  <th>Checks</th>
                  <th>Practice</th>
                  <th>Saved</th>
                  <th>
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Link className="accent" href={"/tasks/" + t.id}>
                        {untitled(t.title)}
                      </Link>
                    </td>
                    <td>{num(t.head)}</td>
                    <td>{checks(t.blocking, t.warnings)}</td>
                    <td>
                      {t.answers
                        ? `Beat ${num(t.beaten)} of ${plural(t.answers, "answer")}`
                        : "Not tried"}
                    </td>
                    <td>{utc(t.updatedAt)}</td>
                    <td>
                      <Link
                        aria-label={"Open " + untitled(t.title)}
                        href={"/tasks/" + t.id}
                      >
                        <ChevronRight />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3">
            {num(rows.length)} of {MAX_TASKS} tasks
            {rows.length >= MAX_TASKS && ". Delete one to add another."}
          </p>
        </>
      )}
    </>
  );
}

function Overview({ task, member }: { task: OpenTask; member: boolean }) {
  const { id, head, grades } = task;
  const { number, content: c, createdAt } = task.version!;
  const newest = number === head;
  const models = grades.filter((g) => g.source === "model");
  const beaten = models.filter((g) => !g.solved).length;
  const total = c.criteria.reduce((sum, x) => sum + Math.max(x.weight, 0), 0);
  const occupation =
    c.occupationTitle && c.occupation
      ? `${c.occupationTitle} (${c.occupation})`
      : c.occupationTitle || c.occupation;
  // Criteria by number, as the checks and the practice form count them.
  const numbers = (pick: (x: (typeof c.criteria)[number]) => boolean) =>
    c.criteria.flatMap((x, i) => (pick(x) ? [i + 1] : []));
  return (
    <>
      <Head title={untitled(task.title)}>
        {member && (
          <Link className="btn" href={`/tasks/${id}/edit`}>
            <Pencil aria-hidden />
            Edit
          </Link>
        )}
      </Head>
      <p className="task-meta">
        {[
          `Version ${number}`,
          c.sector,
          occupation,
          c.effort && plural(c.effort, "hour"),
          "Saved " + utc(createdAt),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {!newest && (
        <div className="panel info" role="note">
          <p>
            This is version {number}. The newest is version {head}.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link className="btn secondary" href={"/tasks/" + id}>
              Open the newest
            </Link>
            {member && (
              <Link
                className="btn secondary"
                href={`/tasks/${id}/edit?from=${number}`}
              >
                Edit from this version
              </Link>
            )}
          </div>
        </div>
      )}
      <div className="task-layout">
        <div className="task-main">
          {member &&
            newest &&
            (total && grades.length < MAX_GRADES ? (
              <PracticeForm
                key={number}
                task={id}
                number={number}
                prompt={c.prompt}
                golden={c.golden}
                criteria={c.criteria}
              />
            ) : (
              <section className="panel task-practice">
                <h2>Practice</h2>
                <p>
                  {total
                    ? `This version keeps ${MAX_GRADES} grades, the most it can. Delete one to grade another answer.`
                    : "Add criteria to the rubric, then grade an answer here."}
                </p>
              </section>
            ))}
          <section aria-labelledby="grades-title">
            <h2 id="grades-title">Grades</h2>
            {models.length > 0 && (
              <p className="mb-3">
                Your task beat {num(beaten)} of{" "}
                {plural(models.length, "model answer")} on this version.
              </p>
            )}
            {grades.length ? (
              <div className="panel overflow-auto task-grades">
                <table>
                  <thead>
                    <tr>
                      <th>Answer</th>
                      <th>Score</th>
                      <th>Result</th>
                      <th>Missed</th>
                      <th>Graded</th>
                      {member && (
                        <th>
                          <span className="sr-only">Delete</span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {grades.map((g) => {
                      const missed = numbers(
                        (x) => x.weight > 0 && !g.ticks[x.id],
                      );
                      const made = numbers(
                        (x) => x.weight < 0 && g.ticks[x.id] === true,
                      );
                      const golden = g.source === "golden";
                      return (
                        <tr key={g.id}>
                          <td>
                            <b>{g.label}</b>
                            {g.preview && <small>{g.preview}</small>}
                          </td>
                          <td>{percent(g.score)}</td>
                          <td>
                            {golden ? (
                              g.solved ? (
                                <span className="good">
                                  Meets every criterion
                                </span>
                              ) : (
                                <span className="warn">
                                  Misses{" "}
                                  {plural(
                                    missed.length + made.length,
                                    "criterion",
                                    "criteria",
                                  )}
                                </span>
                              )
                            ) : g.solved ? (
                              "Solved"
                            ) : (
                              "Not solved"
                            )}
                          </td>
                          <td>
                            {[
                              missed.length && "Missed " + missed.join(", "),
                              made.length && "Mistakes " + made.join(", "),
                            ]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </td>
                          <td>{utc(g.createdAt)}</td>
                          {member && (
                            <td>
                              <DeleteGrade id={g.id} task={id} />
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>
                {member && newest
                  ? "No grades yet. Grade a model's answer above."
                  : "No grades on this version."}
              </p>
            )}
          </section>
          <section
            className="panel task-section"
            aria-labelledby="prompt-title"
          >
            <div className="task-title-row">
              <h2 id="prompt-title">Prompt</h2>
              {c.prompt && (
                <CopyPrompt text={c.prompt} target="task-prompt-text" />
              )}
            </div>
            <pre id="task-prompt-text" className="task-text">
              {c.prompt || "No prompt yet."}
            </pre>
            {c.asks.length > 0 && (
              <>
                <h3>What it asks for</h3>
                <ol className="task-numbered">
                  {c.asks.map((a) => (
                    <li key={a.id}>{a.text}</li>
                  ))}
                </ol>
              </>
            )}
            <details>
              <summary>Golden answer</summary>
              <pre className="task-text">
                {c.golden || "No golden answer yet."}
              </pre>
            </details>
          </section>
          <section aria-labelledby="rubric-title">
            <h2 id="rubric-title">Rubric</h2>
            <p className="mb-3">
              {plural(c.criteria.length, "criterion", "criteria")} ·{" "}
              {plural(total, "point")}
            </p>
            {c.criteria.length > 0 && (
              <div className="panel overflow-auto task-rubric">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Criterion</th>
                      <th>Points</th>
                      <th>Type</th>
                      <th>Checks</th>
                      {models.length > 0 && <th>Model answers</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {c.criteria.map((x, i) => {
                      const ask = c.asks.findIndex((a) => a.id === x.ask);
                      const hits = models.filter((g) => g.ticks[x.id]).length;
                      return (
                        <tr key={x.id}>
                          <td>{i + 1}</td>
                          <td>{x.text || "—"}</td>
                          <td>{points(x.weight)}</td>
                          <td>
                            {x.kind === "objective"
                              ? "Objective"
                              : "Subjective"}{" "}
                            · {x.aspect === "content" ? "Content" : "Style"}
                          </td>
                          <td>{ask < 0 ? "General" : `Ask ${ask + 1}`}</td>
                          {models.length > 0 && (
                            <td>
                              {x.weight > 0 ? "Met by " : "Made by "}
                              {num(hits)} of {num(models.length)}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section aria-labelledby="versions-title">
            <h2 id="versions-title">Versions</h2>
            <div className="panel overflow-auto">
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Checks</th>
                    <th>Grades</th>
                    <th>Saved</th>
                  </tr>
                </thead>
                <tbody>
                  {task.versions.map((x) => {
                    const label =
                      `Version ${x.number}` +
                      (x.number === head ? " · newest" : "");
                    return (
                      <tr key={x.number}>
                        <td>
                          {x.number === number ? (
                            <b aria-current="page">{label}</b>
                          ) : (
                            <Link
                              className="accent"
                              href={
                                `/tasks/${id}` +
                                (x.number === head ? "" : `?v=${x.number}`)
                              }
                            >
                              {label}
                            </Link>
                          )}
                        </td>
                        <td>{checks(x.blocking, x.warnings)}</td>
                        <td>{num(x.grades)}</td>
                        <td>{utc(x.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-3">
              A task keeps up to {MAX_VERSIONS} versions. When a save would make
              more, the oldest version without grades is removed.
            </p>
          </section>
          {member && <DeleteTask id={id} />}
        </div>
        <aside className="task-side">
          <ChecksPanel report={instantChecks(c)} />
        </aside>
      </div>
    </>
  );
}
