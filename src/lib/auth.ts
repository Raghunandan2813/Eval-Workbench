import { workspaceAccess } from "./access";
import { cookies, headers } from "next/headers";
import { createClient } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
export const sessionName = "ew-session";
export function authClient() {
  const url = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key || !process.env.DATABASE_URL)
    throw Error("Configure Supabase Auth and DATABASE_URL together.");
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}
export async function account() {
  if (!process.env.DATABASE_URL) {
    const host = (await headers()).get("host") || "";
    if (
      process.env.VERCEL ||
      process.env.SUPABASE_URL ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
      (process.env.NODE_ENV === "production" && process.env.LOCAL_DEMO !== "1")
    )
      throw Error("Hosted workspaces require a database and authentication.");
    return { id: "local", email: "Local storage", access: workspaceAccess({}) };
  }
  const client = authClient();
  const token = (await cookies()).get(sessionName)?.value;
  if (!token) return null;
  const {
    data: { user },
  } = await client.auth.getUser(token);
  return user?.email_confirmed_at
    ? {
        id: user.id,
        email: user.email,
        access: workspaceAccess(user.app_metadata),
      }
    : null;
}
export async function requiredAccount() {
  const user = await account();
  if (!user) redirect("/");
  return user;
}
