"use server";
import { authClient, sessionName } from "@/lib/auth";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
export async function signIn(_: string, form: FormData) {
  const input = z
    .object({
      email: z.string().trim().email().max(254),
      password: z.string().min(10).max(128),
    })
    .safeParse(Object.fromEntries(form));
  if (!input.success)
    return "Enter a valid email and a password of 10–128 characters.";
  const client = authClient();
  const signup = form.get("mode") === "register";
  const { data, error } = signup
    ? await client.auth.signUp(input.data)
    : await client.auth.signInWithPassword(input.data);
  if (error)
    return "Unable to continue. Check your credentials and email confirmation or try later.";
  if (!data.session)
    return "Check your email to confirm your account, then sign in here.";
  (await cookies()).set(sessionName, data.session.access_token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: data.session.expires_in,
    path: "/",
  });
  redirect("/");
}
export async function signOut() {
  const jar = await cookies();
  const token = jar.get(sessionName)?.value;
  jar.delete(sessionName);
  if (token)
    await authClient()
      .auth.admin.signOut(token, "local")
      .catch(() => {});
  redirect("/");
}
