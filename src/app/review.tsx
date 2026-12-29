// The free review of a task: the report on one version of it, and the form that
// starts the next one. tasks.tsx shows it below the task.
import type { ReactNode } from "react";
import {
  Check,
  CircleDashed,
  CircleHelp,
  LoaderCircle,
  UserCheck,
  X,
} from "lucide-react";
import { day } from "./ai-tests";
import { WorkspaceLink as Link } from "./navigation";
import { AcceptForm, ReviewForm } from "./review-forms";
import type { ReviewView } from "@/lib/db/reviews";
import { fileSize, type FileInfo } from "@/lib/files";
import {
  canAccept,
  conclude,
  ruleSets,
  stateOf,
  states,
  type Finding,
  type Part,
  type State,
} from "@/lib/review";
import { points, readRubric, type TaskText } from "@/lib/task";

type Task = TaskText & { id: string; changedAt: string; files: FileInfo[] };
// Worst first, as they are listed.
const order = Object.keys(states) as State[];
const looks: Record<State, [icon: typeof Check, tone: string]> = {
  checking: [LoaderCircle, "busy"],
  fail: [X, "bad"],
  untested: [CircleDashed, ""],
  review: [CircleHelp, "warn"],
  accepted: [UserCheck, ""],
  pass: [Check, "good"],
};
const Mark = ({ state }: { state: State }) => {
  const [Icon, tone] = looks[state];
  return (
    <Icon
      role="img"
      aria-label={states[state]}
      className={"review-mark " + tone + (tone === "busy" ? " ai-spin" : "")}
    />
  );
};
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
// "1 failed, 2 to review.": what a conclusion is made of.
const counted: Record<State, string> = {
  ...{ checking: "still checking", fail: "failed", untested: "untested" },
  ...{ review: "to review", accepted: "accepted by you", pass: "passed" },
};
const counts = (findings: Finding[]) =>
  order
    .map((s) => [findings.filter((f) => stateOf(f) === s).length, s] as const)
    .filter(([n]) => n)
    .map(([n, s]) => `${n} ${counted[s]}`)
    .join(", ") + ".";
// What the check of a line with minus points says about its mistake.
const mistake: { [state: string]: string } = {
  ...{ pass: ", so this mistake isn’t there", fail: ", so it is there" },
};

export function Review({
  task,
  member,
  review,
  old,
}: {
  task: Task;
  member: boolean;
  // Undefined until its database update is applied, null before the first one.
  review: ReviewView | null | undefined;
  // An earlier version was asked for.
  old: boolean;
}) {
  const changed =
    !!review &&
    !old &&
    (review.seen !== task.changedAt || review.sector !== task.sector);
  const form = member && review !== undefined && !old && (
    <ReviewForm {...choices(task, review)} />
  );
  return (
    <section id="review" className="review" aria-labelledby="review-title">
      <div className="key-title">
        <h2 id="review-title">Review</h2>
        {review && (
          <small>
            Version {review.number}, saved {day(review.createdAt)}
          </small>
        )}
      </div>
      {review === undefined ? (
        <p>
          This part isn’t ready yet: its database update hasn’t been applied.
          Everything above works without it.
        </p>
      ) : !review ? (
        <>
          <p>
            A free check before you pay for one by AI. WorkBench keeps a copy of
            this version that never changes, looks at what a program can judge,
            and says plainly what it can’t.
          </p>
          {form || <p>This task hasn’t been reviewed yet.</p>}
        </>
      ) : (
        <>
          {old && (
            <Note>
              This is an earlier version of the task.{" "}
              <Link href={`/tasks/${task.id}#review`}>
                Go to the last report
              </Link>
            </Note>
          )}
          {changed && (
            <Note>
              You changed the task after this review. The report is still about
              version {review.number} as it was. Review the task again to check
              your changes.
            </Note>
          )}
          <Report task={task} review={review} decide={member && !old} />
          {form && (
            <details
              open={changed || review.status === "failed"}
              className="review-group"
            >
              <summary>Review it again</summary>
              {form}
            </details>
          )}
        </>
      )}
    </section>
  );
}
const Note = ({ children }: { children: ReactNode }) => (
  <p className="review-note">{children}</p>
);

// What the form starts with: the choices of the last review, for the files and
// rubric lines that are still there.
function choices(task: Task, review: ReviewView | null) {
  const last = review?.spec;
  const before = new Map(
    readRubric(review?.rubric ?? "").lines.map((l, i) => [
      l.text,
      last?.proof[i],
    ]),
  );
  return {
    ...{ id: task.id, seen: task.changedAt, files: task.files },
    lines: readRubric(task.rubric).lines.map(({ text }) => ({
      ...{ text, rule: before.get(text) ?? "" },
    })),
    start: last ?? {
      ...{ deliverable: "", rules: "", roles: {}, directions: [] },
      repair: false,
    },
    sets: ruleSets.map(({ id, name, about, slots, rules }) => ({
      ...{ id, name, about, slots, rules },
    })),
    again: !!review,
  };
}

function Report({
  task,
  review,
  decide,
}: {
  task: Task;
  review: ReviewView;
  decide: boolean;
}) {
  const { findings, versions, spec } = review;
  const has = (execution: Finding["execution"]) =>
    findings.filter((f) => f.execution === execution).length;
  const waiting = has("waiting");
  const ran = has("done");
  const of = (...parts: Part[]) =>
    findings.filter((f) => parts.includes(f.part));
  const ready = conclude(of("ready", "answer"));
  const good = ready === "pass" || ready === "accepted";
  const answer = of("answer");
  const cards: [string, State, string, string][] = [
    [
      "Readiness",
      ready,
      good ? "Ready" : waiting ? states.checking : "Not ready",
      counts(of("ready", "answer")),
    ],
    [
      "Answer correctness",
      conclude(answer),
      "",
      answer.length
        ? counts(answer)
        : "No rule set was chosen, so nothing worked the answer out again.",
    ],
    ["Similarity", conclude(of("similar")), "", of("similar")[0].reason],
    ["Difficulty for AI", conclude(of("hard")), "", of("hard")[0].reason],
  ];
  return (
    <>
      <p role="status">
        {waiting
          ? `${findings.length - waiting} of ${findings.length} checks are done. The other ${waiting} open your files, which usually takes a few seconds.`
          : `${ran} of ${findings.length} checks ran.${ran < findings.length ? ` Why the other ${findings.length - ran} didn’t is under Untested.` : ""}${has("failed") ? " Some stopped before the end, so review the task again." : ""}`}
      </p>
      <dl className="review-cards">
        {cards.map(([name, state, label, text]) => (
          <div key={name} className="panel">
            <dt>{name}</dt>
            <dd>
              <span className={"ai-state " + looks[state][1]}>
                {label || states[state]}
              </span>
              <p>{text}</p>
            </dd>
          </div>
        ))}
      </dl>
      {order.map((state) => {
        const list = findings.filter((f) => stateOf(f) === state);
        return (
          list.length > 0 && (
            <details
              key={state}
              open={state === "fail" || state === "review"}
              className="review-group"
            >
              <summary>
                {states[state]} ({list.length})
              </summary>
              <ul className="task-lines">
                {list
                  .sort((a, b) => weight(a) - weight(b))
                  .map((f) => (
                    <li key={f.id + f.place}>
                      <Mark state={state} />
                      <Result f={f}>
                        {decide && canAccept(f) && (
                          <AcceptForm
                            {...{ id: task.id, review: review.reviewId }}
                            {...{ rule: f.id, place: f.place }}
                          />
                        )}
                      </Result>
                    </li>
                  ))}
              </ul>
            </details>
          )
        );
      })}
      <details className="review-group">
        <summary>What proves each rubric line</summary>
        <ul className="task-lines">
          {readRubric(review.rubric).lines.map((line, i) => {
            const own = spec.proof[i];
            const f = findings.find((f) => f.id === (own || "R-02"))!;
            return (
              <li key={i}>
                <Mark state={stateOf(f)} />
                <div>
                  {!!line.points && <b>{points(line.points)}</b>} {line.text}
                  <small>
                    {own ? `${f.id} ${f.title}` : "You judge it yourself"}:{" "}
                    {states[stateOf(f)].toLowerCase()}
                    {line.points < 0 && mistake[stateOf(f)]}
                  </small>
                </div>
              </li>
            );
          })}
        </ul>
      </details>
      <details className="review-group">
        <summary>The task as it was reviewed</summary>
        <dl className="review-texts">
          {[
            ["To hand in", spec.deliverable],
            ["Sector", review.sector],
            ["Task", review.prompt],
            ["Golden answer", review.golden],
            ["Rubric", review.rubric],
          ].map(
            ([name, text]) =>
              text && (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd className="reply">{text}</dd>
                </div>
              ),
          )}
        </dl>
        <div className="task-files">
          <ul>
            {review.files.map((f) => (
              <li key={f.name}>
                <a
                  download
                  href={`/api/tasks/${task.id}/file?name=${encodeURIComponent(f.name)}&revision=${review.number}`}
                >
                  {f.name}
                </a>
                <small>
                  {f.golden ? "golden, " : ""}
                  {fileSize(f.size)}
                </small>
              </li>
            ))}
          </ul>
        </div>
      </details>
      {versions.length > 1 && (
        <details className="review-group">
          <summary>All versions ({versions.length})</summary>
          <ul className="review-versions">
            {[...versions]
              .sort((a, b) => b.number - a.number)
              .map((v) => (
                <li key={v.number}>
                  <Link
                    href={`/tasks/${task.id}${v === versions[0] ? "" : `?revision=${v.number}`}#review`}
                    aria-current={v.number === review.number || undefined}
                  >
                    Version {v.number}
                  </Link>
                  <small>
                    {day(v.createdAt)}: {many(v.fails, "failed check")},{" "}
                    {many(v.questions, "open question")}
                  </small>
                </li>
              ))}
          </ul>
        </details>
      )}
    </>
  );
}
const weight = (f: Finding) =>
  ["critical", "major", "minor"].indexOf(f.severity);

// One check: what it found, where, and what to do.
function Result({ f, children }: { f: Finding; children: ReactNode }) {
  const more = f.count - f.examples.length;
  return (
    <div>
      <b>{f.title + (f.place && ": " + f.place)}</b>
      <small>
        {f.id}, version {f.version}, {f.severity}
      </small>
      <p>{f.reason}</p>
      {f.examples.length > 0 && (
        <ul className="review-examples">
          {f.examples.map(([where, expected, found], i) => (
            <li key={i}>
              <span>{where}</span>
              <span>Expected: {expected}</span>
              <span>Found: {found}</span>
            </li>
          ))}
          {more > 0 && <li>And {many(more, "more place")} like these.</li>}
        </ul>
      )}
      {f.suggestion && <p>{f.suggestion}</p>}
      {f.acceptedNote && (
        <p>
          Accepted by you on {day(f.acceptedAt!)}: “{f.acceptedNote}”
        </p>
      )}
      {children}
    </div>
  );
}
