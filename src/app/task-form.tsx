"use client";
import { useActionState, useEffect, useRef, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { saveTask } from "./ai-test-actions";
import { keepFields } from "./connections";
import { WorkspaceLink as Link } from "./navigation";
import type { Outcome } from "@/lib/ai-test";
import {
  MAX_PROMPT,
  readRubric,
  SECTORS,
  taskLimits,
  type TaskText,
} from "@/lib/task";

const names = ["title", "sector", "prompt", "golden", "rubric"] as const;
const empty = { title: "", sector: "", prompt: "", golden: "", rubric: "" };
// Made up. Its numbers were worked out by a program, and its trap is the
// storage room, which the whole order doesn't fit in.
const example: TaskText = {
  title: "Spring order of potting soil",
  sector: "Retail Trade",
  prompt: `I run a garden shop and have to send our spring order for potting soil to the supplier by Friday. Last spring we sold 220 bags in March, 380 in April and 300 in May. The shop across town closed over the winter, so I expect to sell 10% more this year, spread over the same three months. There are 140 bags in the storage room now.

The supplier sells the soil by the pallet, 60 bags for $312. An order of 12 pallets or more gets 5% off the whole order. They can bring one order in two deliveries a month apart at no extra cost.

Our storage room holds 900 bags. Nothing can stay outside, because the bags soak up the rain.

Tell me how many pallets to order, what we will pay and when they should arrive. Write it as a short note that I can forward to the owner as it is, with the numbers behind it, because she checks every order over $2,000 herself. Say what you assumed.`,
  golden: `I'd like to order 15 pallets of potting soil, 900 bags, for $4,446, in two deliveries.

Why 15: last spring we sold 900 bags (220 in March, 380 in April and 300 in May). The shop across town closed, so I expect to sell 10% more, which makes 990. We have 140 bags, so 850 are missing. At 60 bags a pallet, 14 pallets would leave us 10 bags short.

Cost: 15 pallets at $312 come to $4,680. Orders of 12 pallets or more get 5% off, which takes off $234 and leaves $4,446.

Delivery: the storage room holds 900 bags. All 15 pallets and the 140 bags we have would be 1,040, so they don't fit together. I'd take 12 pallets at the start of March, which makes 860 bags in the room, and the other 3 a month later. By then we'll have sold about 240 bags, so there is room. Two deliveries cost nothing extra.

I assumed that the extra 10% is the same in all three months and that we don't want a reserve. At the end of May we'd have about 50 bags left.

If you agree, I'll send the order on Friday.`,
  rubric: `+5 Orders 15 pallets.
+4 Gives $4,446 as the total to pay.
+4 Says that the whole order and the bags in stock don't fit in the storage room together.
+4 Splits the order into two deliveries that never put more than 900 bags in the room.
+3 Works out that 990 bags are needed this spring.
+3 Takes the 140 bags in stock off the number to buy.
+2 Applies the 5% discount to the whole order.
+2 Says why 14 pallets aren't enough.
+2 Names at least one assumption.
+1 Is written as a note to the owner.
-5 Orders 14 pallets or fewer, so the shop runs out in May.
-4 Has all the soil delivered at once.
-3 Adds a price, fee or rule that the task doesn't mention.`,
};
const count = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : one + "s"}`;

export function TaskForm({
  submission,
  saved,
  member,
  grader,
  state,
}: {
  submission: string;
  // The task as it is saved. Left out for a new one.
  saved?: TaskText & { id: string; changedAt: string };
  // Read-only accounts see the text, but can't change it.
  member: boolean;
  // Whether the account has a key for a model that grades.
  grader: boolean;
  // What the gradings of the saved text add up to.
  state?: Outcome["state"];
}) {
  // Kept while the form is open, so a double click can't save two tasks.
  const [nonce] = useState(submission);
  const [{ problem }, action, busy] = useActionState(saveTask, {
    problem: null,
    seen: saved?.changedAt ?? "",
  });
  const start = saved ?? empty;
  const [typed, setTyped] = useState<TaskText>(start);
  const form = useRef<HTMLFormElement>(null);
  const box = (name: string) =>
    form.current!.elements.namedItem(name) as HTMLInputElement;
  const read = () => {
    const all = names.map((name) => [name, box(name).value.trim()]);
    setTyped(Object.fromEntries(all));
  };
  // The browser can fill the boxes before this runs, such as after Back, and
  // a change saved in another tab fills those not touched here.
  useEffect(
    read,
    names.map((name) => start[name]),
  );
  const fill = () => {
    for (const name of names) box(name).value = example[name];
    read();
  };
  // Ask before a link, Back or a closed tab drops a text that took long to
  // write. The browser itself asks when the tab is closed.
  const unsaved = member && names.some((name) => typed[name] !== start[name]);
  useEffect(() => {
    if (!unsaved) return;
    const stay = (e: Event & { navigationType?: string }) => {
      const leaves = {
        beforeunload: true,
        click: (e.target as Element).closest?.(
          'a[href]:not([target], [href^="#"])',
        ),
        navigate: e.navigationType === "traverse" && e.cancelable,
      }[e.type];
      if (!leaves) return;
      if (e.type !== "beforeunload" && confirm("Leave without saving?")) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const off = new AbortController();
    const on = { capture: true, signal: off.signal };
    addEventListener("beforeunload", stay, on);
    addEventListener("click", stay, on);
    // Back and Forward, in browsers that have the Navigation API.
    const { navigation } = window as { navigation?: EventTarget };
    navigation?.addEventListener("navigate", stay, on);
    return () => off.abort();
  }, [unsaved]);

  // The banner and the grades are at the top, and the button far below.
  const checking = state === "testing";
  useEffect(() => {
    if (checking) scrollTo(0, 0);
  }, [checking]);

  const rubric = readRubric(typed.rubric);
  const plus = rubric.lines.filter((line) => line.points > 0);
  const mistakes = rubric.lines.length - plus.length;
  const long = typed.prompt.length > MAX_PROMPT;
  const area = (name: keyof typeof taskLimits, rows: number, hint: string) => (
    <textarea
      name={name}
      required
      rows={rows}
      maxLength={taskLimits[name]}
      defaultValue={start[name]}
      placeholder={hint}
    />
  );
  return (
    <form
      ref={form}
      action={action}
      onSubmit={keepFields(action)}
      onInput={read}
      className="panel form ai-form"
    >
      <fieldset disabled={!member} className="contents">
        <input type="hidden" name="submission" value={nonce} />
        <input type="hidden" name="id" value={saved?.id ?? ""} />
        <div>
          <label>
            Title
            <input
              name="title"
              required
              maxLength={taskLimits.title}
              defaultValue={start.title}
              placeholder="A short name for your list"
            />
          </label>
          {!saved && names.every((name) => !typed[name]) && (
            <button
              type="button"
              className="secondary ai-example"
              onClick={fill}
            >
              Use an example
            </button>
          )}
        </div>
        <label>
          Sector (optional)
          <select name="sector" defaultValue={start.sector}>
            <option value="">Choose a sector</option>
            {SECTORS.map((sector) => (
              <option key={sector}>{sector}</option>
            ))}
          </select>
        </label>
        <div>
          <label>
            Task
            {area(
              "prompt",
              9,
              "Write it as you would to a colleague, with every fact they need.",
            )}
          </label>
          <p className={long ? "mt-2 task-problem" : "mt-2"}>
            {typed.prompt.length.toLocaleString("en-US")} of{" "}
            {MAX_PROMPT.toLocaleString("en-US")} characters. Include every fact
            the answer depends on.
          </p>
        </div>
        <div>
          <label>
            Golden answer
            {area("golden", 9, "Your own best answer to the task.")}
          </label>
          <p className="mt-2">
            The answer you would call perfect. This is what gets graded.
          </p>
        </div>
        <div>
          <label>
            Rubric
            {area(
              "rubric",
              10,
              "+5 Gives the right total\n+2 Says what it assumed\n-3 Invents a fee",
            )}
          </label>
          <p
            className={
              typed.rubric && rubric.problem ? "mt-2 task-problem" : "mt-2"
            }
            aria-live="polite"
          >
            {!typed.rubric
              ? "One line for each thing to look for, starting with its points: + for something the answer must have, − for a mistake it must not make."
              : rubric.problem ||
                `${count(rubric.lines.length, "line")}, ${count(
                  plus.reduce((sum, line) => sum + line.points, 0),
                  "point",
                )} to reach, ${count(mistakes, "mistake")} to avoid.`}
          </p>
        </div>
        {problem && !busy && <strong role="alert">{problem}</strong>}
        {member && (
          <div className="ai-buttons">
            <button formNoValidate className="secondary" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            {grader ? (
              <button
                name="check"
                value="1"
                disabled={busy || (checking && !unsaved)}
              >
                <ClipboardCheck aria-hidden />
                {unsaved || !state || state === "unknown"
                  ? "Check my answer"
                  : checking
                    ? "Working…"
                    : "Check it again"}
              </button>
            ) : (
              <Link className="btn" href="/keys">
                Add an API key to check it
              </Link>
            )}
            {problem === "" && !busy && !unsaved && (
              <span role="status">Saved</span>
            )}
          </div>
        )}
      </fieldset>
    </form>
  );
}
