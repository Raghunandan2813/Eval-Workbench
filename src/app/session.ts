"use server";
import {
  authClient,
  authSettings,
  clientAddress,
  cookieBase,
  flowName,
  googleEnabled,
  pkceClient,
  readRecovery,
  recoveryName,
  saveRecovery,
  sessionName,
  siteOrigin,
  startSession,
} from "@/lib/auth";
import { clearSignInFailures, requestGate, signInGate } from "@/lib/attempts";
import { beginGoogle, googleClient, googleCookie } from "@/lib/google-login";
import { accountsFull, accountsFullMessage } from "@/lib/db/accounts";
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

export type EmailState =
  | { email: string; error: string }
  | { email: string; confirm: true };

const credentials = z.object({ email, password });
const invalid = {
  email: "",
  error: "Enter a valid email and a password of 10–128 characters.",
};

export async function signIn(
  _: EmailState,
  form: FormData,
): Promise<EmailState> {
  const input = credentials.safeParse(Object.fromEntries(form));
  if (!input.success) return invalid;
  const address = input.data.email;
  const problem = (error: string) => ({ email: address, error });
  const ip = await clientAddress();
  const client = authClient(ip);
  const gate = await signInGate(address, ip);
  if (!gate.allowed)
    return problem(
      `Too many failed sign-in attempts. Try again in ${minutes(gate.retryAfter)} or reset your password.`,
    );
  const { data, error } = await client.auth.signInWithPassword(input.data);
  if (error?.code === "invalid_credentials") {
    await gate.failed();
    if (gate.remaining <= 0)
      return problem(
        `Incorrect email or password. Sign-in for this account is paused for ${minutes(gate.retryAfter)}. You can reset your password.`,
      );
    if (gate.remaining <= 2)
      return problem(
        `Incorrect email or password. ${gate.remaining} ${gate.remaining === 1 ? "attempt" : "attempts"} left before sign-in pauses for 15 minutes.`,
      );
    return problem("Incorrect email or password.");
  }
  if (error || !data.session) {
    await gate.released();
    if (error?.code === "email_not_confirmed")
      return { email: address, confirm: true };
    return problem(
      busy(error)
        ? "Sign-in is busy right now. Wait a minute and try again."
        : "Unable to sign in right now. Try again later.",
    );
  }
  await gate.succeeded();
  await startSession(data.session);
  redirect("/");
}

export async function createAccount(
  _: EmailState,
  form: FormData,
): Promise<EmailState> {
  const input = credentials.safeParse(Object.fromEntries(form));
  if (!input.success) return invalid;
  const address = input.data.email;
  const ip = await clientAddress();
  const wait = await requestGate("signup", address, ip);
  if (wait)
    return {
      email: address,
      error: `Too many sign-up attempts. Try again in ${minutes(wait)}.`,
    };

  if (await accountsFull())
    return { email: address, error: accountsFullMessage };
  const flow = (await authSettings()).autoConfirm ? null : pkceClient(ip);
  const client = flow?.client ?? authClient(ip);
  const { data, error } = await client.auth.signUp({
    ...input.data,
    options: {
      emailRedirectTo: (await siteOrigin()) + "/auth/callback?flow=signup",
    },
  });
  if (error)
    return {
      email: address,
      error: (await accountsFull())
        ? accountsFullMessage
        : signUpProblem(error),
    };
  if (data.session) {
    await startSession(data.session);
    redirect("/");
  }
  // Supabase can intentionally return the same response for existing users.
  // Never infer that a new account was created from this response alone.
  if (flow) await rememberConfirmation(flow.save());
  return { email: address, confirm: true };
}

async function rememberConfirmation(verifier: string) {
  (await cookies()).set(flowName("signup"), verifier, {
    ...cookieBase,
    maxAge: 60 * 60,
  });
}

export async function resendConfirmation(
  _: { email: string; message: string },
  form: FormData,
) {
  const address = email.safeParse(form.get("email"));
  if (!address.success)
    return { email: "", message: "Enter a valid email address." };
  return { email: address.data, message: await sendConfirmation(address.data) };
}

async function sendConfirmation(address: string) {
  const ip = await clientAddress();
  const wait = await requestGate("signup", address, ip);
  if (wait) return `Too many requests. Try again in ${minutes(wait)}.`;
  const { client, save } = pkceClient(ip);
  const { error } = await client.auth.resend({
    type: "signup",
    email: address,
    options: {
      emailRedirectTo: (await siteOrigin()) + "/auth/callback?flow=signup",
    },
  });
  // Keep the previous link usable if the provider rejects the resend.
  if (!error) await rememberConfirmation(save());
  else if (
    error.code !== "user_not_found" &&
    error.code !== "email_exists" &&
    error.code !== "user_already_exists"
  ) {
    return busy(error)
      ? "Please wait before requesting another email. Check your inbox and spam folder."
      : "We couldn't resend the email. Try again later.";
  }
  return "If your email needs confirmation, use the newest link in your inbox.";
}

function signUpProblem(error: AuthError) {
  if (error.code === "weak_password")
    return "Choose a stronger password. Avoid common or previously leaked passwords.";
  if (error.code === "user_already_exists" || error.code === "email_exists")
    return "An account with this email already exists. Sign in or reset your password.";
  if (error.code === "email_address_invalid")
    return "Check the email address or try another one.";
  if (error.code === "email_address_not_authorized")
    return "Email delivery is restricted for this address. Contact the workspace administrator.";
  if (
    error.code === "signup_disabled" ||
    error.code === "email_provider_disabled"
  )
    return "Creating accounts by email is currently disabled.";
  if (error.code === "over_email_send_rate_limit")
    return "The email limit has been reached. Check your inbox for a recent confirmation link or try again later.";
  if (busy(error))
    return "Too many sign-ups right now. Try again in a few minutes.";
  if (error.code === "captcha_failed")
    return "The sign-up security check failed. Contact the workspace administrator.";
  // The gateway can reject a request before Auth assigns an error code.
  // Never echo provider messages, which can include private information.
  const status = error.status;
  if (status === 401 || status === 403)
    return `The sign-up service denied access (HTTP ${status}). Contact the workspace administrator.`;
  if (status === 404)
    return "The sign-up service could not be found (HTTP 404). Contact the workspace administrator.";
  if (status === 0)
    return "We lost contact with the sign-up service. Check your inbox before trying again.";
  if (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 500 &&
    status <= 599
  )
    return `A service error interrupted sign-up (HTTP ${status}). Check your inbox before trying again. If this continues, contact the workspace administrator.`;
  return "We could not confirm your sign-up. Check your inbox. If no email arrives, contact the workspace administrator.";
}

// Google decides whether this is a new account or a returning one.
export async function signInWithGoogle() {
  if (!(await googleEnabled())) return "Google sign-in is not available.";
  const web = googleClient();
  if (web) {
    const { cookie, url } = beginGoogle(web);
    (await cookies()).set(googleCookie, cookie, { ...cookieBase, maxAge: 600 });
    redirect(url);
  }
  // Retain the existing provider flow until the web client is configured.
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

// Only the two account emails we send are accepted. Each hash is checked
// against its exact purpose. Never log a person into a workspace chosen by
// whoever sent a confirmation link.
export async function confirmAccountEmail(
  _: boolean,
  form: FormData,
): Promise<boolean> {
  const type = form.get("type");
  const hash = form.get("token_hash");
  const failed =
    type === "recovery"
      ? "/forgot-password?link=expired"
      : "/?auth=confirmation";
  if (
    (type !== "signup" && type !== "recovery") ||
    typeof hash !== "string" ||
    !/^[a-zA-Z0-9_-]{32,256}$/.test(hash)
  )
    redirect(failed);
  const client = authClient(await clientAddress());
  const session = await client.auth
    .verifyOtp({ type, token_hash: hash })
    .then(({ data }) => data.session)
    .catch(() => null);
  if (!session) redirect(failed);
  if (type === "recovery") {
    await saveRecovery(session);
    redirect("/reset-password");
  }
  // The confirmation session is never given to the browser.
  await client.auth.admin
    .signOut(session.access_token, "local")
    .catch(() => {});
  return true;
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
