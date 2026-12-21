import { notFound, redirect } from "next/navigation";
import { account, googleEnabled } from "@/lib/auth";
import { Login } from "../login";

export const dynamic = "force-dynamic";
export const metadata = { title: "Create account · Eval Workbench" };

export default async function Page() {
  if (!process.env.SUPABASE_URL) notFound();
  if (await account()) redirect("/");
  return <Login create google={await googleEnabled()} />;
}
