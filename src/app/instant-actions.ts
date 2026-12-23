"use server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requiredViewer } from "@/lib/auth";
import { dailyQuota, db, saveInstantRuns, tableRows } from "@/lib/db/store";
import { gradeRows, GradeProblem, type GradeOptions } from "@/lib/graders";
import { instantGraderKinds, uploadedPrefix } from "@/lib/eval";
import { MAX_COLUMNS } from "@/lib/columns";
import { runProblem } from "@/lib/quota";
import { submissionId } from "@/lib/submission";

const settings = z.object({
  datasetId: z.string().min(1).max(200),
  grader: z.enum(instantGraderKinds),
  outputs: z
    .array(
      z.coerce
        .number()
        .int()
        .min(0)
        .max(MAX_COLUMNS - 1),
    )
    .min(1)
    .max(MAX_COLUMNS),
  tolerance: z.coerce.number().min(0).max(1e12).optional(),
  // A percentage in the form.
  threshold: z.coerce.number().min(50).max(100).optional(),
});

// Grade uploaded output columns right away: no model, key or worker.
// Each chosen column becomes one completed run. A visitor's free try
// grades its own dataset too, within the guest's daily allowance.
export async function gradeOutputs(_: string, form: FormData) {
  const { id: owner, access } = await requiredViewer();
  if (access.role !== "member" || access.runs === 0)
    return "This account cannot start runs.";
  const nonce = z.uuid().safeParse(form.get("submission"));
  if (!nonce.success) return "Refresh the page before grading.";
  const parsed = settings.safeParse({
    datasetId: form.get("datasetId"),
    grader: form.get("grader"),
    outputs: form.getAll("output"),
    tolerance: form.get("tolerance") || undefined,
    threshold: form.get("threshold") || undefined,
  });
  if (!parsed.success)
    return "Choose at least one output column, a grader and valid settings.";
  const { datasetId, grader } = parsed.data;
  const picks = [...new Set(parsed.data.outputs)].sort((a, b) => a - b);
  const options: GradeOptions = { grader };
  if (grader === "number") options.tolerance = parsed.data.tolerance ?? 0;
  if (grader === "fuzzy")
    options.threshold = (parsed.data.threshold ?? 80) / 100;
  // A cheap check first, so an exhausted allowance never reads the rows.
  const { runs: left } = await dailyQuota(owner, access);
  if (left.remaining < picks.length)
    return left.remaining
      ? `Grading ${picks.length} output columns needs ${picks.length} runs. You have ${left.remaining} left today.`
      : runProblem(0);
  const table = await tableRows(owner, datasetId);
  if (!table) return "This dataset is unavailable.";
  if (picks.some((i) => i >= table.columns.outputs.length))
    return "Choose output columns from this dataset.";
  let passes: string[];
  try {
    passes = await gradeRows(table.rows, picks, options);
  } catch (e) {
    if (e instanceof GradeProblem) return e.message;
    throw e;
  }
  // Only the grader's own setting, for the run page and replays.
  const prompt = JSON.stringify(
    grader === "number"
      ? { tolerance: options.tolerance }
      : grader === "fuzzy"
        ? { threshold: options.threshold }
        : {},
  );
  const runs = picks.map((column, k) => {
    const model = uploadedPrefix + table.columns.outputs[column];
    return {
      // A retry of this form gets the same IDs and replays.
      id: submissionId("r", owner, nonce.data, [
        datasetId,
        model,
        grader,
        prompt,
      ]),
      model,
      grader,
      prompt,
      column,
      passes: passes[k],
    };
  });
  const problem = await saveInstantRuns(
    owner,
    {
      datasetId,
      createdAt: new Date().toISOString(),
      total: table.rows.length,
      runs,
    },
    db,
    access,
  ).catch(
    () => "Could not confirm the results. Check Runs before trying again.",
  );
  if (typeof problem === "string") return problem;
  redirect(
    runs.length === 1
      ? "/runs/" + runs[0].id
      : "/compare?a=" + runs[0].id + "&b=" + runs[1].id,
  );
}
