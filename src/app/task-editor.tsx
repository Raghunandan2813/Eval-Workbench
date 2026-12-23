"use client";
import {
  startTransition,
  useActionState,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CircleAlert,
  CircleCheck,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { saveTaskAction, type TaskResult } from "./task-actions";
import {
  LIMITS,
  RULES,
  SECTORS,
  WEIGHTS,
  emptyTask,
  newId,
  normalize,
  occupationGroup,
  overLimit,
  parseCriteria,
  points,
  type Criterion,
  type TaskContent,
} from "@/lib/task";
import { instantChecks, paragraphs, type Report } from "@/lib/task-checks";

const num = (n: number) => n.toLocaleString("en-US");

// The checks beside the editor, and on a task's page. In the editor each
// place an issue names is a button that opens that field.
export function ChecksPanel({
  report,
  onPick,
}: {
  report: Report;
  onPick?: (field?: string) => void;
}) {
  const icons = {
    pass: [CircleCheck, "good", "Passed"],
    warn: [TriangleAlert, "warn", "Worth a look"],
    block: [CircleAlert, "bad", "To fix"],
  } as const;
  const { blocking, warnings } = report;
  return (
    <section className="panel task-checks" aria-labelledby="checks-title">
      <h2 id="checks-title">Instant checks</h2>
      <p>
        {blocking ? num(blocking) + " to fix" : "Nothing to fix"}
        {warnings
          ? ` · ${num(warnings)} ${warnings === 1 ? "warning" : "warnings"}`
          : ""}
      </p>
      <ol>
        {report.checks.map((check) => {
          const [Icon, tone, label] = icons[check.status];
          return (
            <li key={check.id}>
              <div className="task-check">
                <Icon className={tone} aria-hidden />
                <span className="sr-only">{label}: </span>
                <b>
                  {check.id} · {check.name}
                </b>
                {check.score !== undefined && check.score > 0 && (
                  <small title="0 is best">Score {check.score}</small>
                )}
              </div>
              {check.issues.length > 0 && (
                <ul>
                  {check.issues.slice(0, 20).map((issue, i) => (
                    <li key={i} className={issue.level}>
                      {onPick && issue.field ? (
                        <button
                          type="button"
                          className="link"
                          onClick={() => onPick(issue.field)}
                        >
                          {issue.where}
                        </button>
                      ) : (
                        <b>{issue.where}</b>
                      )}
                      : {issue.text}
                    </li>
                  ))}
                  {check.issues.length > 20 && (
                    <li>
                      And {num(check.issues.length - 20)} more like these.
                    </li>
                  )}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
      {report.shares.length > 0 && (
        <div className="task-shares">
          <h3>Points per ask</h3>
          {report.shares.map((s) => {
            const pct = Math.round(s.share * 100);
            return (
              <div key={s.ask ?? "general"} className="task-share">
                <span>{s.label}</span>
                <span
                  className="task-share-bar"
                  data-low={s.ask && s.share < 0.1 ? "" : undefined}
                >
                  <span style={{ width: pct + "%" }} />
                </span>
                <small>{pct}%</small>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// What the form edits: the lists as plain text, one item per line.
type Draft = Omit<TaskContent, "tasks" | "skills" | "effort"> & {
  tasks: string;
  skills: string;
  effort: string;
};
const toDraft = (t: TaskContent): Draft => ({
  ...t,
  tasks: t.tasks.join("\n"),
  skills: t.skills.join("\n"),
  effort: t.effort ? String(t.effort) : "",
});
const toContent = (d: Draft) =>
  normalize({
    ...d,
    tasks: d.tasks.split("\n"),
    skills: d.skills.split("\n"),
    effort: Number(d.effort) || 0,
  });
const criterion = (weight = 3): Criterion => ({
  id: newId(),
  text: "",
  weight,
  kind: "objective",
  aspect: "content",
  ask: null,
});
const short = (s: string, max = 40) =>
  s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;

// Unsaved changes are copied into this tab's session storage, so the Back
// button, a crash or an expired sign-in never loses typing. The copy goes
// when the changes are saved or the tab is closed.
type Backup = { id: string; base: number; json: string; at: number };
const BACKUP = "workbench-task:";
const NEW = BACKUP + "new";
function readBackup(key: string): Backup | null {
  try {
    const b = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return b &&
      typeof b.id === "string" &&
      typeof b.json === "string" &&
      Number.isSafeInteger(b.base) &&
      Number.isFinite(b.at)
      ? b
      : null;
  } catch {
    return null;
  }
}
// A copy that can't be read as a task is dropped.
function backupContent(json: string) {
  try {
    return normalize({ ...emptyTask(), ...JSON.parse(json) });
  } catch {
    return null;
  }
}

export function TaskEditor({
  id,
  base,
  initial,
  saved,
  from,
}: {
  // Left out for a new task, which makes its own.
  id?: string;
  // The newest version, 0 for a new task.
  base: number;
  initial: TaskContent;
  saved?: number;
  // The old version the form was filled from, to save it as the newest.
  from?: number;
}) {
  const [taskId, setTaskId] = useState(() => id ?? crypto.randomUUID());
  const [draft, setDraft] = useState(() => toDraft(initial));
  const [head, setHead] = useState(base);
  const content = useMemo(() => toContent(draft), [draft]);
  const json = useMemo(() => JSON.stringify(content), [content]);
  // What is saved now, to tell whether there are changes. An old version
  // brought back counts as a change until it is saved.
  const [savedJson, setSavedJson] = useState(() =>
    from ? "" : JSON.stringify(normalize(initial)),
  );
  const sent = useRef("");
  const dirty = json !== savedJson;
  const key = base ? BACKUP + taskId : NEW;
  const [offer, setOffer] = useState<Backup | null>(null);
  const checked = useRef(false);
  useEffect(() => {
    // A new task's copy moves to its own address with the first save.
    if (base && readBackup(NEW)?.id === taskId) sessionStorage.removeItem(NEW);
    const b = readBackup(key);
    if (b && b.base === base && b.json !== savedJson) setOffer(b);
    checked.current = true;
    // Only when the page opens: later changes are this tab's own.
  }, []);
  useEffect(() => {
    if (!checked.current || offer) return;
    const timer = setTimeout(() => {
      try {
        if (!dirty) sessionStorage.removeItem(key);
        else
          sessionStorage.setItem(
            key,
            JSON.stringify({ id: taskId, base: head, json, at: Date.now() }),
          );
      } catch {
        // Storage can be full or turned off. Saving still works.
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [json, dirty, head, key, taskId, offer]);
  function restore(b: Backup) {
    const restored = backupContent(b.json);
    if (restored) {
      setDraft(toDraft(restored));
      setTaskId(b.id);
    }
    setOffer(null);
  }
  // The checks run when typing pauses, so typing never waits for them.
  const deferred = useDeferredValue(content);
  const report = useMemo(() => instantChecks(deferred), [deferred]);
  const [result, dispatch, pending] = useActionState(saveTaskAction, {
    ok: !!saved,
    message: saved ? `Saved as version ${saved}.` : "",
  } as TaskResult);
  useEffect(() => {
    if (result.ok && result.number) {
      setHead(result.number);
      setSavedJson(sent.current);
      // An old version saved as the newest: the address drops ?from, so a
      // reload opens the newest version.
      if (from) history.replaceState(null, "", location.pathname);
    }
  }, [result]);
  // The server would refuse these, so the editor names them instead.
  const over = overLimit(content);
  function save(on = head) {
    if (pending) return;
    if (over) return open(over.field);
    sent.current = json;
    const data = new FormData();
    data.set("id", taskId);
    data.set("base", String(on));
    data.set("content", json);
    startTransition(() => dispatch(data));
  }
  const latest = useRef(save);
  latest.current = save;
  // Ctrl+S or Cmd+S saves, as in any editor.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        latest.current();
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  // Ask before leaving with unsaved changes: a reload or a closed tab,
  // and links inside WorkBench, which never reload the page.
  useEffect(() => {
    if (!dirty) return;
    const unload = (e: BeforeUnloadEvent) => e.preventDefault();
    const click = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.("a[href]");
      if (
        !link ||
        e.defaultPrevented ||
        e.button ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        link.getAttribute("target") === "_blank"
      )
        return;
      if (!confirm("Leave this page? Your changes are not saved.")) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    addEventListener("beforeunload", unload);
    addEventListener("click", click, true);
    return () => {
      removeEventListener("beforeunload", unload);
      removeEventListener("click", click, true);
    };
  }, [dirty]);

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setAsk = (i: number, text: string) =>
    setDraft((d) => ({
      ...d,
      asks: d.asks.map((a, k) => (k === i ? { ...a, text } : a)),
    }));
  const setCriterion = (i: number, patch: Partial<Criterion>) =>
    setDraft((d) => ({
      ...d,
      criteria: d.criteria.map((c, k) => (k === i ? { ...c, ...patch } : c)),
    }));
  const room = LIMITS.criteria - draft.criteria.length;
  const [paste, setPaste] = useState("");
  const [pasteNote, setPasteNote] = useState("");
  function addPasted() {
    const found = parseCriteria(paste);
    const added = found.slice(0, room);
    setDraft((d) => ({
      ...d,
      criteria: [
        ...d.criteria,
        ...added.map((x) => ({ ...criterion(x.weight), text: x.text })),
      ],
    }));
    setPaste("");
    setPasteNote(
      added.length < found.length
        ? `Added ${num(added.length)} of ${num(found.length)}: a rubric holds up to ${LIMITS.criteria} criteria.`
        : `Added ${num(added.length)} ${added.length === 1 ? "criterion" : "criteria"}.`,
    );
  }
  function open(field?: string) {
    const el = field && document.getElementById("task-" + field);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.focus({ preventScroll: true });
  }

  const group = occupationGroup(content.occupation);
  const asks = content.asks;
  const positive = content.criteria
    .filter((c) => c.weight > 0)
    .reduce((sum, c) => sum + c.weight, 0);
  const [low, high] = RULES.promptChars;
  const status = pending
    ? "Saving…"
    : result.message && !dirty
      ? result.message
      : dirty
        ? !head
          ? "Not saved yet"
          : from && !savedJson
            ? `Filled from version ${from} · save to make it version ${head + 1}`
            : `Unsaved changes · on version ${head}`
        : head
          ? `Version ${head}`
          : "";
  return (
    <div className="task-layout">
      <form
        className="task-form"
        // A new task's first save opens its own address, which starts a
        // fresh form, so nothing can be typed while it runs.
        inert={pending && !head}
        // The checks and the savebar name every problem, and a draft saves
        // even with some, so the browser's own checks stay out of the way.
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        {offer && (
          <div className="panel task-restore" role="status">
            <p>
              This tab kept changes you didn&apos;t save, from{" "}
              {new Date(offer.at).toLocaleTimeString([], {
                hour: "numeric",
                minute: "2-digit",
              })}
              .
            </p>
            <button type="button" onClick={() => restore(offer)}>
              Restore them
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setOffer(null)}
            >
              Discard
            </button>
          </div>
        )}
        <section className="panel task-section" aria-labelledby="task-about">
          <h2 id="task-about">About the task</h2>
          <label>
            Title
            <input
              id="task-title"
              value={draft.title}
              maxLength={LIMITS.title}
              placeholder="A short name only you and reviewers see"
              onChange={(e) => set({ title: e.target.value })}
            />
          </label>
          <div className="task-row">
            <label>
              Sector
              <select
                id="task-sector"
                value={draft.sector}
                onChange={(e) => set({ sector: e.target.value })}
              >
                <option value="">Choose a sector</option>
                {SECTORS.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Hours an expert would need
              <input
                id="task-effort"
                type="number"
                inputMode="decimal"
                min={0}
                max={LIMITS.effort}
                step={0.5}
                value={draft.effort}
                onChange={(e) => set({ effort: e.target.value })}
              />
            </label>
          </div>
          <div className="task-row">
            <label>
              O*NET-SOC code
              <input
                id="task-occupation"
                value={draft.occupation}
                maxLength={20}
                placeholder="13-2011.00"
                autoComplete="off"
                aria-describedby="task-group"
                onChange={(e) => set({ occupation: e.target.value })}
              />
              <small id="task-group">
                {group ? (
                  "Group: " + group
                ) : (
                  <>
                    Find the code on{" "}
                    <a
                      href="https://www.onetonline.org/find/"
                      target="_blank"
                      rel="noreferrer"
                    >
                      O*NET OnLine
                    </a>
                    .
                  </>
                )}
              </small>
            </label>
            <label>
              Occupation
              <input
                id="task-occupationTitle"
                value={draft.occupationTitle}
                maxLength={LIMITS.occupationTitle}
                placeholder="Accountants and Auditors"
                onChange={(e) => set({ occupationTitle: e.target.value })}
              />
            </label>
          </div>
          <div className="task-row">
            <label>
              Tasks of this occupation the work uses
              <textarea
                id="task-tasks"
                rows={4}
                value={draft.tasks}
                maxLength={LIMITS.line * LIMITS.lines}
                placeholder="One per line, 1 to 10"
                onChange={(e) => set({ tasks: e.target.value })}
              />
            </label>
            <label>
              Skills it needs
              <textarea
                id="task-skills"
                rows={4}
                value={draft.skills}
                maxLength={LIMITS.line * LIMITS.lines}
                placeholder="One per line, 1 to 10"
                onChange={(e) => set({ skills: e.target.value })}
              />
            </label>
          </div>
        </section>

        <section
          className="panel task-section"
          aria-labelledby="task-prompt-title"
        >
          <h2 id="task-prompt-title">Prompt</h2>
          <p>
            Write it as you would to a colleague: the situation, the facts, then
            the one thing you need. Text tasks have no files, so every fact goes
            here.
          </p>
          <label className="sr-only" htmlFor="task-prompt">
            Prompt
          </label>
          <textarea
            id="task-prompt"
            rows={16}
            value={draft.prompt}
            maxLength={LIMITS.prompt}
            onChange={(e) => set({ prompt: e.target.value })}
          />
          <small>
            {num(content.prompt.length)} characters ({num(low)}–{num(high)}) ·{" "}
            {num(content.prompt ? paragraphs(content.prompt).length : 0)}{" "}
            paragraphs
          </small>
          <h3 id="task-asks" tabIndex={-1}>
            What the prompt asks for
          </h3>
          <p>
            One line per request. Each criterion can say which request it
            checks, so you can see that every request is graded.
          </p>
          <ol className="task-asks">
            {draft.asks.map((a, i) => (
              <li key={a.id}>
                <span className="task-n" aria-hidden>
                  {i + 1}.
                </span>
                <input
                  id={"task-ask-" + a.id}
                  aria-label={`Ask ${i + 1}`}
                  value={a.text}
                  maxLength={LIMITS.ask}
                  onChange={(e) => setAsk(i, e.target.value)}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Remove ask ${i + 1}`}
                  title="Remove"
                  onClick={() =>
                    setDraft((d) => ({
                      ...d,
                      asks: d.asks.filter((_, k) => k !== i),
                    }))
                  }
                >
                  <Trash2 aria-hidden />
                </button>
              </li>
            ))}
          </ol>
          {draft.asks.length < LIMITS.asks && (
            <button
              type="button"
              className="secondary task-add"
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  asks: [...d.asks, { id: newId(), text: "" }],
                }))
              }
            >
              <Plus aria-hidden />
              Add a request
            </button>
          )}
        </section>

        <section
          className="panel task-section"
          aria-labelledby="task-golden-title"
        >
          <h2 id="task-golden-title">Golden answer</h2>
          <p>
            The answer you would accept as perfect. It is never shown to a
            model.
          </p>
          <label className="sr-only" htmlFor="task-golden">
            Golden answer
          </label>
          <textarea
            id="task-golden"
            rows={12}
            value={draft.golden}
            maxLength={LIMITS.golden}
            onChange={(e) => set({ golden: e.target.value })}
          />
          <small>{num(content.golden.length)} characters</small>
        </section>

        <section
          className="panel task-section"
          id="task-criteria"
          tabIndex={-1}
          aria-labelledby="task-rubric-title"
        >
          <h2 id="task-rubric-title">
            Rubric
            <small>
              {num(content.criteria.length)} criteria ({RULES.criteria[0]}–
              {RULES.criteria[1]}) · {num(positive)} points
            </small>
          </h2>
          <p>
            Each criterion is one thing a perfect answer does, or one serious
            mistake it must avoid. Write it so anyone can tell from the answer
            alone whether it happened.
          </p>
          <ol className="task-criteria">
            {draft.criteria.map((c, i) => (
              <li key={c.id}>
                <span className="task-n" aria-hidden>
                  {i + 1}
                </span>
                <textarea
                  id={"task-criterion-" + c.id}
                  aria-label={`Criterion ${i + 1}`}
                  rows={2}
                  value={c.text}
                  maxLength={LIMITS.criterion}
                  placeholder={
                    c.weight > 0
                      ? "What the answer must do"
                      : "A mistake, and what it costs"
                  }
                  onChange={(e) => setCriterion(i, { text: e.target.value })}
                />
                <div className="task-criterion-fields">
                  <label>
                    Points
                    <select
                      value={c.weight}
                      onChange={(e) =>
                        setCriterion(i, { weight: Number(e.target.value) })
                      }
                    >
                      {WEIGHTS.map((w) => (
                        <option key={w} value={w}>
                          {points(w)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Type
                    <select
                      value={c.kind}
                      onChange={(e) =>
                        setCriterion(i, {
                          kind: e.target.value as Criterion["kind"],
                        })
                      }
                    >
                      <option value="objective">Objective</option>
                      <option value="subjective">Subjective</option>
                    </select>
                  </label>
                  <label>
                    About
                    <select
                      value={c.aspect}
                      onChange={(e) =>
                        setCriterion(i, {
                          aspect: e.target.value as Criterion["aspect"],
                        })
                      }
                    >
                      <option value="content">Content</option>
                      <option value="style">Style</option>
                    </select>
                  </label>
                  <label>
                    Checks
                    <select
                      value={
                        c.ask && asks.some((a) => a.id === c.ask) ? c.ask : ""
                      }
                      onChange={(e) =>
                        setCriterion(i, { ask: e.target.value || null })
                      }
                    >
                      <option value="">General</option>
                      {asks.map((a, k) => (
                        <option key={a.id} value={a.id}>
                          {`Ask ${k + 1} · ${short(a.text)}`}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove criterion ${i + 1}`}
                    title="Remove"
                    onClick={() =>
                      setDraft((d) => ({
                        ...d,
                        criteria: d.criteria.filter((_, k) => k !== i),
                      }))
                    }
                  >
                    <Trash2 aria-hidden />
                  </button>
                </div>
              </li>
            ))}
          </ol>
          {room > 0 && (
            <div className="task-buttons">
              <button
                type="button"
                className="secondary task-add"
                onClick={() =>
                  setDraft((d) => ({
                    ...d,
                    criteria: [...d.criteria, criterion()],
                  }))
                }
              >
                <Plus aria-hidden />
                Add a criterion
              </button>
              <button
                type="button"
                className="secondary task-add"
                onClick={() =>
                  setDraft((d) => ({
                    ...d,
                    criteria: [...d.criteria, criterion(-3)],
                  }))
                }
              >
                <Plus aria-hidden />
                Add a mistake
              </button>
            </div>
          )}
          <details className="task-paste">
            <summary>Paste several criteria</summary>
            <p>
              One per line. Start a line with its points, such as +5 or −3, or
              paste rows from a spreadsheet. Lines without points get +3.
            </p>
            <label className="sr-only" htmlFor="task-paste">
              Criteria to add
            </label>
            <textarea
              id="task-paste"
              rows={5}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
            />
            <button
              type="button"
              className="secondary"
              disabled={!paste.trim() || room <= 0}
              onClick={addPasted}
            >
              Add these criteria
            </button>
            {pasteNote && <p role="status">{pasteNote}</p>}
          </details>
        </section>
        <div className="task-savebar">
          <span role="status">
            {over ? (
              <strong role="alert">{over.text}</strong>
            ) : !result.ok && result.message && !pending ? (
              <strong role="alert">{result.message}</strong>
            ) : (
              status
            )}
          </span>
          {!result.ok && result.head && !pending && (
            <button
              type="button"
              className="secondary"
              onClick={() => save(result.head)}
            >
              Save as version {result.head + 1} anyway
            </button>
          )}
          <button disabled={pending} aria-keyshortcuts="Control+S">
            {pending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
      <aside className="task-side">
        <ChecksPanel report={report} onPick={open} />
      </aside>
    </div>
  );
}
