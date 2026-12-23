import { notFound, redirect } from "next/navigation";
import { account, googleEnabled } from "@/lib/auth";
import { Login } from "../login";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in · Eval Workbench" };

// The sign-in form on its own. The landing page shows the same form, but a
// visitor with a free dataset sees that dataset at "/" instead.
export default async function Page() {
  if (!process.env.SUPABASE_URL) notFound();
  if (await account()) redirect("/");
  return <Login google={await googleEnabled()} />;
}
