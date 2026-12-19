// Process liveness only. Keep this probe independent of shared external services.
export const dynamic = "force-dynamic";
export function GET() {
  return new Response("ok", { headers: { "Cache-Control": "no-store" } });
}
