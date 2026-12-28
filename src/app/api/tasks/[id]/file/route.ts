import { account } from "@/lib/auth";
import { db } from "@/lib/db/store";
import { taskFile } from "@/lib/db/tasks";
import { isTaskId } from "@/lib/task";
export const dynamic = "force-dynamic";
// Download one file of your own task: ?name=orders.xlsx. Always as a download,
// so a web page someone saved as a file never runs as part of this site.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const headers = { "Cache-Control": "private, no-store" };
  const user = await account();
  if (!user || user.id === "local" || user.access.role === "disabled" || !db)
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  const name = new URL(request.url).searchParams.get("name") ?? "";
  const data =
    isTaskId(id) && !name.includes("\0")
      ? await taskFile(db, user.id, id, name)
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
