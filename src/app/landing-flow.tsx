"use client";

import { Pause, Play } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  dateRows,
  questionParts,
  questions,
  runs,
  unbroken,
  wrongRows,
} from "./landing-data";

// How a test goes: a question of the real run leaves the file, a model
// answers it, the reply is compared with the expected answer and lands on
// one side. The first model was wrong, so it goes back, and the next round
// asks the other one, which was right. An empty CSS animation on the whole
// picture is its clock. Before its first tick, and on a device that asks
// for less motion, everything shows at once. The words above it say the
// same to a screen reader. Its button pauses it, and the cat above.
const { expected, got } = wrongRows[0];
const ask = questionParts(wrongRows[0])[1];
const STAGES = 6;

export function Flow() {
  const [tick, setTick] = useState<number>();
  const [paused, setPaused] = useState(false);
  const stage = tick === undefined ? STAGES : tick % STAGES;
  const model = Math.floor((tick ?? 0) / STAGES) % runs.length;
  const failed = model === 0;
  const reply = failed ? got : expected;
  const wrong = (failed ? wrongRows : dateRows).length;
  const card = (kind: string, lit: boolean, title: string, text: ReactNode) => (
    <div className={"flow-card " + kind} data-on={lit ? "" : undefined}>
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  );
  const wire = (kind: string, lit: boolean, label: string) => (
    <div className={"flow-wire " + kind} data-on={lit ? "" : undefined}>
      <span>{label}</span>
    </div>
  );
  // Shows from this stage on.
  const from = (at: number, text: string) => (
    <b className={stage < at ? "flow-later" : undefined}>{unbroken(text)}</b>
  );
  const picture = (
    <div
      className="flow"
      data-paused={paused || undefined}
      aria-hidden="true"
      onAnimationIteration={(e) => {
        if (e.target === e.currentTarget) setTick((t) => (t ?? -1) + 1);
      }}
    >
      {card("", stage === 0, "Your questions", ask)}
      {wire("flow-ask", stage === 0, "asks")}
      {card(
        "flow-b",
        stage === 1,
        "Your chatbot",
        <>or a model, here {unbroken(runs[model].name)}</>,
      )}
      {wire("flow-back", failed && stage === 5, "Fix it and test again")}
      {wire("flow-down", stage === 2, "expected")}
      {wire("flow-down flow-b", stage === 2, "reply")}
      {card(
        "flow-check " + (stage < 3 ? "" : failed ? "flow-bad" : "flow-good"),
        stage === 3,
        "Eval Workbench compares them",
        <>
          {from(2, expected)}
          {from(3, failed ? "≠" : "=")}
          {from(2, reply)}
        </>,
      )}
      {wire("flow-down flow-good", !failed && stage === 4, "=")}
      {wire("flow-down flow-b flow-bad", failed && stage === 4, "≠")}
      {card(
        "flow-good",
        !failed && (stage === 4 || stage === 5),
        `✓ ${questions - wrong} passed`,
        "They match the key.",
      )}
      {card(
        "flow-b flow-bad",
        failed && (stage === 4 || stage === 5),
        `× ${wrong} flagged`,
        "Each one says why.",
      )}
    </div>
  );
  return (
    <div>
      {picture}
      <button
        type="button"
        className="link-button flow-pause"
        onClick={() => setPaused(!paused)}
      >
        {paused ? <Play aria-hidden /> : <Pause aria-hidden />}
        {paused ? "Play the animations" : "Pause the animations"}
      </button>
    </div>
  );
}
