import type { Metadata } from "next";
import Link from "next/link";
import { Brand } from "../brand";

export const metadata: Metadata = { title: "Privacy policy · Eval Workbench" };

// Public page, linked from the Google sign-in branding settings. The contact
// address comes from SUPPORT_EMAIL so no personal email lives in the repo.
export default function Privacy() {
  const contact = process.env.SUPPORT_EMAIL?.trim();
  return (
    <main>
      <Link href="/" className="mb-8 flex justify-center">
        <Brand />
      </Link>
      <article className="panel mx-auto max-w-[720px] space-y-4 p-6 sm:p-8">
        <h1>Privacy policy</h1>
        <p>Last updated 28 December 2026</p>
        <p>
          Eval Workbench lets you test AI prompts and models against your own
          datasets. This page explains what the site collects, why, and who it
          is shared with.
        </p>

        <h2>What we collect</h2>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <b>Account details.</b> Your email address and, if you set one, your
            password, which is stored only as a secure hash. If you sign in with
            Google, Google shares your basic profile (name, email address and
            profile picture); the site uses only your email address. We use it
            to sign you in, send account emails such as confirmations and
            password resets, and show which account you are signed in with.
          </li>
          <li>
            <b>What you add.</b> The datasets you upload, the prompts and
            settings you choose, the questions you test against AI, your tasks
            with their answers, rubrics and files, and the results. Each review
            of a task keeps a copy of it, with its files, until you delete the
            task.
          </li>
          <li>
            <b>Your API keys.</b> If you save your own Groq, Google Gemini,
            OpenAI or Anthropic key, it is encrypted (AES-256-GCM) before it is
            stored and is used only for your runs and tests. You can remove it
            at any time.
          </li>
          <li>
            <b>Abuse protection.</b> We count sign-in, sign-up and
            password-reset attempts, and free tries without an account. These
            counters keep a hash of the email or IP address, never the address
            itself, and are deleted after their time window ends. We also count
            uploads and runs per account to apply daily limits.
          </li>
        </ul>

        <h2>Cookies</h2>
        <p>
          We use only the cookies needed to sign you in, keep you signed in and
          finish a password reset. If you try the site without an account, one
          more cookie keeps your free dataset yours for 24 hours: the dataset
          and its results are then deleted, or move into your account if you
          sign in. Scripts on the page cannot read these cookies. Your browser
          also keeps how you like the pages to look: light or dark, and the menu
          open or closed. We do not use analytics, advertising or tracking
          cookies.
        </p>

        <h2>Who we share it with</h2>
        <p>
          We do not sell your information or use it for advertising. We share it
          only with the services that run the site:
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <b>Supabase</b> stores your account and data and handles sign-in. It
            receives your IP address so its own abuse limits work.
          </li>
          <li>
            <b>Vercel</b> hosts the site and processes every request, including
            your IP address.
          </li>
          <li>
            <b>Google</b>, if you choose to sign in with Google.
          </li>
          <li>
            <b>Our email provider</b> delivers account emails, so it receives
            your email address.
          </li>
          <li>
            <b>Groq or Google Gemini.</b> When you start a model run, your
            prompt and the dataset inputs are sent to the provider you pick so
            it can generate answers. They handle that data under their own
            terms.
          </li>
          <li>
            <b>OpenAI and Anthropic.</b> When you start a run on one of their
            models, your prompt and the dataset inputs are sent to that company
            with your own key. When you use Test against AI, your question is
            sent to them with your own key. When the two answers aren’t numbers,
            both answers are also sent to Anthropic to compare them. When you
            check a task or let AI try it, its text and files, your answer and
            your rubric are sent to them with your own keys. When AI runs code,
            it runs on their computers, and Anthropic can keep the files there
            for up to 30 days. They handle that data under their own terms.
          </li>
        </ul>

        <h2>Keeping and deleting data</h2>
        <p>
          We keep your account and workspace while your account exists. Other
          users cannot see your workspace, and connections to the site and to
          these services are encrypted. To delete your account or data, or to
          ask what we hold about you, contact us below.
        </p>

        <h2>Children</h2>
        <p>Eval Workbench is not meant for children under 13.</p>

        <h2>Changes</h2>
        <p>
          If this policy changes, we will update this page and the date at the
          top.
        </p>

        <h2>Contact</h2>
        <p>
          {contact ? (
            <>
              Questions or requests? Email{" "}
              <a className="accent" href={`mailto:${contact}`}>
                {contact}
              </a>
              .
            </>
          ) : (
            "Questions or requests? Contact the team that runs this site."
          )}
        </p>
      </article>
    </main>
  );
}
