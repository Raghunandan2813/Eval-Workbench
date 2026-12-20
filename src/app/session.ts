"use server";
import {
  authClient,
  clientAddress,
  cookieBase,
  flowName,
  googleEnabled,
  pkceClient,
  readRecovery,
  recoveryName,
  sessionName,
  siteOrigin,
  startSession,
} from "@/lib/auth";
import { clearSignInFailures, requestGate, signInGate } from "@/lib/attempts";
import type { AuthError } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(10).max(128);
const minutes = (seconds: number) => {
  const n = Math.max(1, Math.ceil(seconds / 60));
  return n + (n === 1 ? " minute" : " minutes");
};
const busy = (error: AuthError | null) =>
  error?.status === 429 || error?.code?.startsWith("over_");

export async function signIn(_: string, form: FormData) {
  const input = z
    .object({ email, password })
    .safeParse(Object.fromEntries(form));
  if (!input.success)
    return "Enter a valid email and a password of 10–128 characters.";
  const ip = await clientAddress();
  const client = authClient(ip);
  if (form.get("mode") === "register") {
    const wait = await requestGate("signup", input.data.email, ip);
    if (wait)
      return `Too many sign-up attempts. Try again in ${minutes(wait)}.`;
    const { data, error } = await client.auth.signUp(input.data);
    if (error) return signUpProblem(error);
    if (!data.session)
      return "Check your email to confirm your account, then sign in here.";
    await startSession(data.session);
    redirect("/");
  }
  const gate = await signInGate(input.data.email, ip);
  if (!gate.allowed)
    return `Too many failed sign-in attempts. Try again in ${minutes(gate.retryAfter)} or reset your password.`;
  const { data, error } = await client.auth.signInWithPassword(input.data);
  if (error?.code === "invalid_credentials") {
    await gate.failed();
    if (gate.remaining <= 0)
      return `Incorrect email or password. Sign-in for this account is paused for ${minutes(gate.retryAfter)}. You can reset your password.`;
    if (gate.remaining <= 2)
      return `Incorrect email or password. ${gate.remaining} ${gate.remaining === 1 ? "attempt" : "attempts"} left before sign-in pauses for 15 minutes.`;
    return "Incorrect email or password.";
  }
  if (error || !data.session) {
    await gate.released();
    if (error?.code === "email_not_confirmed")
      return "Confirm your email address first. Check your inbox for the link.";
    return busy(error)
      ? "Sign-in is busy right now. Wait a minute and try again."
      : "Unable to sign in right now. Try again later.";
  }
  await gate.succeeded();
  await startSession(data.session);
  redirect("/");
}

function signUpProblem(error: AuthError) {
  if (error.code === "weak_password")
    return "Choose a stronger password. Avoid common or previously leaked passwords.";
  if (error.code === "user_already_exists" || error.code === "email_exists")
    return "An account with this email already exists. Sign in or reset your password.";
  if (error.code === "signup_disabled") return "New sign-ups are closed.";
  if (busy(error))
    return "Too many sign-ups right now. Try again in a few minutes.";
  return "Unable to create the account right now. Try again later.";
}

// Google decides whether this is a new account or a returning one.
export async function signInWithGoogle() {
  if (!(await googleEnabled())) return "Google sign-in is not available.";
  const { client, save } = pkceClient(await clientAddress());
  const { data, error } = await client.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: (await siteOrigin()) + "/auth/callback?flow=google",
      skipBrowserRedirect: true,
    },
  });
  if (error || !data.url)
    return "Google sign-in is unavailable right now. Try again later.";
  (await cookies()).set(flowName("google"), save(), {
    ...cookieBase,
    maxAge: 10 * 60,
  });
  redirect(data.url);
}

const sent =
  "If an account exists for that email, a reset link is on its way. Open the newest link in this browser within an hour.";
export async function requestPasswordReset(_: string, form: FormData) {
  const input = email.safeParse(form.get("email"));
  if (!input.success) return "Enter a valid email address.";
  const ip = await clientAddress();
  const wait = await requestGate("reset", input.data, ip);
  if (wait) return `Too many reset requests. Try again in ${minutes(wait)}.`;
  const { client, save } = pkceClient(ip);
  const { error } = await client.auth.resetPasswordForEmail(input.data, {
    redirectTo: (await siteOrigin()) + "/auth/callback?flow=recovery",
  });
  if (error) {
    // Supabase refuses a repeat within a minute only for existing accounts.
    // Reply as for a success so the answer never reveals an account, and keep
    // the earlier cookie so the link already sent still works.
    if (error.message.includes("only request this after")) return sent;
    return busy(error)
      ? "Too many reset emails are being sent right now. Try again in a few minutes."
      : "Unable to send the email right now. Try again later.";
  }
  (await cookies()).set(flowName("recovery"), save(), {
    ...cookieBase,
    maxAge: 60 * 60,
  });
  return sent;
}

export async function updatePassword(_: string, form: FormData) {
  const input = z
    .object({ password, confirm: z.string() })
    .safeParse(Object.fromEntries(form));
  if (!input.success) return "Use 10–128 characters.";
  if (input.data.password !== input.data.confirm)
    return "The two passwords do not match.";
  const jar = await cookies();
  const tokens = readRecovery(jar.get(recoveryName)?.value);
  const expired =
    "This reset link has expired. Request a new one from the sign-in page.";
  if (!tokens) return expired;
  const client = authClient(await clientAddress());
  const { data, error: sessionError } = await client.auth.setSession(tokens);
  if (sessionError || !data.session) {
    jar.delete(recoveryName);
    return expired;
  }
  const { error } = await client.auth.updateUser({
    password: input.data.password,
  });
  if (error)
    return error.code === "same_password"
      ? "Choose a password you have not used for this account before."
      : error.code === "weak_password"
        ? "Choose a stronger password. Avoid common or previously leaked passwords."
        : busy(error)
          ? "Too many requests right now. Wait a minute and try again."
          : "Unable to update the password right now. Try again later.";
  // Anyone else signed in to this account must sign in again.
  await client.auth.admin
    .signOut(data.session.access_token, "others")
    .catch(() => {});
  if (data.session.user.email)
    await clearSignInFailures(data.session.user.email.toLowerCase());
  jar.delete(recoveryName);
  await startSession(data.session);
  redirect("/");
}

export async function signOut() {
  const jar = await cookies();
  const token = jar.get(sessionName)?.value;
  jar.delete(sessionName);
  if (token)
    await authClient(await clientAddress())
      .auth.admin.signOut(token, "local")
      .catch(() => {});
  redirect("/");
}
