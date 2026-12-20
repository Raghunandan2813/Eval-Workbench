import { notFound } from "next/navigation";
import { ForgotPassword } from "../login";
export const dynamic = "force-dynamic";
export const metadata = { title: "Reset password · Eval Workbench" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ link?: string }>;
}) {
  if (!process.env.SUPABASE_URL) notFound();
  return <ForgotPassword expired={(await searchParams).link === "expired"} />;
}
