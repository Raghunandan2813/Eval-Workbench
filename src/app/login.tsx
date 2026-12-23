"use client";
import Link from "next/link";
import { useActionState, useEffect, useRef, type ReactNode } from "react";
import { KeyRound, Layers, MailCheck } from "lucide-react";
import {
  createAccount,
  requestPasswordReset,
  resendConfirmation,
  signIn,
  signInWithGoogle,
  updatePassword,
  type EmailState,
} from "./session";
import { Submit } from "./submit";

// A page of its own, or a panel on the landing page, which has its own
// heading and brand.
function Shell({
  title,
  intro,
  children,
  embedded = false,
}: {
  title: string;
  intro: ReactNode;
  children: ReactNode;
  embedded?: boolean;
}) {
  if (embedded)
    return (
      <section
        className="panel form auth-panel"
        id="sign-in"
        aria-labelledby="sign-in-title"
      >
        <div className="auth-heading">
          <h2 id="sign-in-title">{title}</h2>
          <p>{intro}</p>
        </div>
        {children}
      </section>
    );
  return (
    <main className="auth">
      <div className="brand mb-8">
        <Layers />
        Eval Workbench
      </div>
      <div className="panel form">
        <div className="auth-heading">
          <h1>{title}</h1>
          <p>{intro}</p>
        </div>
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

function Confirmation({
  email,
  message,
  resend,
  embedded,
}: {
  email: string;
  message: string;
  resend: (form: FormData) => void;
  embedded: boolean;
}) {
  const instructions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    instructions.current?.focus();
  }, []);
  return (
    <Shell
      embedded={embedded}
      title="Check your email"
      intro={
        <>
          Confirmation address <b className="confirmation-address">{email}</b>
        </>
      }
    >
      <div className="auth-confirm" tabIndex={-1} ref={instructions}>
        <MailCheck aria-hidden />
        <p>
          Open the latest confirmation link in this browser to finish setting up
          your account.
        </p>
      </div>
      <p>
        Check your spam folder if you don't see it. If you already have an
        account, sign in or{" "}
        <Link className="accent" href="/forgot-password">
          reset your password
        </Link>
        .
      </p>
      <form action={resend}>
        <input type="hidden" name="email" value={email} />
        <Submit className="secondary" pending="Requesting email…">
          Resend confirmation email
        </Submit>
        {message && (
          <p className="auth-feedback" role="status">
            {message}
          </p>
        )}
      </form>
      {/* A full navigation also clears action state when the path is unchanged. */}
      <a className="btn" href="/sign-in">
        Back to sign in
      </a>
      <a className="accent auth-switch" href="/create-account">
        Use another email
      </a>
    </Shell>
  );
}

export function Login({
  google,
  notice = "",
  create = false,
  embedded = false,
}: {
  google: boolean;
  notice?: string;
  create?: boolean;
  // A panel on the landing page instead of a page of its own.
  embedded?: boolean;
}) {
  const [state, action] = useActionState<EmailState, FormData>(
    create ? createAccount : signIn,
    { email: "", error: notice },
  );
  const [problem, continueWithGoogle] = useActionState(signInWithGoogle, "");
  // Keep the resend action mounted even before JS loads on the first submission.
  const [resent, resend] = useActionState(resendConfirmation, {
    email: "",
    message: "",
  });
  if ("confirm" in state || resent.email)
    return (
      <Confirmation
        email={resent.email || state.email}
        message={resent.message}
        resend={resend}
        embedded={embedded}
      />
    );
  return (
    <Shell
      embedded={embedded}
      title={create ? "Create your account" : "Sign in"}
      intro={
        create
          ? "Set up a private workspace for your datasets and runs."
          : "Welcome back to your evaluation workspace."
      }
    >
      {(problem || state.error || resent.message) && (
        <p className="auth-error" role="alert">
          {problem || state.error || resent.message}
        </p>
      )}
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
          <div className="divider">or use your email</div>
        </>
      )}
      <form action={action}>
        <label>
          Email
          <input
            type="email"
            name="email"
            autoComplete="email"
            defaultValue={state.email}
            maxLength={254}
            required
          />
        </label>
        <div>
          <div className="password-label">
            <label htmlFor="account-password">
              {create ? "Choose a password" : "Password"}
            </label>
            {!create && (
              <Link className="accent" href="/forgot-password">
                Forgot password?
              </Link>
            )}
          </div>
          <input
            id="account-password"
            type="password"
            name="password"
            autoComplete={create ? "new-password" : "current-password"}
            minLength={10}
            maxLength={128}
            required
            aria-describedby={create ? "password-hint" : undefined}
          />
          {create && <p id="password-hint">Use 10–128 characters.</p>}
        </div>
        <Submit pending={create ? "Creating account…" : "Signing in…"}>
          {create ? "Create account" : "Sign in"}
        </Submit>
      </form>
      <p className="auth-switch">
        {create ? "Already have an account?" : "New to Eval Workbench?"}{" "}
        <Link className="accent" href={create ? "/sign-in" : "/create-account"}>
          {create ? "Sign in" : "Create account"}
        </Link>
      </p>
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
        <Link className="accent" href="/sign-in">
          Back to sign in
        </Link>
      </form>
    </Shell>
  );
}

export function ResetPassword({
  ready,
  email,
}: {
  ready: boolean;
  // The account the link belongs to. Someone could open a link that was
  // sent for another person's account, so the form says whose it is.
  email: string | null;
}) {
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
      {email && (
        <div className="auth-confirm">
          <KeyRound aria-hidden />
          <p>
            This changes the password for{" "}
            <b className="confirmation-address">{email}</b> If that isn't your
            email, close this page.
          </p>
        </div>
      )}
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
