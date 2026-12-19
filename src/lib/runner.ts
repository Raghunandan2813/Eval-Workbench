import { generateText } from "ai";
import { groq } from "@ai-sdk/groq";
import { grade } from "./eval";
import type { Dataset, Run } from "./db/schema";
export async function evaluate(
  r: Run,
  c: Dataset["cases"][number],
  remaining = 20000,
) {
  const start = Date.now();
  const row = {
    id: crypto.randomUUID(),
    runId: r.id,
    caseId: c.id,
    output: "",
    passed: false,
    error: null as string | null,
    tokensIn: 0,
    tokensOut: 0,
    latency: 0,
  };
  try {
    if (remaining <= 0) throw Error();
    const response = await generateText({
      model: groq(r.model),
      prompt: r.prompt.replaceAll("{{input}}", () => c.input),
      maxRetries: 0,
      maxOutputTokens: 1024,
      abortSignal: AbortSignal.timeout(Math.min(20000, remaining)),
    });
    row.output = response.text.replaceAll("\0", "");
    row.tokensIn = response.usage.inputTokens ?? 0;
    row.tokensOut = response.usage.outputTokens ?? 0;
    row.passed = grade(r.grader, row.output, c.expected);
  } catch {
    row.error =
      remaining <= 0
        ? "Run time limit reached"
        : "Groq request failed. Check key, quota and model access.";
  }
  row.latency = Date.now() - start;
  return row;
}
