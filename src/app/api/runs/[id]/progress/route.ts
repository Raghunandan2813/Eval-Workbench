import { account } from "@/lib/auth";
import { progress } from "@/lib/db/store";
export const dynamic = "force-dynamic";
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await account();
  const headers = { "Cache-Control": "private, no-store" };
  if (!user || user.access.role === "disabled")
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  const row = await progress(user.id, id);
  return row
    ? Response.json(row, { headers })
    : new Response(null, { status: 404, headers });
}
