import { account } from "@/lib/auth";
import { db } from "@/lib/db/store";
import { taskFile } from "@/lib/db/tasks";
import { revisionNumber } from "@/lib/review";
import { isTaskId } from "@/lib/task";
export const dynamic = "force-dynamic";
// Download one file of your own task: ?name=orders.xlsx, or with &revision=2 as
// it was in that reviewed version. Always as a download, so a web page someone
// saved as a file never runs as part of this site.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const headers = { "Cache-Control": "private, no-store" };
  const user = await account();
  if (!user || user.id === "local" || user.access.role === "disabled" || !db)
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const name = searchParams.get("name") ?? "";
  const revision = searchParams.get("revision");
  const version = revision ? revisionNumber(revision) : undefined;
  const data =
    isTaskId(id) && !name.includes("\0")
      ? await taskFile(db, user.id, id, name, version)
      : null;
  if (!data) return new Response(null, { status: 404, headers });
  return new Response(new Uint8Array(data), {
    headers: {
      ...headers,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
    },
  });
}
