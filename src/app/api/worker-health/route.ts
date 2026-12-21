import { timingSafeEqual } from "node:crypto";
import { db } from "../../../lib/db/store";
import { workerHealth, workerScope } from "../../../lib/db/worker-health";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const token = process.env.WORKER_MONITOR_TOKEN?.trim();
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + token);
  if (
    !token ||
    token.length < 32 ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  ) {
    return new Response(null, { status: 404, headers });
  }
  try {
    if (db) {
      const status = await workerHealth(db, workerScope());
      return Response.json(status, {
        status: status.healthy ? 200 : 503,
        headers,
      });
    }
  } catch {
    // Never expose driver messages or connection details to the monitor.
  }
  return Response.json({ healthy: false }, { status: 503, headers });
}
