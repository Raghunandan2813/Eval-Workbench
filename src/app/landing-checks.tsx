"use client";

import { ArrowRight, Check, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  instantGraderKinds,
  instantGraders,
  type InstantGrader,
} from "@/lib/eval";
import { GradeProblem, gradeRows, type GradeOptions } from "@/lib/graders";

// The app's six ways to check an answer, to try on a reply of your own. The
// verdict comes from the app's own grader, which runs here in the browser:
// nothing typed is sent anywhere.
type Example = Omit<GradeOptions, "grader"> & {
  text: string;
  answer?: string;
  // The first one passes.
  replies: string[];
};
const examples: Record<InstantGrader, Example> = {
  exact: {
    text: "The whole reply is the same as your answer. Capital letters and spaces at the ends don’t count.",
    answer: "Paris",
    replies: ["paris", "The capital is Paris."],
  },
  contains: {
    text: "Your answer is somewhere in the reply, even in a long sentence.",
    answer: "Paris",
    replies: ["The capital of France is Paris.", "The capital is Lyon."],
  },
  json_valid: {
    text: "The reply is JSON that a program can read. This checks how it’s written, not whether it’s true.",
    replies: ['{"refund": true}', '{"refund": true'],
  },
  number: {
    text: "The last number in the reply is close enough to your answer. Here, up to 0.5 away.",
    answer: "42",
    tolerance: 0.5,
    replies: ["It weighs about 41.8 kg.", "Roughly 40 kg."],
  },
  regex: {
    text: "The reply fits a pattern, such as the way you write order numbers.",
    answer: "ORD-\\d{6}",
    replies: ["Your order is ORD-000267.", "Your order is ORD-267."],
  },
  fuzzy: {
    text: "Small spelling differences are fine. Here, at least 80% must be the same.",
    answer: "colour",
    threshold: 0.8,
    replies: ["color", "cooler"],
  },
};

export function Checks() {
  const [grader, setGrader] = useState<InstantGrader>("exact");
  const { text, answer, replies, ...options } = examples[grader];
  const [reply, setReply] = useState(replies[0]);
  const [verdict, setVerdict] = useState("1");
  useEffect(() => {
    let latest = true;
    const row = {
      input: "",
      expected: answer ?? null,
      extra: { inputs: [], answers: answer ? [answer] : [], outputs: [reply] },
    };
    gradeRows([row], [0], { grader, ...options }).then(
      ([passed]) => latest && setVerdict(passed),
      (e) => {
        if (!(e instanceof GradeProblem)) throw e;
        if (latest) setVerdict(e.message);
      },
    );
    return () => {
      latest = false;
    };
    // The example's own settings change with the grader.
  }, [grader, reply]);
  return (
    <div className="checks">
      <div className="check-kinds" role="group" aria-label="Grading rule">
        {instantGraderKinds.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={kind === grader}
            onClick={() => {
              setGrader(kind);
              setReply(examples[kind].replies[0]);
            }}
          >
            {instantGraders[kind]}
            <ArrowRight aria-hidden />
          </button>
        ))}
      </div>
      <div className="check-card">
        <h3>{instantGraders[grader]}</h3>
        <p>{text}</p>
        <p className="check-key">
          {answer ? (
            <>
              {grader === "regex" ? "Pattern" : "Your answer"}{" "}
              <mark>{answer}</mark>
            </>
          ) : (
            "No answer needed"
          )}
        </p>
        <label>
          Chatbot reply
          <input
            value={reply}
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setReply(e.target.value)}
          />
        </label>
        <div className="check-foot">
          <p role="status">
            {verdict === "1" ? (
              <b className="run-Passed">
                <Check aria-hidden />
                Passed
              </b>
            ) : verdict === "0" ? (
              <b className="run-Failed">
                <X aria-hidden />
                Failed
              </b>
            ) : (
              verdict
            )}
          </p>
          <button
            type="button"
            className="link-button"
            onClick={() =>
              setReply(replies[(replies.indexOf(reply) + 1) % replies.length])
            }
          >
            Try another reply
          </button>
        </div>
      </div>
    </div>
  );
}
