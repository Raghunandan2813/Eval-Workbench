"use server";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { evaluate } from "@/lib/runner";
import { requiredAccount } from "@/lib/auth";
import { z } from "zod";
import {
  insertDataset,
  getDataset,
  startRun,
  saveLocal,
  db,
} from "@/lib/db/store";
import type { Run } from "@/lib/db/schema";
import { models } from "@/lib/eval";
import { parseUpload } from "@/lib/upload";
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
    file.size > 512000
  )
    return "Enter a name and select a file up to 500 KB.";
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
  const dataset = await getDataset(owner, config.data.datasetId);
  if (!dataset || !dataset.cases.length || dataset.cases.length > 50)
    return "Select a dataset with 1–50 cases.";
  if (
    config.data.grader !== "json_valid" &&
    dataset.cases.some((c) => !c.expected)
  )
    return "Missing expected answers. Choose Valid JSON or upload expected answers.";
  if (!process.env.GROQ_API_KEY)
    return "Set GROQ_API_KEY in .env.local and restart to run live evaluations.";
  const r: Run = {
    ...config.data,
    id: "r-" + crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    status: "running",
    results: [],
  };
  if (!(await startRun(owner, r, db, access)))
    return "Daily run or workspace case limit reached. Try again tomorrow.";
  if (!db)
    after(async () => {
      const deadline = Date.now() + 260000;
      try {
        for (const c of dataset.cases) {
          const start = Date.now();
          const { retryAfterSeconds, stopRun, ...row } = await evaluate(
            r,
            c,
            deadline - start,
          );
          r.results.push(row);
          if (stopRun || retryAfterSeconds) {
            r.status = "failed";
            saveLocal(r);
            return;
          }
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
