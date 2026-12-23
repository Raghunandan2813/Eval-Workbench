import Link from "next/link";
import {
  Bot,
  Database,
  GitCompareArrows,
  Layers,
  Play,
  Workflow,
} from "lucide-react";
import { GUEST_HOURS } from "@/lib/limits";
import { Demo } from "./demo";
import { TryUpload } from "./forms";
import { Login } from "./login";

// The first page for anyone signed out: what Eval Workbench does, a demo
// that shows each step in the app, a free try with one dataset, and the
// usual sign-in form, so every link and redirect that ends at "/" still
// finds it.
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
          <h1>Test your AI app&apos;s answers</h1>
          <p>
            Upload test questions with the answers you expect. Eval Workbench
            grades your app&apos;s answers, shows the pass rate and explains why
            each one passed or failed.
          </p>
          <div className="landing-cta">
            <a className="btn" href="#try">
              Try it free
            </a>
            <Link className="btn secondary" href="/create-account">
              Create account
            </Link>
          </div>
        </div>
        <Demo />
        <div className="landing-grid">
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
        <section className="landing-features" aria-labelledby="features-title">
          <h2 id="features-title">With an account</h2>
          <ul className="feature-list">
            <li>
              <b>
                <Database aria-hidden />
                Datasets
              </b>
              <p>
                CSV or JSON files with up to 10,000 test cases, several inputs
                and several correct answers.
              </p>
            </li>
            <li>
              <b>
                <Play aria-hidden />
                Model runs
              </b>
              <p>
                Send each question to GPT-OSS or Gemini with your prompt, on the
                workspace keys or your own.
              </p>
            </li>
            <li>
              <b>
                <Bot aria-hidden />
                Chatbot connections
              </b>
              <p>
                Send each question to your own chatbot and grade its replies.
              </p>
            </li>
            <li>
              <b>
                <GitCompareArrows aria-hidden />
                Compare
              </b>
              <p>Put two runs side by side to see which answers changed.</p>
            </li>
            <li>
              <b>
                <Workflow aria-hidden />
                CI/CD
              </b>
              <p>
                Make an access token and check a run from GitHub Actions on
                every pull request.
              </p>
            </li>
          </ul>
        </section>
        <footer className="landing-footer">
          <Link className="accent" href="/privacy">
            Privacy
          </Link>
        </footer>
      </main>
    </>
  );
}
