// Server only. Starts a chatbot run for the run form and the CI/CD API.
import type { Access } from "./access";
import type { Run } from "./db/schema";
import { replayed, submitRun, type Database } from "./db/store";
import { connectionSnapshot, pauseProblem } from "./db/connections";
import { connectionOf } from "./eval";
import { submissionId } from "./submission";

export type ChatbotRunInput = {
  datasetId: string;
  // chatbot:<connection id>
  model: string;
  prompt: string;
  grader: string;
};
// Why a run didn't start. "rejected": submitRun refused it.
export type StartProblem = {
  problem: string;
  kind: "unavailable" | "missing" | "paused" | "rejected";
};

// A chatbot run sends one message per request through the owner's
// connection. It saves the connection version it saw, so a later change
// stops the run instead of mixing two configurations. The same owner,
// nonce and values give the same run: a retry returns it, replayed.
export async function startChatbotRun(
  conn: Database,
  owner: string,
  access: Access,
  nonce: string,
  data: ChatbotRunInput,
  label: string,
): Promise<{ id: string; replayed: boolean } | StartProblem> {
  const connection = await connectionSnapshot(
    conn,
    owner,
    connectionOf(data.model),
  ).catch(() => undefined);
  if (connection === undefined)
    return {
      problem: "Could not load this connection. Try again.",
      kind: "unavailable",
    };
  if (!connection)
    return {
      problem: "That chatbot connection was deleted. Choose another one.",
      kind: "missing",
    };
  // If the check itself fails, the run can still queue normally.
  const paused = await pauseProblem(conn, connection.id).catch(() => null);
  if (paused) return { problem: paused, kind: "paused" };
  const values = {
    ...data,
    mode: "independent" as const,
    providerKeyId: null,
    settings: label ? { connection, label } : { connection },
  };
  const r: Run = {
    ...values,
    id: submissionId("r", owner, nonce, values),
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
  };
  const result = await submitRun(owner, r, conn, access).catch(() => undefined);
  if (result === undefined)
    return {
      problem: "Could not confirm this run. Check Runs or retry this form.",
      kind: "unavailable",
    };
  if (typeof result === "string") return { problem: result, kind: "rejected" };
  return { id: r.id, replayed: result === replayed };
}
