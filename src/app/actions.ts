"use server";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { runLocal } from "@/lib/local-evaluation";
import { requiredAccount } from "@/lib/auth";
import { z } from "zod";
import {
  storeUpload,
  storeTable,
  inputProblem,
  runInputs,
  limit,
  submitRun,
  replayed,
  db,
  providerRates,
} from "@/lib/db/store";
import type { Run, RunSettings } from "@/lib/db/schema";
import { aiRunModel, isAiProvider, requestMostUsd } from "@/lib/ai-models";
import {
  aKey,
  chatbotPattern,
  cleanLabel,
  decisionModel,
  isChatbot,
  modelRate,
  models,
  providerFor,
  providerLabel,
  MAX_LABEL_LENGTH,
} from "@/lib/eval";
import { startChatbotRun } from "@/lib/chatbot-runs";
import { decisionForm, decisionLabels } from "@/lib/decisions";
import { datasetPlaceholders, promptProblem } from "@/lib/prompt";
import { keysEnabled, workspaceKey } from "@/lib/db/provider-keys";
import { budgetProblem } from "@/lib/db/spend";
import { parseTable } from "@/lib/table";
import { submissionId } from "@/lib/submission";
import {
  evaluationModes,
  FILE_LIMIT,
  groupLimit,
  MAX_UPLOAD_BYTES,
} from "@/lib/limits";
export async function upload(_: string, form: FormData) {
  const { id: owner, access } = await requiredAccount();
  if (access.role !== "member" || access.uploads === 0)
    return "This account cannot upload datasets.";
  const name = String(form.get("name") || "").trim(),
    file = form.get("file");
  if (
    !name ||
    name.includes("\0") ||
    name.length > 80 ||
    !(file instanceof File) ||
    file.size > MAX_UPLOAD_BYTES
  )
    return `Enter a name and select a file up to ${FILE_LIMIT}.`;
  const nonce = z.uuid().safeParse(form.get("submission"));
  if (!nonce.success) return "Refresh the page before uploading.";
  let table;
  try {
    table = parseTable(file.name, await file.text(), form.get("roles"));
  } catch (e) {
    return (e as Error).message;
  }
  // Input/expected files keep the original storage path and IDs.
  const { columns, rows } = table;
  const id = submissionId(
    "d",
    owner,
    nonce.data,
    columns ? [name, columns, rows] : [name, rows],
  );
  const info = { id, name, createdAt: new Date().toISOString() };
  const saved = await (
    columns
      ? storeTable(owner, info, { columns, rows }, db, access)
      : storeUpload(owner, info, rows, db, access)
  ).catch(() => null);
  if (saved === null)
    return "Could not confirm the upload. Check Datasets before trying again.";
  if (!saved) return "Daily upload limit reached.";
  redirect("/datasets/" + id);
}
export async function launch(_: string, form: FormData) {
  const { id: owner, access } = await requiredAccount();
  if (access.role !== "member" || access.runs === 0)
    return "This account cannot start runs.";
  const nonce = z.uuid().safeParse(form.get("submission"));
  if (!nonce.success) return "Refresh the page before starting a run.";
  const config = z
    .object({
      datasetId: z.string(),
      model: z.union([z.enum(models), z.string().regex(chatbotPattern)]),
      prompt: z.string().trim().min(1).max(4000),
      grader: z.enum(["exact", "contains", "json_valid"]),
    })
    .safeParse(Object.fromEntries(form));
  // Placeholders depend on the dataset's columns. submitRun checks them.
  if (!config.success || config.data.prompt.includes("\0"))
    return "Choose a model and grader and enter a prompt up to 4,000 characters.";
  const label = cleanLabel(form.get("label"));
  if (label === null)
    return `Use a version label up to ${MAX_LABEL_LENGTH} characters, on one line.`;
  if (isChatbot(config.data.model))
    return launchChatbot(owner, access, nonce.data, config.data, label);
  const native = config.data.model === decisionModel;
  const decision = native ? decisionForm(form, config.data.prompt) : null;
  if (native && !decision)
    return "Check your decision type and criteria. Use distinct labels or 2–10 rubric levels with a passing score between 0 and the highest level.";
  // Hosted launches validate and count in the admission transaction.
  const local = db
    ? null
    : await runInputs(
        owner,
        config.data.datasetId,
        null,
        decision ? decisionLabels(decision) : undefined,
      );
  const placeholders = datasetPlaceholders(local?.columns);
  if (local) {
    const invalid =
      promptProblem(
        decision ? decision.prompt : config.data.prompt,
        placeholders,
      ) ?? inputProblem(local, decision, config.data.grader);
    if (invalid) return invalid;
  }
  const provider = providerFor(config.data.model);
  const ai = aiRunModel(config.data.model);
  const choice = z
    .union([z.literal("workspace"), z.string().uuid()])
    .safeParse(form.get("credential"));
  if (!choice.success) return "Choose a valid API key.";
  const mode = z
    .enum(evaluationModes)
    .safeParse(form.get("mode") ?? "independent");
  if (!mode.success) return "Choose a valid evaluation mode.";
  const providerKeyId = choice.data === "workspace" ? null : choice.data;
  if (providerKeyId !== null) {
    if (!db || !keysEnabled())
      return "Personal keys are unavailable. Contact your workspace administrator.";
    // Say so now if this month's limit has no room for even one request. The
    // worker checks each one again, so a failed check here can wait.
    const most = ai && requestMostUsd(ai, 0, groupLimit(mode.data));
    const problem =
      most && (await budgetProblem(db, owner, most, "run").catch(() => null));
    if (problem) return problem;
  } else if (isAiProvider(provider))
    return `Save ${aKey(provider)} on the API keys page first.`;
  else if (!workspaceKey(provider))
    return `No workspace ${providerLabel[provider]} key is configured. Choose a personal key or a different provider.`;
  const settings: RunSettings = {
    ...(ai && { price: { input: ai.price.input, output: ai.price.output } }),
    ...(label && { label }),
  };
  const values = {
    ...config.data,
    prompt: decision ? JSON.stringify(decision) : config.data.prompt,
    grader: decision
      ? decision.type === "score"
        ? "score"
        : "exact"
      : config.data.grader,
    mode: mode.data,
    providerKeyId,
    // Runs without settings keep the shape and ID they had before labels.
    ...(Object.keys(settings).length ? { settings } : {}),
  };
  const r: Run = {
    ...values,
    id: submissionId("r", owner, nonce.data, values),
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
  };
  const problem = await submitRun(owner, r, db, access).catch(
    () => "Could not confirm this run. Check Runs or retry this form.",
  );
  if (typeof problem === "string") return problem;
  if (local && problem !== replayed)
    after(() =>
      runLocal(
        r,
        local.items,
        modelRate(r.model, providerRates()),
        limit("WORKER_CONCURRENCY", 2),
        placeholders,
      ),
    );
  redirect("/runs/" + r.id);
}
// A chatbot run sends one message per request through the owner's
// connection. startChatbotRun explains the details.
async function launchChatbot(
  owner: string,
  access: Awaited<ReturnType<typeof requiredAccount>>["access"],
  nonce: string,
  data: { datasetId: string; model: string; prompt: string; grader: string },
  label: string,
) {
  if (!db) return "Chatbot connections require a private account.";
  const started = await startChatbotRun(db, owner, access, nonce, data, label);
  if ("problem" in started) return started.problem;
  redirect("/runs/" + started.id);
}
