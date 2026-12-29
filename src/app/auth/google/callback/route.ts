import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import type { Session } from "@supabase/supabase-js";
import { authClient, clientAddress, startSession } from "@/lib/auth";
import { accountsFull } from "@/lib/db/accounts";
import {
  googleClient,
  googleCookie,
  googleCredentials,
} from "@/lib/google-login";

export async function GET(request: NextRequest) {
  const client = googleClient();
  if (!client || !process.env.SUPABASE_URL) notFound();
  const jar = await cookies();
  const saved = jar.get(googleCookie)?.value;
  jar.delete(googleCookie);
  const query = request.nextUrl.searchParams;
  if (query.get("error") === "access_denied") redirect("/?auth=cancelled");

  let session: Session | null = null;
  let rejected = false;
  try {
    const credentials = await googleCredentials(client, saved, query);
    if (credentials) {
      const { data, error } = await authClient(
        await clientAddress(),
      ).auth.signInWithIdToken(credentials);
      session = data.session;
      rejected = !!error;
    }
  } catch {
    // Never include provider responses or authorization codes in errors.
  }
  if (!session) {
    if (rejected && (await accountsFull())) redirect("/?auth=full");
    redirect("/?auth=failed");
  }
  await startSession(session);
  redirect("/");
}
