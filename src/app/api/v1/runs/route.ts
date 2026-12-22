import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  apiCaller,
  DATASET_GONE,
  failJson,
  isFailure,
  json,
  readBody,
  startFailure,
} from "@/lib/api";
import { siteOrigin } from "@/lib/auth";
import { startChatbotRun } from "@/lib/chatbot-runs";
import { CHATBOT_GRADER } from "@/lib/connections";
import { datasetColumns } from "@/lib/db/ci";
import { chatbotModel, cleanLabel, MAX_LABEL_LENGTH } from "@/lib/eval";
import { datasetPlaceholders, rowSlots } from "@/lib/prompt";
export const dynamic = "force-dynamic";

// The largest body: a 4,000-character prompt, escaped, fits easily.
const MAX_BODY = 16 * 1024;
const input = z.strictObject({
  dataset: z.string().min(1).max(100),
  connection: z.uuid(),
  label: z.string().optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  grader: z.enum(["exact", "contains", "json_valid"]).optional(),
});
const advice: Record<string, string> = {
  dataset: "dataset must be a dataset ID, like d-1a2b3c4d-….",
  connection: "connection must be a connection ID, from the CI/CD page.",
  label: `label must be text up to ${MAX_LABEL_LENGTH} characters, on one line.`,
  prompt: "prompt must be text from 1 to 4,000 characters.",
  grader: "grader must be exact, contains or json_valid.",
};
const example =
  'Send a JSON object, like {"dataset": "d-…", "connection": "…", "label": "v2"}.';
const fail = (status: number, message: string) => failJson({ status, message });

// Start a chatbot run. Without a prompt, each row's input is the message,
// as in the run form; the grader is Contains unless another is chosen.
// The same Idempotency-Key and body return the same run.
export async function POST(request: Request) {
  const who = await apiCaller(request, true);
  if (isFailure(who)) return failJson(who);
  const raw = await readBody(request, MAX_BODY).catch(() => undefined);
  if (raw === undefined) return fail(400, "Could not read the request body.");
  if (raw === null) return fail(413, "The request body is over 16 KB.");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, example);
  }
  const parsed = input.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === "unrecognized_keys")
      return fail(
        400,
        `Unknown field ${issue.keys[0]}. Use dataset, connection, label, prompt and grader.`,
      );
    return fail(400, advice[String(issue.path[0])] ?? example);
  }
  const label = cleanLabel(parsed.data.label);
  if (label === null) return fail(400, advice.label);
  if (parsed.data.prompt?.includes("\0")) return fail(400, advice.prompt);
  const key = request.headers.get("idempotency-key");
  if (key !== null && !/^[\x21-\x7e]{1,200}$/.test(key))
    return fail(
      400,
      "Idempotency-Key must be 1 to 200 visible ASCII characters, without spaces.",
    );
  const { dataset, connection, grader = CHATBOT_GRADER } = parsed.data;
  let prompt = parsed.data.prompt;
  if (prompt === undefined) {
    const columns = await datasetColumns(who.conn, who.owner, dataset).catch(
      () => false as const,
    );
    if (columns === false)
      return fail(503, "Could not read the dataset. Try again.");
    if (columns === undefined) return fail(404, DATASET_GONE);
    prompt = rowSlots(columns?.inputs ?? [], datasetPlaceholders(columns));
  }
  const started = await startChatbotRun(
    who.conn,
    who.owner,
    who.access,
    key ?? randomUUID(),
    { datasetId: dataset, model: chatbotModel(connection), prompt, grader },
    label,
  );
  if ("problem" in started) return failJson(startFailure(started));
  return json(
    started.replayed ? 200 : 201,
    {
      id: started.id,
      url: (await siteOrigin()) + "/runs/" + started.id,
      replayed: started.replayed,
    },
    { Location: "/api/v1/runs/" + started.id },
  );
}
