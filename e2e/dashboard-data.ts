// Runs for the overview charts, the Runs filter and the side panel, saved
// straight into the test server's local data folder. Eight finished runs
// fill the pass rate chart, so other tests' runs never change it.
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataset = "d-e2e-dash";
export const datasetName = "E2E dashboard";
const questions = [
  ["Where is my parcel?", "Shipping"],
  ["I was charged twice", "Billing"],
  ["Reset my password", "Account"],
  ["Refund my order", "Billing"],
];
const cases = questions.map(([input, expected], position) => ({
  id: "e2e-dash-" + position,
  datasetId: dataset,
  position,
  input,
  expected,
}));
const connection = {
  id: "00000000-0000-4000-8000-0000000000d5",
  version: 1,
  name: "Support bot",
  rpm: 30,
  timeoutMs: 30000,
};
// One entry per case: passed, failed or a request error, with a latency.
type Row = [result: "pass" | "fail" | "error", latency: number];
type Options = {
  label?: string;
  model?: string;
  status?: string;
  grader?: string;
};
const hex = (n: number) => n.toString(16).padStart(2, "0");
function run(n: number, minutesAgo: number, rows: Row[], o: Options = {}) {
  const id = `r-da5${hex(n)}000-0000-4000-8000-0000000000${hex(n)}`;
  const model = o.model ?? "openai/gpt-oss-20b";
  return {
    id,
    datasetId: dataset,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    model,
    grader: o.grader ?? "contains",
    prompt: model.startsWith("uploaded:") ? "{}" : "{{input}}",
    status: o.status ?? "completed",
    mode: "independent",
    providerKeyId: null,
    // Saved without settings when there are none, like a run with no
    // label. JSON leaves out an undefined value.
    settings: (model.startsWith("chatbot:")
      ? { connection, ...(o.label ? { label: o.label } : {}) }
      : o.label
        ? { label: o.label }
        : undefined) as { label?: string } | undefined,
    results: rows.map(([result, latency], k) => ({
      id: id + ":" + k,
      runId: id,
      caseId: cases[k].id,
      passed: result === "pass",
      error:
        result === "error" ? "The chatbot could not answer (HTTP 500)." : null,
      output:
        result === "pass"
          ? `That is a ${cases[k].expected} question.`
          : result === "fail"
            ? "I am not sure."
            : "",
      latency,
      tokensIn: 20,
      tokensOut: 5,
    })),
  };
}
const bot = "chatbot:" + connection.id;
const all = (result: Row[0], ...latencies: number[]): Row[] =>
  latencies.map((latency) => [result, latency]);
// Newest first. Pass rates 100, 75, 50, 25, 50, 0, 100 and 75.
export const finished = [
  run(1, 1, all("pass", 100, 200, 300, 400), { label: "v8" }),
  run(2, 2, [...all("pass", 150, 250, 350), ["fail", 450]], {
    model: bot,
    label: "v7 · shorter prompt",
  }),
  run(3, 3, [...all("pass", 0, 0), ...all("fail", 0, 0)], {
    model: "uploaded:answer",
    grader: "exact",
  }),
  run(
    4,
    4,
    [
      ["pass", 500],
      ["fail", 600],
      ["fail", 700],
      ["error", 30000],
    ],
    { model: "openai/gpt-oss-120b" },
  ),
  run(5, 5, [...all("pass", 300, 400), ...all("fail", 500, 600)]),
  run(6, 6, all("fail", 1000, 1100, 1200, 1300), { label: "v3" }),
  run(7, 7, all("pass", 50, 60, 70, 80), { model: bot }),
  run(8, 8, [...all("pass", 800, 900, 1000), ["fail", 1100]], {
    model: "openai/gpt-oss-120b",
  }),
];
// Older than the chart's eight runs, so it isn't drawn.
export const older = run(9, 9, all("pass", 10, 10, 10, 10), {
  label: "too old",
});
export const failed = run(10, 0.5, [["error", 120]], { status: "failed" });
export const running = run(11, 0.2, [], { status: "running" });
const records = [
  {
    id: dataset,
    name: datasetName,
    createdAt: new Date().toISOString(),
    cases,
  },
  ...finished,
  older,
  failed,
  running,
];
export const runPath = (r: { id: string }) => "/runs/" + r.id;

const folder = (port: string) => join(tmpdir(), "workbench-e2e-" + port);
export function seed(port: string) {
  for (const record of records)
    writeFileSync(
      join(folder(port), record.id + ".json"),
      JSON.stringify(record),
    );
}
export function unseed(port: string) {
  for (const record of records)
    rmSync(join(folder(port), record.id + ".json"), { force: true });
}
