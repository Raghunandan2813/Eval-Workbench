"use client";

import { ArrowRight } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import {
  questions,
  runs,
  unbroken,
  wrongRows,
  type WrongRow,
} from "./landing-data";

const text = ({ question }: WrongRow) =>
  question.replace(/ORD-\d+|\d+-\d+-\d+|YYYY-MM-DD/g, unbroken);
const longest = wrongRows.reduce((a, b) =>
  b.question.length > a.question.length ? b : a,
);

// The landing page's two sides, which share a real run. The left one stays
// in view, with what the app does and the run as squares: one for each
// question, red where the reply was marked wrong. The right one scrolls and
// starts with the picked question. The button there goes through the wrong
// ones, so nobody has to hit a small square.
export function LandingRun({
  intro,
  why,
  children,
}: {
  intro: ReactNode;
  // Why a reply passed or failed, in the app's own words.
  why: Record<"Passed" | "Failed", string>;
  children: ReactNode;
}) {
  const [model, setModel] = useState(0);
  const [picked, pick] = useState(wrongRows[0]);
  const isWrong = (r: WrongRow) => model === 0 || !!r.both;
  const wrong = wrongRows.filter(isWrong);
  const state = isWrong(picked) ? "Failed" : "Passed";
  const { name, seconds } = runs[model];
  return (
    <main className="landing">
      <div className="landing-side">
        {intro}
        <div className="run-side">
          <p className="run-total">
            <b>
              {questions - wrong.length} of {questions} right
            </b>
            <b>{wrong.length} marked wrong</b>
            <span>
              {name}, {seconds} seconds
            </span>
          </p>
          {/* New for each model, so its answers come in again, ten times
              faster than they did. */}
          <div
            key={model}
            className="run-wall"
            style={{ "--time": seconds / 10 + "s" } as CSSProperties}
            aria-hidden="true"
            onClick={(e) => {
              const { row } = (e.target as HTMLElement).dataset;
              const at = wrongRows.find((r) => String(r.row) === row);
              if (!at) return;
              pick(at);
              document
                .getElementById("run-card")
                ?.scrollIntoView({ block: "nearest" });
            }}
          >
            {Array.from({ length: questions }, (_, i) => {
              const r = wrongRows.find((w) => w.row === i + 1);
              return (
                <span
                  key={i}
                  data-row={r?.row}
                  data-wrong={r && isWrong(r) ? "" : undefined}
                  data-picked={r === picked ? "" : undefined}
                />
              );
            })}
          </div>
        </div>
      </div>
      <div className="landing-main">
        <section aria-labelledby="run-title">
          <h2 id="run-title">See every wrong answer</h2>
          <p>
            This is a real test from 27 December 2026: {questions} questions
            about orders, one square each, red if the reply was marked wrong.
            Pick a red square, or go through them here.
          </p>
          <div id="run-card" className="run-card">
            <div className="run-models" role="group" aria-label="Model">
              {runs.map((r, i) => (
                <button
                  key={r.name}
                  type="button"
                  aria-pressed={i === model}
                  onClick={() => setModel(i)}
                >
                  {r.name}
                </button>
              ))}
            </div>
            <div aria-live="polite">
              <p className="run-question">
                <b>Question {picked.row}</b>
                <span>{text(picked)}</span>
                <span>{text(longest)}</span>
              </p>
              <dl>
                <div>
                  <dt>Expected</dt>
                  <dd>{picked.expected}</dd>
                </div>
                <div className={"run-" + state}>
                  <dt>
                    {name}
                    <span className={state}>{state}</span>
                  </dt>
                  <dd>{state === "Failed" ? picked.got : picked.expected}</dd>
                </div>
              </dl>
            </div>
            <div className="run-foot">
              <p>{why[state]}</p>
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  pick(wrong.find((r) => r.row > picked.row) ?? wrong[0])
                }
              >
                Next wrong answer
                <ArrowRight aria-hidden />
              </button>
            </div>
          </div>
        </section>
        {children}
      </div>
    </main>
  );
}
