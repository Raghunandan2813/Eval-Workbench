"use client";
import Link from "next/link";
import { useActionState, type ReactNode } from "react";
import { Layers } from "lucide-react";
import {
  requestPasswordReset,
  signIn,
  signInWithGoogle,
  updatePassword,
} from "./session";
import { Submit } from "./submit";

function Shell({
  title,
  intro,
  children,
}: {
  title: string;
  intro: string;
  children: ReactNode;
}) {
  return (
    <main className="auth">
      <div className="brand mb-8">
        <Layers />
        Eval Workbench
      </div>
      <div className="panel form">
        <h1>{title}</h1>
        <p>{intro}</p>
        {children}
      </div>
    </main>
  );
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden>
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export function Login({ google, notice }: { google: boolean; notice: string }) {
  const [message, action] = useActionState(signIn, notice);
  const [problem, continueWithGoogle] = useActionState(signInWithGoogle, "");
  return (
    <Shell
      title="Sign in"
      intro="Keep your datasets, prompts and results in your own workspace."
    >
      {google && (
        <>
          <form action={continueWithGoogle}>
            <Submit
              name="provider"
              value="google"
              className="secondary google"
              pending="Opening Google…"
            >
              <GoogleMark />
              Continue with Google
            </Submit>
          </form>
          {problem && <p role="alert">{problem}</p>}
          <div className="divider">or use your email</div>
        </>
      )}
      <form action={action}>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <label>
          Password
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            minLength={10}
            maxLength={128}
            required
            placeholder="At least 10 characters"
          />
        </label>
        <Link className="accent forgot" href="/forgot-password">
          Forgot password?
        </Link>
        <p aria-live="polite">{message}</p>
        <Submit name="mode" value="login" pending="Signing in…">
          Sign in
        </Submit>
        <Submit
          className="secondary"
          name="mode"
          value="register"
          pending="Creating account…"
        >
          Create account
        </Submit>
      </form>
    </Shell>
  );
}

export function ForgotPassword({ expired }: { expired: boolean }) {
  const [message, action] = useActionState(
    requestPasswordReset,
    expired
      ? "That reset link has expired, was already used or was opened in a different browser. Request a new one below."
      : "",
  );
  return (
    <Shell
      title="Reset your password"
      intro="Enter the email for your account. We will send a link to choose a new password."
    >
      <form action={action}>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <p aria-live="polite">{message}</p>
        <Submit pending="Sending…">Send reset link</Submit>
        <Link className="accent" href="/">
          Back to sign in
        </Link>
      </form>
    </Shell>
  );
}

export function ResetPassword({ ready }: { ready: boolean }) {
  const [message, action] = useActionState(updatePassword, "");
  if (!ready)
    return (
      <Shell
        title="Link expired"
        intro="This reset link has expired, was already used or was opened in a different browser."
      >
        <Link className="btn" href="/forgot-password">
          Request a new link
        </Link>
      </Shell>
    );
  return (
    <Shell
      title="Choose a new password"
      intro="Use 10–128 characters. Other devices signed in to this account will be signed out."
    >
      <form action={action}>
        <label>
          New password
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            minLength={10}
            maxLength={128}
            required
          />
        </label>
        <label>
          Confirm new password
          <input
            type="password"
            name="confirm"
            autoComplete="new-password"
            minLength={10}
            maxLength={128}
            required
          />
        </label>
        <p aria-live="polite">{message}</p>
        <Submit pending="Saving…">Save password and sign in</Submit>
      </form>
    </Shell>
  );
}
