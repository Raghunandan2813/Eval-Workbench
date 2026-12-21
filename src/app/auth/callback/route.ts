import {
  authClient,
  clientAddress,
  flowName,
  pkceClient,
  saveRecovery,
  startSession,
} from "@/lib/auth";
import type { Session } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { accountsFull } from "@/lib/db/accounts";
export const dynamic = "force-dynamic";

// Supabase returns here after Google sign-in, email confirmation or a reset.
// A code is exchanged with the verifier saved in this browser. A token hash
// comes from a customised reset email template and works on any device.
export async function GET(request: NextRequest) {
  if (!process.env.SUPABASE_URL) notFound();
  const query = request.nextUrl.searchParams;
  const recovery =
    query.get("flow") === "recovery" || query.get("type") === "recovery";
  const signup = !recovery && query.get("flow") === "signup";
  const name = flowName(recovery ? "recovery" : signup ? "signup" : "google");
  const jar = await cookies();
  const saved = jar.get(name)?.value;
  // Opening a stale confirmation email must not discard the newer verifier.
  if (!signup) jar.delete(name);
  const ip = await clientAddress();
  const code = query.get("code"),
    tokenHash = query.get("token_hash");
  let session: Session | null = null;
  try {
    if (code && saved)
      ({ session } = (
        await pkceClient(ip, saved).client.auth.exchangeCodeForSession(code)
      ).data);
    else if (tokenHash && recovery)
      ({ session } = (
        await authClient(ip).auth.verifyOtp({
          type: "recovery",
          token_hash: tokenHash,
        })
      ).data);
  } catch {
    session = null;
  }
  if (!session && signup) redirect("/?auth=confirmation");
  if (
    !session &&
    !recovery &&
    query.get("error") === "server_error" &&
    (await accountsFull())
  )
    redirect("/?auth=full");
  if (!session)
    redirect(
      recovery
        ? "/forgot-password?link=expired"
        : query.get("error") === "access_denied"
          ? "/?auth=cancelled"
          : "/?auth=failed",
    );
  if (recovery) {
    await saveRecovery(session);
    redirect("/reset-password");
  }
  if (signup) jar.delete(name);
  await startSession(session);
  redirect("/");
}
