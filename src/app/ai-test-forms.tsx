"use client";
import {
  useActionState,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { Swords } from "lucide-react";
import { addTest, changeTest } from "./ai-test-actions";
import { keepFields } from "./connections";
import { Submit } from "./submit";
import { MAX_ANSWER, readNumber } from "@/lib/ai-check";
import { duration, judgeModel, MAX_QUESTION } from "@/lib/ai-test";

// Counted by a program: 633 whole numbers up to 9,999 have this digit sum.
const example = {
  question:
    "How many whole numbers from 1 to 9,999 have digits that add up to 20?",
  answer: "633",
};

export function TestForm({
  submission,
  initial,
  judge,
}: {
  submission: string;
  initial?: { question: string; answer: string; runCode: boolean };
  // True when a small Claude model can compare answers that aren't numbers.
  judge: boolean;
}) {
  // Kept while the form is open, so a double click can't start two tests.
  const [nonce] = useState(submission);
  const [problem, action, busy] = useActionState(addTest, "");
  const question = useRef<HTMLTextAreaElement>(null);
  const answer = useRef<HTMLTextAreaElement>(null);
  const [typed, setTyped] = useState(initial?.answer ?? "");
  // The browser can fill the boxes before this runs, such as after Back.
  useEffect(() => setTyped(answer.current?.value ?? ""), []);
  const fill = () => {
    question.current!.value = example.question;
    answer.current!.value = example.answer;
    setTyped(example.answer);
  };
  return (
    <form
      action={action}
      onSubmit={keepFields(action)}
      className="panel form ai-form"
    >
      <input type="hidden" name="submission" value={nonce} />
      <div>
        <label>
          Question
          <textarea
            ref={question}
            name="question"
            required
            maxLength={MAX_QUESTION}
            rows={7}
            defaultValue={initial?.question}
            placeholder="Something from your own field with one exact answer. Give every detail needed to work it out."
          />
        </label>
        {!initial && (
          <button type="button" className="secondary ai-example" onClick={fill}>
            Use an example
          </button>
        )}
      </div>
      <div>
        <label>
          Exact answer
          <textarea
            ref={answer}
            name="answer"
            required
            maxLength={MAX_ANSWER}
            rows={2}
            defaultValue={initial?.answer}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="2,184,341"
          />
        </label>
        <p className="mt-2" aria-live="polite">
          {!typed.trim()
            ? "The models being tested never see it."
            : readNumber(typed)
              ? "This is a number, so WorkBench compares it by exact value: 0.5 and 1/2 are the same."
              : judge
                ? `This isn’t a single number, so ${judgeModel.name} compares the two answers. You have the last word.`
                : "This isn’t a single number, so you compare the two answers yourself when they’re in."}
        </p>
      </div>
      <div>
        <label className="choice">
          <input
            type="checkbox"
            name="runCode"
            defaultChecked={initial?.runCode ?? true}
          />
          <span>AI may run code</span>
        </label>
        <p className="mt-2">
          It gets a small computer without internet access, so a long
          calculation doesn’t stop it. Turn this off to test thinking alone.
        </p>
      </div>
      {problem && !busy && <strong role="alert">{problem}</strong>}
      <button disabled={busy}>
        <Swords aria-hidden />
        {busy ? "Starting…" : "Test against AI"}
      </button>
    </form>
  );
}

// One button of a question's page. What the server refuses shows beside it.
export function ActionButton({
  id,
  operation,
  target,
  pending,
  className = "secondary",
  children,
}: {
  id: string;
  operation: "again" | "stop" | "solved" | "wrong" | "none" | "delete";
  target?: string;
  pending: string;
  className?: string;
  children: ReactNode;
}) {
  const [problem, action] = useActionState(changeTest, "");
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="operation" value={operation} />
      {target && <input type="hidden" name="target" value={target} />}
      <Submit pending={pending} className={className}>
        {children}
      </Submit>
      {problem && <strong role="alert">{problem}</strong>}
    </form>
  );
}

// How long a try has been going, counted on from the server's own clock.
export function Elapsed({ ms }: { ms: number }) {
  const [now, setNow] = useState(ms);
  useEffect(() => {
    const start = Date.now() - ms;
    const timer = setInterval(() => setNow(Date.now() - start), 1000);
    return () => clearInterval(timer);
  }, [ms]);
  return <span className="ai-time">{duration(now)}</span>;
}

// While models work on a question, load the page again when something about
// it changes. Nothing is asked while the page is hidden. A review is `quick`:
// it's usually done within two seconds.
export function Watch({
  id,
  stamp,
  quick = false,
}: {
  id: string;
  stamp: string;
  quick?: boolean;
}) {
  const router = useRouter();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let ended = false;
    let soon = quick ? 25 : 0;
    async function check() {
      clearTimeout(timer);
      if (ended || document.visibilityState !== "visible") return;
      try {
        const reply = await fetch("/api/ai-tests/" + id, {
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        });
        if (ended) return;
        // Signed out or deleted: the page itself says so.
        const gone = reply.status === 401 || reply.status === 404;
        if (gone || (reply.ok && (await reply.text()) !== stamp))
          router.refresh();
      } catch {
        // A dropped connection. The next check tries again.
      }
      clearTimeout(timer);
      if (!ended) timer = setTimeout(check, soon-- > 0 ? 400 : 5000);
    }
    timer = setTimeout(check, quick ? 400 : 2500);
    document.addEventListener("visibilitychange", check);
    return () => {
      ended = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [id, stamp, quick, router]);
  return null;
}
