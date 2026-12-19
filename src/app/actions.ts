"use server";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { evaluate } from "@/lib/runner";
import { requiredAccount } from "@/lib/auth";
import { z } from "zod";
import {
  insertDataset,
  runInputs,
  limit,
  startRun,
  saveLocal,
  db,
} from "@/lib/db/store";
import type { Run } from "@/lib/db/schema";
import { models } from "@/lib/eval";
import { parseUpload } from "@/lib/upload";
import {
  MAX_CASES,
  BATCH_SIZE,
  CASE_RANGE,
  MAX_UPLOAD_BYTES,
  FILE_LIMIT,
  DEFAULT_RPM,
  DEFAULT_DAILY_CASES,
} from "@/lib/limits";
import { setTimeout as wait } from "node:timers/promises";
export async function upload(_: string, form: FormData) {
  const { id: owner, access } = await requiredAccount();
  if (access.role !== "member" || access.uploads === 0)
    return "This account cannot upload datasets.";
  const name = String(form.get("name") || "").trim(),
    file = form.get("file");
  if (
    !name ||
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
  if (
    !(await insertDataset(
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
    ))
  )
    return "Daily upload limit reached.";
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
  if (!config.success || config.data.prompt.split("{{input}}").length > 2)
    return "Choose a model and grader and include exactly one {{input}} in your prompt.";
  const { total, missing, items } = await runInputs(
    owner,
    config.data.datasetId,
  );
  if (!total || total > MAX_CASES)
    return `Select a dataset with ${CASE_RANGE} cases.`;
  if (config.data.grader !== "json_valid" && missing)
    return "Missing expected answers. Choose Valid JSON or upload expected answers.";
  if (!process.env.GROQ_API_KEY)
    return "Set GROQ_API_KEY in .env.local and restart to run live evaluations.";
  const daily = limit("GLOBAL_DAILY_CASE_LIMIT", DEFAULT_DAILY_CASES);
  if (db && total > daily)
    return `This dataset exceeds the shared daily budget of ${daily.toLocaleString("en-US")} cases. Choose a smaller dataset or contact the administrator.`;
  const r: Run = {
    ...config.data,
    id: "r-" + crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
  };
  if (!(await startRun(owner, r, db, access)))
    return "Daily run limit reached or too few cases left in the shared daily budget. Try a smaller dataset or wait until midnight UTC.";
  if (!db)
    after(async () => {
      // Local demos have no durable worker. Keep long evaluations paced and
      // checkpoint them without rewriting a growing file after every call.
      const interval = Math.ceil(
        60000 / limit("MODEL_CALLS_PER_MINUTE", DEFAULT_RPM),
      );
      try {
        for (const c of items) {
          if (r.results.length) await wait(interval);
          const { retryAfterSeconds, stopRun, ...row } = await evaluate(r, c);
          r.results.push(row);
          if (stopRun || retryAfterSeconds) {
            r.status = "failed";
            saveLocal(r);
            return;
          }
          if (total <= BATCH_SIZE || r.results.length % BATCH_SIZE === 0)
            saveLocal(r);
        }
        r.status = "completed";
      } catch {
        r.status = "failed";
      }
      saveLocal(r);
    });
  redirect("/runs/" + r.id);
}
