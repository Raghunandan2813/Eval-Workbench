import type { CSSProperties, ReactNode } from "react";
import { instantGraders, type InstantGrader } from "@/lib/eval";

// The app's six ways to check an answer, each with a small moving example of
// a reply that passes. globals.css moves them; a device that asks for less
// motion shows how each one ends.
const letters = (text: string, odd?: string) =>
  [...text].map((letter, i) => (
    <b
      key={i}
      className={letter === odd ? "check-odd" : undefined}
      style={{ "--i": i } as CSSProperties}
    >
      {letter}
    </b>
  ));
const checks: Record<InstantGrader, [text: string, example: ReactNode]> = {
  exact: [
    "The reply is the same as your answer. Capital letters don’t count.",
    <>
      <span className="check-box">Paris</span>
      <b className="check-box check-move">Paris</b>
    </>,
  ],
  contains: [
    "Your answer is somewhere in the reply, even in a long sentence.",
    <>
      The capital is <b>Paris</b>
      <b className="check-box check-move" />
    </>,
  ],
  json_valid: [
    "The reply is JSON that a program can read, with nothing missing.",
    <>
      <b className="check-move">{"{"}</b>
      <b>&quot;refund&quot;: true</b>
      <b className="check-move">{"}"}</b>
    </>,
  ],
  number: [
    "The last number in the reply is close enough. You set how close.",
    <>
      <span className="check-box">42 ± 0.5</span>
      <b className="check-move">41.8</b>
    </>,
  ],
  regex: [
    "The reply fits a pattern, such as the way you write order numbers.",
    <>
      <span>ORD-\d{"{6}"}</span>
      <span>{letters("ORD-000267")}</span>
    </>,
  ],
  fuzzy: [
    "Small spelling differences are fine. You set how alike they must be.",
    <>
      <span>colo·r</span>
      <span>{letters("colour", "u")}</span>
      <b className="check-move">83% alike</b>
    </>,
  ],
};

export function Checks() {
  return (
    <ul className="cells">
      {(Object.keys(instantGraders) as InstantGrader[]).map((kind) => (
        <li key={kind}>
          <div className={"check check-" + kind} aria-hidden="true">
            {checks[kind][1]}
          </div>
          <h3>{instantGraders[kind]}</h3>
          <p>{checks[kind][0]}</p>
        </li>
      ))}
    </ul>
  );
}
