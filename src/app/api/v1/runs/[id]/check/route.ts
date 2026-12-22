import { apiCaller, failText, isFailure, text } from "@/lib/api";
import { siteOrigin } from "@/lib/auth";
import { checkOutcome, CHECK_INTERVAL, parseMinRate, RUN_ID } from "@/lib/ci";
import { runReport } from "@/lib/db/ci";
export const dynamic = "force-dynamic";

// For CI: 200 when the run passed, 202 while it's still going, 422 when it
// failed. The reasons come as plain text for the CI log.
// ?min_pass_rate=80 sets the lowest pass rate that passes. ?baseline=r-…
// fails the check if an answer that passed in that run fails in this one.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const who = await apiCaller(request);
  if (isFailure(who)) return failText(who);
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const min = parseMinRate(query.get("min_pass_rate"));
  if (min === undefined)
    return failText({
      status: 400,
      message: "min_pass_rate must be a number from 0 to 100.",
    });
  const baseline = query.get("baseline") || null;
  if (baseline !== null && !RUN_ID.test(baseline))
    return failText({
      status: 400,
      message: "baseline must be a run ID, like r-1a2b3c4d-….",
    });
  const r = RUN_ID.test(id)
    ? await runReport(who.conn, who.owner, id, baseline ?? undefined).catch(
        () => undefined,
      )
    : null;
  if (r === undefined)
    return failText({
      status: 503,
      message: "Could not read the run. Try again.",
      headers: { "Retry-After": "5" },
    });
  if (!r) return failText({ status: 404, message: "Run not found." });
  const { state, lines } = checkOutcome(r, min, baseline);
  if (state === "pending")
    return text(202, lines.join("\n"), {
      "Retry-After": String(CHECK_INTERVAL),
    });
  if (state === "invalid")
    return text(r.baseline ? 400 : 404, lines.join("\n"));
  const page = (await siteOrigin()) + "/runs/" + r.id;
  return text(state === "passed" ? 200 : 422, [...lines, page].join("\n"));
}
