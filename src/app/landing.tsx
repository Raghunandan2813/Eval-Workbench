import Link from "next/link";
import {
  Bot,
  Database,
  FileCheck2,
  GitCompareArrows,
  GitPullRequest,
  History,
  Layers,
  PenLine,
  Scale,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { GUEST_HOURS, GUEST_MAX_ROWS, MAX_CASES } from "@/lib/limits";
import { Carousel } from "./carousel";
import { Demo } from "./demo";
import { TryUpload } from "./forms";
import { Login } from "./login";

// The first page for anyone signed out: what Eval Workbench does, beside a
// small example of its results, a demo that plays through the app, real
// reasons to use it, how its parts work together, then the free try with
// one dataset beside the usual sign-in form, so every link and redirect
// that ends at "/" still finds it.

// Three rows of public/sample-outputs.csv, graded as the app grades them
// with Contains, in the words of its side panel (src/lib/why.ts).
const example = [
  {
    question: "What is the capital of France?",
    expected: "Paris",
    got: "Paris",
  },
  {
    question: "Which planet is the largest?",
    expected: "Jupiter",
    got: "Saturn",
    why: "Contains: the answer doesn’t include the expected answer.",
  },
  {
    question: "What is the boiling point of water in Celsius?",
    expected: "100",
    got: "100 degrees",
  },
];

type Use = {
  production?: boolean;
  icon: LucideIcon;
  title: string;
  text: string;
  // The pages and buttons it goes through, named as the app names them,
  // so a visitor finds them after signing up.
  path: string[];
};
const uses: Use[] = [
  {
    icon: FileCheck2,
    title: "You already have your app’s answers",
    text: "Upload them in a CSV with the questions and the correct answers. Every answer is graded in seconds, with no model or API key. This works in the free try.",
    path: ["Datasets", "Grade now", "Runs"],
  },
  {
    icon: PenLine,
    title: "You changed a prompt",
    text: "Did the answers get better or worse? Grade the old and the new answers on the same questions and see each change side by side.",
    path: ["Datasets", "Runs", "Compare"],
  },
  {
    icon: Scale,
    title: "You’re choosing a model",
    text: "Send the same questions to GPT-OSS or Gemini, then compare pass rates and response times before you decide.",
    path: ["Datasets", "New run", "Compare"],
  },
  {
    production: true,
    icon: Bot,
    title: "You run a support chatbot",
    text: "Connect it by its API address. Eval Workbench asks it your test questions, grades the replies and shows how fast it answered.",
    path: ["Connections", "New run", "Runs"],
  },
  {
    production: true,
    icon: GitPullRequest,
    title: "You ship changes every week",
    text: "Add one workflow file to GitHub. Each pull request tests your chatbot, and the check fails when the pass rate drops below your minimum.",
    path: ["Connections", "CI/CD", "GitHub"],
  },
];

// The app's main parts in the order they feed each other, with the side
// menu's icons, so the page and the app look alike.
const parts: { icon: LucideIcon; name: string; text: string }[] = [
  {
    icon: Database,
    name: "Datasets",
    text: `Your questions and their correct answers, from a CSV or JSON file with up to ${MAX_CASES.toLocaleString("en-US")} rows. Add your app’s answers too, if you have them.`,
  },
  {
    icon: History,
    name: "Runs",
    text: "Grade the answers in your file, or let a model or your chatbot answer first. Each run shows the pass rate and why each failed answer failed.",
  },
  {
    icon: GitCompareArrows,
    name: "Compare",
    text: "Two runs side by side, such as the old and the new prompt, show which answers got better or worse.",
  },
  {
    icon: Workflow,
    name: "CI/CD",
    text: "The same test runs on every GitHub pull request, and the check fails when the pass rate drops below your minimum.",
  },
];

export function Landing({
  google,
  notice,
}: {
  google: boolean;
  notice: string;
}) {
  return (
    <>
      <header className="topbar landing-bar">
        <span className="brand">
          <Layers />
          Eval Workbench
        </span>
        <span className="landing-actions">
          <a className="btn secondary phone-hidden" href="#sign-in">
            Sign in
          </a>
          <Link className="btn" href="/create-account">
            Create account
          </Link>
        </span>
      </header>
      <main className="landing">
        <div className="landing-intro">
          <div className="landing-text">
            <h1>Find the questions your chatbot gets wrong</h1>
            <p className="landing-lead">
              Upload a CSV of real questions and the answers you expect. Eval
              Workbench grades every reply from your chatbot or a model, shows
              which ones failed and why, and tells you when a new prompt makes
              things worse.
            </p>
            <div className="landing-cta">
              <a className="btn" href="#try">
                Try it free
              </a>
              <Link className="btn secondary" href="/create-account">
                Create account
              </Link>
            </div>
            <p className="landing-note">
              The free try grades up to {GUEST_MAX_ROWS} rows you already have.
              No account or API key needed.
            </p>
            {/* A phone's top bar has no room for Sign in, and the form is at
                the bottom of the page. */}
            <p className="landing-signin">
              Already have an account? <a href="#sign-in">Sign in</a>
            </p>
          </div>
          <figure className="landing-example">
            <figcaption>
              <span>Example: the sample CSV, graded with Contains</span>
              <b>4 of 5 passed</b>
            </figcaption>
            <ul>
              {example.map(({ question, expected, got, why }) => (
                <li key={question}>
                  <p className="example-question">
                    {question}
                    <span className={why ? "Failed" : "Passed"}>
                      {why ? "Failed" : "Passed"}
                    </span>
                  </p>
                  <p>
                    Expected <b>{expected}</b> · Your app said <b>{got}</b>
                  </p>
                  {why && <p className="example-why">{why}</p>}
                </li>
              ))}
            </ul>
          </figure>
        </div>
        <Demo />
        <section className="uses reveal" aria-labelledby="uses-title">
          <Carousel
            label="Ways to use Eval Workbench"
            back="Previous uses"
            forward="More uses"
            head={
              <div className="landing-head">
                <h2 id="uses-title">What you can use it for</h2>
                <p>
                  From a quick check while you build to a chatbot your customers
                  use every day.
                </p>
              </div>
            }
          >
            <ul className="use-list">
              {uses.map(({ production, icon: Icon, title, text, path }) => (
                <li key={title} className="use">
                  <span
                    className="use-tag"
                    data-production={production ? "" : undefined}
                  >
                    {production ? "In production" : "Everyday"}
                  </span>
                  <h3>
                    <Icon aria-hidden />
                    {title}
                  </h3>
                  <p>{text}</p>
                  <ol className="use-path" aria-label="Where in the app">
                    {path.map((place) => (
                      <li key={place}>
                        <span>{place}</span>
                      </li>
                    ))}
                  </ol>
                </li>
              ))}
            </ul>
          </Carousel>
        </section>
        <section className="flow reveal" aria-labelledby="flow-title">
          <div className="landing-head center">
            <h2 id="flow-title">How the parts work together</h2>
            <p>
              Each part uses the one before it, so your questions become a test
              you can run again after every change.
            </p>
          </div>
          <div className="flow-diagram">
            <span className="flow-line" aria-hidden="true">
              <span />
            </span>
            <ol className="flow-steps">
              {parts.map(({ icon: Icon, name, text }) => (
                <li key={name}>
                  <span className="flow-node">
                    <Icon aria-hidden />
                  </span>
                  <h3>{name}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
          </div>
          <p className="flow-note">
            The free try grades answers you already have, up to {GUEST_MAX_ROWS}{" "}
            rows. Models, chatbots and CI/CD need an account.{" "}
            <Link href="/guide">Read the guide</Link> for every step, with
            examples.
          </p>
        </section>
        <div className="landing-grid reveal">
          <section id="try" className="panel try" aria-labelledby="try-title">
            <h2 id="try-title">Try it without an account</h2>
            <p>
              Upload a CSV that already has your app&apos;s answers and grade it
              right away, with no model or API key. We delete the file and its
              results after {GUEST_HOURS} hours. Create an account or sign in to
              keep them.
            </p>
            <TryUpload submission={crypto.randomUUID()} />
          </section>
          <Login google={google} notice={notice} embedded />
        </div>
        <footer className="landing-footer">
          <Link className="accent" href="/guide">
            Guide
          </Link>
          <Link className="accent" href="/privacy">
            Privacy
          </Link>
        </footer>
      </main>
    </>
  );
}
