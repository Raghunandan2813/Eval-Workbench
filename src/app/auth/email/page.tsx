import { notFound } from "next/navigation";
import { EmailLink } from "@/app/login";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Account email · Eval Workbench",
  robots: { index: false },
};

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ type?: string }>;
}) {
  if (!process.env.SUPABASE_URL) notFound();
  const { type } = await searchParams;
  if (type !== "recovery" && type !== "signup") notFound();
  return <EmailLink recovery={type === "recovery"} />;
}
