import { apiCaller, failJson, isFailure, json } from "@/lib/api";
import { siteOrigin } from "@/lib/auth";
import { passRate, RUN_ID } from "@/lib/ci";
import { runReport } from "@/lib/db/ci";
export const dynamic = "force-dynamic";

// A run's progress and pass rate. Request errors count as failures in the
// pass rate, as on the run page.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const who = await apiCaller(request);
  if (isFailure(who)) return failJson(who);
  const { id } = await params;
  const r = RUN_ID.test(id)
    ? await runReport(who.conn, who.owner, id).catch(() => undefined)
    : null;
  if (r === undefined)
    return failJson({
      status: 503,
      message: "Could not read the run. Try again.",
      headers: { "Retry-After": "5" },
    });
  if (!r) return failJson({ status: 404, message: "Run not found." });
  return json(200, {
    id: r.id,
    label: r.label,
    status: r.status,
    dataset: r.datasetId,
    total: r.total,
    done: r.completed,
    passed: r.passed,
    failed: r.answered - r.passed,
    errors: r.completed - r.answered,
    passRate: passRate(r.passed, r.completed),
    url: (await siteOrigin()) + "/runs/" + r.id,
  });
}
