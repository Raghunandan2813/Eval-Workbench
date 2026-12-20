"use server";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { runLocal } from "@/lib/local-evaluation";
import { requiredAccount } from "@/lib/auth";
import { z } from "zod";
import {
  insertDataset,
  runInputs,
  limit,
  admitRun,
  db,
  providerRates,
} from "@/lib/db/store";
import type { Run } from "@/lib/db/schema";
import {
  decisionModel,
  modelRate,
  models,
  providerFor,
  providerLabel,
} from "@/lib/eval";
import { decisionForm, decisionLabels } from "@/lib/decisions";
import { keysEnabled, workspaceKey } from "@/lib/db/provider-keys";
import { parseUpload } from "@/lib/upload";
import {
  evaluationModes,
  MAX_CASES,
  CASE_RANGE,
  MAX_UPLOAD_BYTES,
  FILE_LIMIT,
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
  const id = "d-" + crypto.randomUUID();
  let rows;
  try {
    rows = parseUpload(file.name, await file.text());
  } catch (e) {
    return (e as Error).message;
  }
  const saved = await insertDataset(
    owner,
    {
      id,
      name,
      createdAt: new Date().toISOString(),
      cases: rows.map((c, position) => ({
        ...c,
        position,
        id: crypto.randomUUID(),
        datasetId: id,
      })),
    },
    db,
    access,
  ).catch(() => null);
  // A lost connection can leave the outcome uncertain. Never replay a write.
  if (saved === null)
    return "Could not confirm the upload. Check Datasets before trying again.";
  if (!saved) return "Daily upload limit reached.";
  redirect("/datasets/" + id);
}
export async function launch(_: string, form: FormData) {
  const { id: owner, access } = await requiredAccount();
  if (access.role !== "member" || access.runs === 0)
    return "This account cannot start runs.";
  const config = z
    .object({
      datasetId: z.string(),
      model: z.enum(models),
      prompt: z.string().trim().min(1).max(4000).includes("{{input}}"),
      grader: z.enum(["exact", "contains", "json_valid"]),
    })
    .safeParse(Object.fromEntries(form));
  if (
    !config.success ||
    config.data.prompt.includes("\0") ||
    config.data.prompt.split("{{input}}").length > 2
  )
    return "Choose a model and grader and include exactly one {{input}} in your prompt.";
  const native = config.data.model === decisionModel;
  const decision = native ? decisionForm(form, config.data.prompt) : null;
  if (native && !decision)
    return "Check your decision type and criteria. Use distinct labels or 2–10 rubric levels with a passing score between 0 and the highest level.";
  const { total, missing, items, incompatible } = await runInputs(
    owner,
    config.data.datasetId,
    db,
    decision ? decisionLabels(decision) : undefined,
  );
  if (!total || total > MAX_CASES)
    return `Select a dataset with ${CASE_RANGE} cases.`;
  if (incompatible)
    return decision?.type === "noul"
      ? "Every expected answer must be Yes or No. Use Flash-Lite for mixed or open-ended questions."
      : "Every expected answer must match one of the listed choices. Use Flash-Lite for open-ended answers.";
  if (!decision && config.data.grader !== "json_valid" && missing)
    return "Missing expected answers. Choose Valid JSON or upload expected answers.";
  const provider = providerFor(config.data.model);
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
  } else if (!workspaceKey(provider))
    return `No workspace ${providerLabel[provider]} key is configured. Choose a personal key or a different provider.`;
  const r: Run = {
    ...config.data,
    prompt: decision ? JSON.stringify(decision) : config.data.prompt,
    grader: decision
      ? decision.type === "score"
        ? "score"
        : "exact"
      : config.data.grader,
    mode: mode.data,
    providerKeyId,
    id: "r-" + crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
  };
  const problem = await admitRun(owner, r, db, access);
  if (problem) return problem;
  if (!db)
    after(() =>
      runLocal(
        r,
        items,
        modelRate(r.model, providerRates()),
        limit("WORKER_CONCURRENCY", 2),
      ),
    );
  redirect("/runs/" + r.id);
}
