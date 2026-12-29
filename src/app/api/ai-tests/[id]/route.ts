import { account } from "@/lib/auth";
import { isTestId } from "@/lib/ai-test";
import { testStamp } from "@/lib/db/ai-tests";
import { reviewStamp } from "@/lib/db/reviews";
import { db } from "@/lib/db/store";
import { isTaskId } from "@/lib/task";
export const dynamic = "force-dynamic";
// The open page of a question or a task asks this every few seconds while
// models or a review work on it, and loads itself again only when the reply changes.
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await account();
  const headers = { "Cache-Control": "private, no-store" };
  if (!user || user.id === "local" || user.access.role === "disabled" || !db)
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  let stamp =
    isTestId(id) || isTaskId(id) ? await testStamp(db, user.id, id) : null;
  if (stamp !== null && isTaskId(id))
    stamp += "|" + (await reviewStamp(db, user.id, id));
  return new Response(stamp, { status: stamp === null ? 404 : 200, headers });
}
