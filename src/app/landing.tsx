import Link from "next/link";
import { ArrowRight, Upload } from "lucide-react";
import { opus, sol } from "@/lib/ai-models";
import { formatCost, instantGraders } from "@/lib/eval";
import { GUEST_HOURS, GUEST_MAX_ROWS } from "@/lib/limits";
import { Brand, Cat } from "./brand";
import { Demo } from "./demo";
import { TryUpload } from "./forms";
import { Checks } from "./landing-checks";
import { dateRows, questions, runs, unbroken, wrongRows } from "./landing-data";
import { Flow } from "./landing-flow";
import { Rules } from "./landing-rules";
import { LandingRun } from "./landing-run";
import { Login } from "./login";
import { Theme } from "./theme";

// The first page for anyone signed out: ink on cream paper, with a cat that
// checks the answers. Under it a real run, how a test goes, the app itself,
// the ways to check an answer, what the run found, three of the app's rules
// to press, and where to start. The free try and the usual sign-in form come
// last, so every link and redirect that ends at "/" still finds them.

// What the two models are compared by.
const measures = [
  ["Passed", (_, i) => `${questions - flagged[i]} of ${questions}`],
  ["With the dates fixed", (r) => `${r.right} of ${questions}`],
  ["Time", (r) => r.seconds + " s"],
  ["Cost", (r) => formatCost(r.usd)],
] satisfies [string, (r: (typeof runs)[number], i: number) => string][];
const flagged = [wrongRows.length, dateRows.length];

const starts = [
  {
    who: "I run a support chatbot",
    text: `Put real questions and its answers in a CSV, and see which ones are wrong. The free try takes up to ${GUEST_MAX_ROWS} rows, with no account or API key. Connect your chatbot later, and Eval Workbench asks it the questions for you.`,
    link: "Check a CSV",
    href: "#try",
  },
  {
    who: "I’m choosing a model or a prompt",
    text: `Run two of them on the same questions and compare the answers side by side. It works with GPT, Claude, Gemini and ${unbroken("GPT-OSS")} models. You use your own API key, and its provider may charge you for the calls.`,
    link: "Create account",
    href: "/create-account",
  },
  {
    who: "I ship changes through GitHub",
    text: "Add one workflow file. Every pull request then asks your chatbot the same questions, and the check fails if the pass rate drops below your minimum.",
    link: "See how to set it up",
    href: "/guide#ci-cd",
  },
  {
    who: "I write hard questions for AI",
    text: `Give a question and its one exact answer. If ${unbroken(sol.name)} can’t solve it, ${unbroken(opus.name)} tries. They never see your answer. Both use your own API keys, so their providers charge you for the calls.`,
    link: "Create account",
    href: "/create-account",
  },
];

// A fresh visit starts at the top, so the browser draws the top first and lays
// out the parts far below one frame later. Not after a reload or Back, which
// need the page at its full height, or for a link to one of the parts. Coming
// back within the app doesn't run it.
const topFirst = `
if (performance.getEntriesByType("navigation")[0]?.type === "navigate" && !location.hash) {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = ".landing > :nth-child(n + 4) { content-visibility: hidden }";
  requestAnimationFrame(() => setTimeout(() => style.remove()));
}`;

export function Landing({
  google,
  notice,
}: {
  google: boolean;
  notice: string;
}) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: topFirst }} />
      <header className="topbar landing-bar landing-top">
        <Brand />
        <nav className="landing-nav" aria-label="On this page">
          <a href="#how">How it works</a>
          <a href="#tour">App tour</a>
          <a href="#results">Results</a>
          <Link href="/guide">Guide</Link>
        </nav>
        <span className="landing-actions">
          <Theme />
          <a className="btn secondary" href="#sign-in">
            Sign in
          </a>
          <Link className="btn phone-hidden" href="/create-account">
            Create account
          </Link>
        </span>
      </header>
      <main className="landing">
        <div className="landing-hero">
          <div>
            <h1>
              Who checks the{" "}
              <em>
                answer key?
                <svg
                  viewBox="0 0 380 27"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <path
                    d="M5 19C60 7 243 -4 365 11C308 6 194 3 97 14"
                    pathLength="1"
                  />
                </svg>
              </em>
            </h1>
            <p>
              Eval Workbench compares your chatbot’s replies with the answers
              you expect. Spot mistakes on either side.
            </p>
            <div className="landing-cta">
              <a className="btn" href="#tour">
                Try the demo
                <ArrowRight aria-hidden />
              </a>
              <a className="link-button" href="#try">
                <Upload aria-hidden />
                Check a CSV
              </a>
            </div>
          </div>
          <Cat />
        </div>

        <LandingRun />

        <section className="landing-split" aria-labelledby="how">
          <div>
            <h2 id="how">
              How it <em>works</em>
            </h2>
            <p>
              Eval Workbench sends each question in your file to your chatbot,
              then compares the reply with the answer you expect. The chatbot
              never sees the answer key.
            </p>
            <p>
              Fix the prompt or the key and ask the same questions again. GitHub
              can do that for you on every pull request.
            </p>
          </div>
          <Flow />
        </section>

        <Demo />

        <section aria-labelledby="checks">
          <h2 id="checks">
            Six ways to check <em>an answer</em>
          </h2>
          <p>
            Pick a rule and change the reply. The verdict comes from the app’s
            own grader. All six work on replies you already have. When Eval
            Workbench asks your chatbot itself, use {instantGraders.exact},{" "}
            {instantGraders.contains} or {instantGraders.json_valid}.
          </p>
          <Checks />
        </section>

        <section id="results" aria-labelledby="results-title">
          <h2 id="results-title">
            What the <em>{wrongRows.length} flags</em> told us
          </h2>
          <p>
            Both models answered the same {questions} questions. Fixing the
            answer key changed both scores.
          </p>
          <div className="landing-found">
            <div>
              <h3>
                <b>{dateRows.length}</b> mistakes in our file
              </h3>
              <p>
                The questions ask for a date as {unbroken(dateRows[0].got)}, but
                our file had {unbroken(dateRows[0].expected)}. Both models were
                marked wrong for {dateRows.length} correct replies. Here are
                four of them.
              </p>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Row</th>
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
                </tbody>
              </table>
            </div>
            <div>
              <h3>
                <b>{wrongRows.length - dateRows.length}</b> mistakes by a model
              </h3>
              <p>
                {runs[0].name} picked the wrong highest total, miscounted
                returned orders and added up units wrong. {runs[1].name} got all
                three right and cost about{" "}
                {Math.round(runs[1].usd / runs[0].usd)} times as much.
              </p>
              <table>
                <thead>
                  <tr>
                    <th scope="col">27 December 2026</th>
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
                      {runs.map((r, i) => (
                        <td key={r.name}>{value(r, i)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section aria-labelledby="rules">
          <h2 id="rules">
            Go on, <em>break it</em>
          </h2>
          <p>
            Press the buttons as often as you like. These are drawings of three
            rules in the app: nothing is sent, no model is asked, and time runs
            faster.
          </p>
          <Rules />
        </section>

        <section className="landing-split" aria-labelledby="who">
          <div>
            <h2 id="who">
              Where to <em>start</em>
            </h2>
            <p>Pick the task you’re working on.</p>
          </div>
          <div>
            {starts.map(({ who, text, link, href }, i) => (
              <details key={who} name="start" open={!i}>
                <summary>{who}</summary>
                <p>{text}</p>
                <Link className="link-button" href={href}>
                  {link}
                  <ArrowRight aria-hidden />
                </Link>
              </details>
            ))}
          </div>
        </section>

        <section aria-labelledby="start">
          <h2 id="start">
            Start with a file <em>you already have</em>
          </h2>
          <div className="landing-grid">
            <section id="try" className="panel try" aria-labelledby="try-title">
              <h3 id="try-title">Check a CSV</h3>
              <p>
                Upload your questions, the answers you expect and your chatbot’s
                saved replies. No account, API key or model call needed. We keep
                the file and its results for {GUEST_HOURS} hours. Sign in to
                keep them longer.
              </p>
              <TryUpload submission={crypto.randomUUID()} />
            </section>
            <Login google={google} notice={notice} embedded />
          </div>
        </section>
      </main>
      <footer className="landing-footer">
        <Brand />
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
