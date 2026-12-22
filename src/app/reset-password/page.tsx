import { notFound } from "next/navigation";
import { cookies } from "next/headers";
import { readRecovery, recoveryName, tokenEmail } from "@/lib/auth";
import { ResetPassword } from "../login";
export const dynamic = "force-dynamic";
export const metadata = { title: "Choose a new password · Eval Workbench" };
export default async function Page() {
  if (!process.env.SUPABASE_URL) notFound();
  const tokens = readRecovery((await cookies()).get(recoveryName)?.value);
  return (
    <ResetPassword
      ready={tokens !== null}
      email={tokens && tokenEmail(tokens.access_token)}
    />
  );
}
