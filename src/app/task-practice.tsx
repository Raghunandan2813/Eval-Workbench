"use client";
import { startTransition, useActionState, useEffect, useState } from "react";
import { Check, Copy, Trash2 } from "lucide-react";
import {
  gradeAnswer,
  removeGrade,
  removeTask,
  type TaskResult,
} from "./task-actions";
import {
  LIMITS,
  percent,
  points,
  scoreTicks,
  type Criterion,
} from "@/lib/task";

const empty: TaskResult = { ok: false, message: "" };
function Outcome({
  busy,
  result,
  pending,
}: {
  busy: boolean;
  result: TaskResult;
  pending: string;
}) {
  if (busy) return <p role="status">{pending}</p>;
  if (!result.message) return null;
  return result.ok ? (
    <p role="status">{result.message}</p>
  ) : (
    <strong role="alert">{result.message}</strong>
  );
}

// Copies the prompt. Where the browser doesn't allow copying, such as on
// a plain http address, it selects the prompt on the page instead.
export function CopyPrompt({ text, target }: { text: string; target: string }) {
  const [state, setState] = useState<"" | "copied" | "select">("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      const node = document.getElementById(target);
      if (node) {
        node.scrollIntoView({ block: "center" });
        getSelection()?.selectAllChildren(node);
      }
      setState("select");
    }
  }
  return (
    <button type="button" className="secondary copy" onClick={copy}>
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span aria-live="polite">
        {state === "copied"
          ? "Copied"
          : state === "select"
            ? "Selected. Copy it now"
            : "Copy the prompt"}
      </span>
    </button>
  );
}

// Practice mode: the expert gives the prompt to a model in its own app,
// pastes the answer here and ticks the rubric. The server works out the
// score again from the ticks, so it never trusts the one shown here. The
// task page shows this only when the rubric has a positive criterion and
// the version has room for another grade.
export function PracticeForm({
  task,
  number,
  prompt,
  golden,
  criteria,
}: {
  task: string;
  number: number;
  prompt: string;
  golden: string;
  criteria: Criterion[];
}) {
  const [source, setSource] = useState<"model" | "golden">("model");
  const [label, setLabel] = useState("");
  const [answer, setAnswer] = useState("");
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [result, dispatch, busy] = useActionState(gradeAnswer, empty);
  // A saved grade clears the form for the next answer.
  useEffect(() => {
    if (!result.ok) return;
    setLabel("");
    setAnswer("");
    setTicks({});
  }, [result]);
  const positives = criteria.filter((c) => c.weight > 0);
  const negatives = criteria.filter((c) => c.weight < 0);
  const { score, solved } = scoreTicks(criteria, ticks);
  const sum = (list: Criterion[]) =>
    list.reduce((total, c) => total + Math.abs(c.weight), 0);
  const met = sum(positives.filter((c) => ticks[c.id]));
  const lost = sum(negatives.filter((c) => ticks[c.id]));
  const isGolden = source === "golden";
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData();
    data.set("task", task);
    data.set("number", String(number));
    data.set("source", source);
    data.set("label", label);
    data.set("answer", answer);
    data.set(
      "ticks",
      JSON.stringify(
        Object.fromEntries(criteria.map((c) => [c.id, ticks[c.id] === true])),
      ),
    );
    startTransition(() => dispatch(data));
  }
  const list = (items: Criterion[]) =>
    items.map((c) => (
      <label className="choice" key={c.id}>
        <input
          type="checkbox"
          checked={ticks[c.id] === true}
          onChange={(e) =>
            setTicks((t) => ({ ...t, [c.id]: e.target.checked }))
          }
        />
        <span>
          <b>
            {criteria.indexOf(c) + 1}. {points(c.weight)}
          </b>{" "}
          {c.text}
        </span>
      </label>
    ));
  return (
    <section className="panel task-practice" aria-labelledby="practice">
      <h2 id="practice">Practice</h2>
      <form onSubmit={submit}>
        <ol className="task-steps">
          <li>
            <div>
              <p>
                Paste the prompt into a new chat in the app you want to test,
                such as ChatGPT, Claude or Gemini.
              </p>
              <CopyPrompt text={prompt} target="task-prompt-text" />
            </div>
          </li>
          <li>
            <div>
              <fieldset className="task-choices">
                <legend className="sr-only">The answer to grade</legend>
                <label className="choice">
                  <input
                    type="radio"
                    name="source"
                    checked={!isGolden}
                    onChange={() => setSource("model")}
                  />
                  <span>A model&apos;s answer</span>
                </label>
                <label className="choice">
                  <input
                    type="radio"
                    name="source"
                    checked={isGolden}
                    disabled={!golden}
                    onChange={() => setSource("golden")}
                  />
                  <span>My golden answer, to check the rubric</span>
                </label>
              </fieldset>
              {isGolden ? (
                <pre className="task-text">{golden}</pre>
              ) : (
                <>
                  <label>
                    Model and app
                    <input
                      value={label}
                      required
                      maxLength={LIMITS.label}
                      placeholder="GPT-6.2 Sol in ChatGPT"
                      onChange={(e) => setLabel(e.target.value)}
                    />
                  </label>
                  <label>
                    Its answer
                    <textarea
                      rows={8}
                      value={answer}
                      required
                      maxLength={LIMITS.answer}
                      onChange={(e) => setAnswer(e.target.value)}
                    />
                  </label>
                </>
              )}
            </div>
          </li>
          <li>
            <div>
              <p>
                Tick each criterion the answer meets, and each mistake it makes.
              </p>
              <fieldset className="columns task-ticks">
                <legend>What it got right</legend>
                {list(positives)}
              </fieldset>
              {negatives.length > 0 && (
                <fieldset className="columns task-ticks">
                  <legend>Mistakes it made</legend>
                  {list(negatives)}
                </fieldset>
              )}
            </div>
          </li>
        </ol>
        <div className="task-score">
          <output>
            <b>{percent(score)}</b> · {met} of {sum(positives)} points
            {lost > 0 && ` · −${lost} for mistakes`} ·{" "}
            {solved ? "Solved" : "Not solved"}
          </output>
          <button disabled={busy}>{busy ? "Saving…" : "Save grade"}</button>
        </div>
      </form>
      <Outcome busy={false} result={result} pending="" />
    </section>
  );
}

export function DeleteGrade({ id, task }: { id: string; task: string }) {
  const [result, dispatch, busy] = useActionState(removeGrade, empty);
  return (
    <form
      className="task-delete"
      onSubmit={(e) => {
        e.preventDefault();
        if (!confirm("Delete this grade?")) return;
        const data = new FormData(e.currentTarget);
        startTransition(() => dispatch(data));
      }}
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="task" value={task} />
      <button
        className="icon-button"
        disabled={busy}
        aria-label="Delete this grade"
        title="Delete this grade"
      >
        <Trash2 aria-hidden />
      </button>
      {!result.ok && <strong role="alert">{result.message}</strong>}
    </form>
  );
}

export function DeleteTask({ id }: { id: string }) {
  const [result, action, busy] = useActionState(removeTask, empty);
  return (
    <section className="panel key-card">
      <details>
        <summary>Delete task</summary>
        <form action={action}>
          <input type="hidden" name="id" value={id} />
          <p>
            Every version of this task and every grade is deleted. This
            can&apos;t be undone.
          </p>
          <button className="secondary" disabled={busy}>
            Confirm delete
          </button>
        </form>
      </details>
      <Outcome busy={busy} result={result} pending="Deleting…" />
    </section>
  );
}
