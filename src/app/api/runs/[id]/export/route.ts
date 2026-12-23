import { viewer } from "@/lib/auth";
import { exportAllowed, exportPage, exportRun } from "@/lib/db/store";
import { exportStream } from "@/lib/export";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Download one of your runs as CSV, including a free try's runs.
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const headers = { "Cache-Control": "private, no-store" };
  const user = await viewer();
  if (!user || user.access.role === "disabled")
    return new Response(null, { status: 401, headers });
  const { id } = await params;
  const run = /^r-[0-9a-f-]{36}$/.test(id)
    ? await exportRun(user.id, id)
    : null;
  if (!run) return new Response(null, { status: 404, headers });
  if (!(await exportAllowed(user.id)))
    return new Response("Too many exports. Try again in a minute.", {
      status: 429,
      headers: { ...headers, "Retry-After": "60" },
    });
  return new Response(
    exportStream(run, (from) => exportPage(user.id, run, from)),
    {
      headers: {
        ...headers,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="run-${run.id.slice(2, 9)}.csv"`,
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
