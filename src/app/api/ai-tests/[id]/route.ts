import { account } from "@/lib/auth";
import { isTestId } from "@/lib/ai-test";
import { testStamp } from "@/lib/db/ai-tests";
import { db } from "@/lib/db/store";
export const dynamic = "force-dynamic";
// A question's open page asks this every few seconds while models work on
// it, and loads itself again only when the reply changes.
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await account();
  const headers = { "Cache-Control": "private, no-store" };
  if (!user || user.id === "local" || user.access.role === "disabled" || !db)
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  const stamp = isTestId(id) ? await testStamp(db, user.id, id) : null;
  return new Response(stamp, { status: stamp === null ? 404 : 200, headers });
}
