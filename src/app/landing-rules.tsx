"use client";

import { Plug, Unplug } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

// Three of the app's rules as drawings to press: one run for each form, the
// calls a minute that all workers share, and a run that outlives its worker.
// They ask no model and send nothing, move only after a press, and come to
// an end by themselves. The numbers are the drawings' own.
const LIMIT = 8;
const ASKED = 20;
const GROUP = 10;
const ROWS = 30;

// Goes from one state to the next by itself until there's no next one.
function useSteps<T>(first: T, ms: number, next: (now: T) => T | null) {
  const [now, set] = useState(first);
  useEffect(() => {
    const then = next(now);
    if (then === null) return;
    const timer = setTimeout(set, ms, then);
    return () => clearTimeout(timer);
  }, [now]);
  return [now, set] as const;
}

// A square for each question: asked, or its reply saved.
const squares = (n: number, asked: number, saved: number) =>
  Array.from({ length: n }, (_, i) => (
    <span
      key={i}
      data-is={i < saved ? "saved" : i < asked ? "asked" : undefined}
      style={{ "--i": i % LIMIT } as CSSProperties}
    />
  ));

function Rule({
  title,
  text,
  now,
  button,
  press,
  children,
}: {
  title: string;
  text: string;
  now: string;
  button: string;
  press: () => void;
  children: ReactNode;
}) {
  return (
    <div className="rule">
      <h3>{title}</h3>
      <p>{text}</p>
      <div className="rule-art" aria-hidden="true">
        {children}
      </div>
      <button type="button" onClick={press}>
        {button}
      </button>
      <p role="status">{now}</p>
    </div>
  );
}

function Clicks() {
  const [clicks, setClicks] = useState(0);
  return (
    <Rule
      title="Click Start twice"
      text="Both clicks carry the same ID, because the form hasn’t changed. The database keeps one run for each ID."
      button="Click Start"
      press={() => setClicks(clicks + 1)}
      now={
        clicks > 1
          ? "That ID is already there, so you get the run you have."
          : clicks
            ? "The run is saved. Click again."
            : ""
      }
    >
      <p className="rule-count">
        <b>{clicks}</b> {clicks === 1 ? "click" : "clicks"}
        <b>{Math.min(clicks, 1)}</b> {clicks ? "run" : "runs"}
      </p>
      <p className="rule-sheet">
        {clicks > 0 && <mark>r-5f1c9a</mark>}
        {clicks > 1 && <span key={clicks}>r-5f1c9a</span>}
      </p>
    </Rule>
  );
}

function Minutes() {
  const [minute, setMinute] = useSteps(0, 3600, (m) =>
    m && m * LIMIT < ASKED ? m + 1 : null,
  );
  const asked = Math.min(ASKED, minute * LIMIT);
  const before = Math.max(0, minute - 1) * LIMIT;
  return (
    <Rule
      title="Ask more than your limit"
      text={`Say your API key allows ${LIMIT} calls a minute, and each question takes one call. All workers share one count for your key, and the questions over the limit wait.`}
      button={`Ask ${ASKED} questions`}
      press={() => setMinute(1)}
      now={
        asked === ASKED
          ? `All ${ASKED} are asked, in ${minute} minutes.`
          : minute
            ? `Minute ${minute}: ${asked} are asked, ${ASKED - asked} wait.`
            : ""
      }
    >
      <svg className="rule-clock" viewBox="0 0 64 64">
        {Array.from({ length: LIMIT }, (_, i) => (
          <circle
            key={i}
            cx="32"
            cy="32"
            r="27"
            pathLength={LIMIT}
            strokeDasharray={`0.8 ${LIMIT}`}
            strokeDashoffset={-i}
            data-on={i < asked - before}
            style={{ "--i": i } as CSSProperties}
          />
        ))}
        <path key={minute} d="M32 32H50" data-on={minute > 0} />
      </svg>
      <div className="rule-squares">{squares(ASKED, 0, asked)}</div>
    </Rule>
  );
}

const idle = { worker: "", saved: 0, asked: 0, wait: 0, off: false };
function Workers() {
  const [job, setJob] = useSteps(idle, 420, (j) =>
    !j.worker || j.saved === ROWS
      ? null
      : j.wait
        ? { ...j, wait: j.wait - 1, worker: j.wait > 1 ? "A" : "B" }
        : j.asked < GROUP
          ? { ...j, asked: j.asked + 2 }
          : { ...j, asked: 0, saved: j.saved + GROUP },
  );
  const { worker, saved, asked, wait, off } = job;
  const running = !!worker && saved < ROWS;
  const group = `${saved + 1} to ${saved + GROUP}`;
  return (
    <Rule
      title="Pull the plug"
      text="A worker asks the questions and saves the replies group by group. If it stops, another one can take over a little later and asks only what isn’t saved."
      button={running && !off ? "Pull the plug on worker A" : "Start a run"}
      press={() =>
        setJob(
          running && !off
            ? { ...job, asked: 0, wait: 5, off: true }
            : { ...idle, worker: "A" },
        )
      }
      now={
        wait
          ? `Worker A is off. Questions ${group} aren’t saved.`
          : running
            ? `Worker ${worker} asks questions ${group}.`
            : saved
              ? `All ${ROWS} replies are saved.`
              : ""
      }
    >
      {["A", "B"].map((name) => {
        const dead = off && name === "A";
        const Icon = dead ? Unplug : Plug;
        return (
          <p
            key={name}
            className="rule-worker"
            data-is={
              dead ? "off" : running && worker === name ? "busy" : undefined
            }
          >
            <Icon />
            Worker {name}
          </p>
        );
      })}
      <div className="rule-squares">{squares(ROWS, saved + asked, saved)}</div>
    </Rule>
  );
}

export function Rules() {
  return (
    <div className="rules">
      <Clicks />
      <Minutes />
      <Workers />
    </div>
  );
}
