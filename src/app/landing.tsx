import Link from "next/link";
import { ArrowRight, Layers } from "lucide-react";
import { opus, sol } from "@/lib/ai-models";
import { formatCost, instantGraderKinds, instantGraders } from "@/lib/eval";
import { GUEST_HOURS, GUEST_MAX_ROWS } from "@/lib/limits";
import { rowReason } from "@/lib/why";
import { Demo } from "./demo";
import { TryUpload } from "./forms";
import { Checks } from "./landing-checks";
import { dateRows, questions, runs, unbroken, wrongRows } from "./landing-data";
import { Flow } from "./landing-flow";
import { LandingRun } from "./landing-run";
import { Login } from "./login";

// The first page for anyone signed out. What the app does stays on the left
// with a real run (landing-run.tsx); on the right, that run's wrong answers,
// how a test goes, the app itself, the ways to check an answer, what the run
// found, and where to start. The free try and the usual sign-in form come
// last, so every link and redirect that ends at "/" still finds them.

// What the two models are compared by.
const measures = [
  ["Right", (r) => `${r.right} of ${questions}`],
  ["Time", (r) => r.seconds + " s"],
  ["Cost", (r) => formatCost(r.usd)],
] satisfies [string, (r: (typeof runs)[number]) => string][];

const starts = [
  {
    who: "You run a support chatbot",
    text: `Put real questions and its answers in a CSV, and see which ones are wrong. The free try takes up to ${GUEST_MAX_ROWS} rows, with no account or API key. Connect your chatbot later, and Eval Workbench asks it the questions for you.`,
    link: "Check a file",
    href: "#try",
  },
  {
    who: "You’re choosing a model or a prompt",
    text: `Run two of them on the same questions and compare the answers side by side. It works with GPT, Claude, Gemini and ${unbroken("GPT-OSS")} models, with your own API key.`,
    link: "Create account",
    href: "/create-account",
  },
  {
    who: "You ship from GitHub",
    text: "Add one workflow file. Every pull request then asks your chatbot the same questions, and the check fails if the pass rate drops below your minimum.",
    link: "See how to set it up",
    href: "/guide#ci-cd",
  },
  {
    who: "You write hard questions for AI",
    text: `Give a question and its one exact answer. If ${unbroken(sol.name)} can’t solve it, ${unbroken(opus.name)} tries. They never see your answer.`,
    link: "Create account",
    href: "/create-account",
  },
];

// Why a reply of that run passed or failed, as its own page says it.
const why = (state: "Passed" | "Failed") =>
  rowReason({ grader: "exact", model: "", prompt: "" }, state, 1);

export function Landing({
  google,
  notice,
}: {
  google: boolean;
  notice: string;
}) {
  return (
    <>
      <header className="topbar landing-bar landing-top">
        <span className="brand">
          <Layers />
          Eval Workbench
        </span>
        <nav className="landing-nav" aria-label="On this page">
          <a href="#how">How it works</a>
          <a href="#results">Real results</a>
          <a href="#who">Who it’s for</a>
          <Link href="/guide">Guide</Link>
        </nav>
        <span className="landing-actions">
          <a className="btn secondary phone-hidden" href="#sign-in">
            Sign in
          </a>
          <Link className="btn" href="/create-account">
            Create account
          </Link>
        </span>
      </header>
      <LandingRun
        why={{ Passed: why("Passed"), Failed: why("Failed") }}
        intro={
          <div className="landing-intro">
            <h1>Find your chatbot’s wrong answers before your customers do</h1>
            <p>
              Upload real questions with the answers you expect. Eval Workbench
              asks your chatbot, checks every reply and shows you which ones are
              wrong and why.
            </p>
            <p>For support teams, developers and anyone choosing a model.</p>
            <div className="landing-cta">
              <a className="btn" href="#try">
                Try it free
              </a>
              <Link className="btn secondary" href="/create-account">
                Connect your chatbot
              </Link>
            </div>
            <small>
              The free try checks a CSV you already have, with no account or API
              key.
              {/* A phone's top bar has no room for Sign in, and the form is
                  at the bottom of the page. */}
              <span className="landing-signin">
                Already have an account? <a href="#sign-in">Sign in</a>
              </span>
            </small>
          </div>
        }
      >
        <section aria-labelledby="how">
          <h2 id="how">How it works</h2>
          <p>
            Eval Workbench sends every question in your file to your chatbot and
            compares the reply with the answer you expect. Fix what was wrong,
            ask the same questions again and see what changed. GitHub can do
            that for you on every pull request.
          </p>
          <Flow />
        </section>

        <Demo />

        <section aria-labelledby="checks">
          <h2 id="checks">
            {instantGraderKinds.length} ways to check an answer
          </h2>
          <p>
            All of them work on a file that already has the replies. When Eval
            Workbench asks your chatbot itself, use {instantGraders.exact},{" "}
            {instantGraders.contains} or {instantGraders.json_valid}. A question
            can have more than one right answer.
          </p>
          <Checks />
        </section>

        <section id="results" aria-labelledby="results-title">
          <h2 id="results-title">
            What the {wrongRows.length} wrong answers told us
          </h2>
          <div className="cells">
            <div>
              <h3>{dateRows.length} were our own mistake</h3>
              <p>
                The questions ask for a date as {unbroken(dateRows[0].got)}, but
                our file had {unbroken(dateRows[0].expected)}. Both models were
                marked wrong for {dateRows.length} correct replies. It was the
                file that needed fixing, not the AI.
              </p>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Question</th>
                    <th scope="col">Our file</th>
                    <th scope="col">Both models</th>
                  </tr>
                </thead>
                <tbody>
                  {dateRows.slice(-4).map((r) => (
                    <tr key={r.row}>
                      <td>{r.row}</td>
                      <td>{r.expected}</td>
                      <td>{r.got}</td>
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={3}>
                      and {dateRows.length - 4} more like these
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div>
              <h3>{wrongRows.length - dateRows.length} were real mistakes</h3>
              <p>
                {runs[0].name} picked the wrong highest total, miscounted
                returned orders and added up units wrong. {runs[1].name} got all
                three right, for {Math.round(runs[1].usd / runs[0].usd)} times
                the price.
              </p>
              <table>
                <thead>
                  <tr>
                    <th scope="col">With the dates fixed</th>
                    {runs.map((r) => (
                      <th key={r.name} scope="col">
                        {r.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {measures.map(([name, value]) => (
                    <tr key={name}>
                      <th scope="row">{name}</th>
                      {runs.map((r) => (
                        <td key={r.name}>{value(r)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section aria-labelledby="who">
          <h2 id="who">Who it’s for and where to start</h2>
          <dl className="cells landing-who">
            {starts.map(({ who, text, link, href }) => (
              <div key={who}>
                <dt>{who}</dt>
                <dd>{text}</dd>
                <dd>
                  <Link href={href}>
                    {link}
                    <ArrowRight aria-hidden />
                  </Link>
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="start">
          <h2 id="start">Start with a file you already have</h2>
          <div className="landing-grid">
            <section id="try" className="panel try" aria-labelledby="try-title">
              <h2 id="try-title">Try it without an account</h2>
              <p>
                Upload a CSV that already has your app&apos;s answers and grade
                it right away, with no model or API key. We delete the file and
                its results after {GUEST_HOURS} hours. Create an account or sign
                in to keep them.
              </p>
              <TryUpload submission={crypto.randomUUID()} />
            </section>
            <Login google={google} notice={notice} embedded />
          </div>
        </section>
      </LandingRun>
      <footer className="landing-footer">
        <span className="brand">
          <Layers />
          Eval Workbench
        </span>
        <nav aria-label="Footer">
          <a href="#how">How it works</a>
          <a href="#try">Free try, up to {GUEST_MAX_ROWS} rows</a>
          <Link href="/guide">Guide</Link>
          <Link href="/privacy">Privacy</Link>
          <a href="#sign-in">Sign in</a>
        </nav>
      </footer>
    </>
  );
}
