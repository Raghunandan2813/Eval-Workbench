"use client";

import { ArrowLeft, ArrowRight } from "lucide-react";
import { useState, type CSSProperties } from "react";
import {
  dateRows,
  questionParts,
  questions,
  runs,
  wrongRows,
  type WrongRow,
} from "./landing-data";

function Question({ row, spare }: { row: WrongRow; spare?: boolean }) {
  const [facts, ask, how] = questionParts(row);
  return (
    <div className="run-question" aria-hidden={spare} data-spare={spare}>
      <p>{facts}</p>
      <h3>{ask}</h3>
      <p>{how}</p>
    </div>
  );
}

// The saved run under the page's title: a square for each question, the
// flagged ones marked, and one of those in full. The arrows go through all
// of the model's flagged rows, so nobody has to hit a small square.
// "Preview corrected scores" checks the same saved replies against the file
// with its dates fixed; nothing is sent or saved.
export function LandingRun() {
  const [model, setModel] = useState(0);
  const [fixed, setFixed] = useState(false);
  const [picked, pick] = useState(dateRows[0]);
  const marked = wrongRows.filter((r) => model === 0 || r.both);
  const isFlagged = (r: WrongRow) => marked.includes(r) && !(fixed && !!r.both);
  const flagged = marked.filter(isFlagged).length;
  const state = isFlagged(picked) ? "Failed" : "Passed";
  const right = model === 1 || !!picked.both;
  const { name, seconds } = runs[model];
  const step = (by: 1 | -1) => {
    const list = by === 1 ? marked : marked.toReversed();
    pick(list.find((r) => (r.row - picked.row) * by > 0) ?? list[0]);
  };
  return (
    <section className="run-card" aria-labelledby="run-title">
      <h2 id="run-title" className="sr-only">
        A saved run, and the replies it flagged
      </h2>
      <div className="run-cap">
        <p>
          <b>{questions} questions about orders</b>
          <span>Saved run, 27 December 2026</span>
        </p>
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
      </div>
      {/* New for each model, so its answers come in again, ten times
          faster than they did. */}
      <div
        key={model}
        className="run-wall"
        style={{ "--time": seconds / 10 + "s" } as CSSProperties}
        aria-hidden="true"
        onClick={(e) => {
          const { row } = (e.target as HTMLElement).dataset;
          const at = marked.find((r) => String(r.row) === row);
          if (at) pick(at);
        }}
      >
        {Array.from({ length: questions }, (_, i) => {
          const r = marked.find((w) => w.row === i + 1);
          return (
            <span
              key={i}
              data-row={r?.row}
              data-flag={r && (isFlagged(r) ? "on" : "fixed")}
              data-picked={r === picked && !!r ? "" : undefined}
            />
          );
        })}
      </div>
      <p className="run-total" role="status">
        <b className="run-Passed">
          {questions - flagged} of {questions} passed
        </b>
        <b className="run-Failed">{flagged} flagged</b>
        <span>
          {fixed
            ? "Recalculated from the saved replies. No model was asked again."
            : `${seconds} s`}
        </span>
      </p>
      <div className="run-body">
        <div className="run-case">
          <div className="run-step">
            <span>
              Row {picked.row} of {questions}
            </span>
            <button
              type="button"
              className="secondary"
              aria-label="Previous row that was flagged"
              onClick={() => step(-1)}
            >
              <ArrowLeft />
            </button>
            <button
              type="button"
              className="secondary"
              aria-label="Next row that was flagged"
              onClick={() => step(1)}
            >
              <ArrowRight />
            </button>
          </div>
          <div aria-live="polite">
            <div className="run-questions">
              <Question row={picked} />
              {/* The longest ones, unseen, take the same place, so the page
                  under them stays where it is. */}
              {wrongRows
                .filter((r) => !r.both)
                .map((r) => (
                  <Question key={r.row} row={r} spare />
                ))}
            </div>
            <dl>
              <div>
                <dt>Answer key</dt>
                <dd>
                  <mark data-ok={fixed && picked.both}>
                    {fixed && picked.both ? picked.got : picked.expected}
                  </mark>
                </dd>
              </div>
              <div>
                <dt>
                  Chatbot reply <span className={state}>{state}</span>
                </dt>
                <dd>{right && !picked.both ? picked.expected : picked.got}</dd>
              </div>
            </dl>
          </div>
        </div>
        <div className="run-verdict">
          <div aria-live="polite">
            <h3>
              {right
                ? fixed && picked.both
                  ? "Now it passes."
                  : "The chatbot got it right."
                : "The chatbot got it wrong."}
            </h3>
            <p>
              {picked.why ??
                (fixed
                  ? `The corrected key puts the year first, on all ${dateRows.length} rows like this one.`
                  : `The question asks for the year first. The answer key puts the day first, on ${dateRows.length} rows.`)}
            </p>
          </div>
          <button
            type="button"
            className="link-button"
            aria-pressed={fixed}
            onClick={() => setFixed(!fixed)}
          >
            {fixed ? "Show original scores" : "Preview corrected scores"}
            <ArrowRight aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}
