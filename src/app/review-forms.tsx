"use client";
import { useActionState, useEffect, useRef, useState } from "react";
import { unstable_rethrow } from "next/navigation";
import { ClipboardCheck } from "lucide-react";
import { acceptFinding, reviewTask } from "./ai-test-actions";
import { keepFields } from "./connections";
import { MAX_DELIVERABLE, MAX_NOTE } from "@/lib/limits";
import type { Rule, Spec } from "@/lib/review";

// A lost connection keeps the form as it is, instead of showing an error page.
const safely =
  (run: typeof reviewTask) => async (last: string, form: FormData) => {
    try {
      return await run(last, form);
    } catch (error) {
      unstable_rethrow(error);
      return "Could not send this. Check your connection, then try again.";
    }
  };
const review = safely(reviewTask);
const accept = safely(acceptFinding);

export function ReviewForm({
  id,
  seen,
  files,
  lines,
  start,
  sets,
  again,
}: {
  id: string;
  // The saved text that this form belongs to.
  seen: string;
  files: { name: string; golden: boolean }[];
  // The rubric's lines, each with the rule that proves it.
  lines: { text: string; rule: string }[];
  // The choices of the last review.
  start: Omit<Spec, "proof">;
  // Only what the form shows of a rule set. The checks stay on the server.
  sets: {
    id: string;
    name: string;
    about: string;
    slots: { id: string; name: string; golden: boolean }[];
    rules: Pick<Rule, "id" | "title">[];
  }[];
  again: boolean;
}) {
  const [problem, action, busy] = useActionState(review, "");
  // Asked for a review while the task above had changes.
  const [unsaved, setUnsaved] = useState(false);
  const [rules, setRules] = useState(start.rules);
  const set = sets.find((s) => s.id === rules);
  // The report is above the button.
  const sent = useRef(false);
  useEffect(() => {
    if (busy || !sent.current) return;
    sent.current = false;
    if (!problem) document.getElementById("review")?.scrollIntoView();
  }, [busy, problem]);
  return (
    <form
      action={action}
      onSubmit={(e) => {
        // The other form on this page has the task's text.
        const wait = !!document.querySelector("[data-unsaved]");
        setUnsaved(wait);
        if (wait) return e.preventDefault();
        sent.current = true;
        keepFields(action)(e);
      }}
      className="panel form ai-form review-form"
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="seen" value={seen} />
      <label>
        What has to be handed in?
        <input
          name="deliverable"
          required
          maxLength={MAX_DELIVERABLE}
          defaultValue={start.deliverable}
          placeholder="An Excel workbook with one row for each order"
        />
      </label>
      <div>
        <label>
          Rule set (optional)
          <select
            name="rules"
            value={rules}
            onChange={(e) => setRules(e.target.value)}
          >
            <option value="">None</option>
            {sets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <p className="mt-2">
          {set?.about ??
            "Works the answer out again from your input files, for one kind of task. Leave it at None if yours isn’t in the list."}
        </p>
      </div>
      {set && (
        <>
          <fieldset className="review-choices">
            <legend>What each file is</legend>
            {files.map((f) => (
              <label key={f.name}>
                <span>{f.name}</span>
                <select
                  name={"role:" + f.name}
                  defaultValue={start.roles[f.name] ?? ""}
                >
                  <option value="">Not used</option>
                  {set.slots
                    .filter((s) => s.golden === f.golden)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </label>
            ))}
            {!files.length && (
              <p>Add the files to the task and save it first.</p>
            )}
          </fieldset>
          <label>
            Where may units move from and to?
            <textarea
              name="directions"
              rows={2}
              required
              defaultValue={start.directions
                .map((d) => d.join(" > "))
                .join("\n")}
              placeholder="RESERVE > SHELF"
            />
          </label>
          <label className="choice">
            <input
              type="checkbox"
              name="repair"
              defaultChecked={start.repair}
            />
            <span>
              The task asks the workbook to pair records again by itself when a
              receipt changes
            </span>
          </label>
          <fieldset className="review-choices">
            <legend>Which check proves each rubric line?</legend>
            {lines.map((line, i) => (
              <label key={i + line.text}>
                <span>{line.text}</span>
                <select name="proof" defaultValue={line.rule}>
                  <option value="">I judge it myself</option>
                  {set.rules.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.id} {r.title}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
        </>
      )}
      {(unsaved || problem) && !busy && (
        <strong role="alert" className={unsaved ? "review-unsaved" : undefined}>
          {unsaved
            ? "You changed the task above. Save it first, so the review is about the new text."
            : problem}
        </strong>
      )}
      <div className="ai-buttons">
        <button disabled={busy}>
          <ClipboardCheck aria-hidden />
          {busy ? "Starting…" : again ? "Review it again" : "Review task"}
        </button>
        <small>Free. Nothing is sent to an AI.</small>
      </div>
    </form>
  );
}

// The reason why an open question is fine. The result itself stays.
export function AcceptForm(at: {
  id: string;
  review: string;
  rule: string;
  place: string;
}) {
  const [problem, action, busy] = useActionState(accept, "");
  return (
    <details className="review-accept">
      <summary>This is fine as it is</summary>
      <form action={action} onSubmit={keepFields(action)}>
        {Object.entries(at).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <label>
          Why?
          <textarea name="note" required rows={2} maxLength={MAX_NOTE} />
        </label>
        <button className="secondary" disabled={busy}>
          {busy ? "Saving…" : "Accept with this reason"}
        </button>
        {problem && !busy && <strong role="alert">{problem}</strong>}
      </form>
    </details>
  );
}
