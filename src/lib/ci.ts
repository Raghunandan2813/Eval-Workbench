// CI/CD: access tokens, run checks and the GitHub Actions file. Shared by
// the CI/CD page and the API, so no server imports.
import type { ChangeCounts } from "./eval";

export const TOKEN_PREFIX = "wbk_";
// The prefix and 32 random bytes in base64url.
export const TOKEN_PATTERN = /^wbk_[A-Za-z0-9_-]{43}$/;
export const MAX_TOKENS = 10;
// API requests per minute, per account, across all of its tokens. A
// GitHub check asks every 20 seconds, so this fits about 20 at once.
export const API_RPM = 60;
// Seconds between checks while a run is still going.
export const CHECK_INTERVAL = 20;
export const RUN_ID =
  /^r-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type TokenView = {
  id: string;
  name: string;
  // The last characters of the token.
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
};

// One run as the API reports it. Counts are rows with an answer or a
// request error; total is the number of rows in the dataset.
export type RunReport = {
  id: string;
  label: string | null;
  // As pages show it: queued, running, retrying, completed or failed.
  status: string;
  datasetId: string;
  datasetName: string;
  total: number;
  completed: number;
  answered: number;
  passed: number;
  // The most common request error of a failed run.
  topError: string | null;
  // Only when a baseline was asked for. Null when it wasn't found.
  baseline?: {
    id: string;
    label: string | null;
    datasetId: string;
    completed: boolean;
    // Null until both runs are complete. "lost" counts answers that passed
    // in the baseline and got a request error in this run.
    changes: (ChangeCounts & { lost: number }) | null;
  } | null;
};

const count = (n: number) => n.toLocaleString("en-US");
const rows = (n: number) => count(n) + (n === 1 ? " row" : " rows");
// Rounded down to a tenth, so a rate below the minimum never shows as it.
export const passRate = (passed: number, completed: number) =>
  completed ? Math.floor((passed * 1000) / completed) / 10 : null;
const runName = (id: string, label: string | null) =>
  label || "Run " + id.slice(2, 9);

// A minimum pass rate from 0 to 100, with up to two decimals, in
// hundredths of a percent so the comparison is exact. Null when none was
// given, undefined when it can't be used.
export function parseMinRate(value: string | null): number | null | undefined {
  if (value === null || value === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) return undefined;
  const hundredths = Math.round(Number(value) * 100);
  return hundredths <= 10000 ? hundredths : undefined;
}

export type CheckOutcome = {
  // pending: still running. invalid: the baseline can't be used.
  state: "pending" | "passed" | "failed" | "invalid";
  lines: string[];
};

// Whether a run meets the bar: it completed, its pass rate is at least
// the minimum, and no answer that passed in the baseline fails or errors.
export function checkOutcome(
  r: RunReport,
  min: number | null,
  baselineId: string | null,
): CheckOutcome {
  const b = r.baseline;
  if (baselineId) {
    const invalid = (line: string): CheckOutcome => ({
      state: "invalid",
      lines: [line],
    });
    if (!b) return invalid("Baseline run not found.");
    if (b.id === r.id)
      return invalid("Choose a baseline other than the run being checked.");
    if (b.datasetId !== r.datasetId)
      return invalid("The baseline run uses a different dataset.");
    if (!b.completed)
      return invalid(
        "The baseline run isn't complete. Choose a completed run.",
      );
  }
  const title = runName(r.id, r.label) + " on " + r.datasetName;
  // Queued, running or retrying.
  if (r.status !== "completed" && r.status !== "failed")
    return {
      state: "pending",
      lines: [
        r.status.charAt(0).toUpperCase() +
          r.status.slice(1) +
          `: ${count(r.completed)} of ${rows(r.total)} done.`,
      ],
    };
  if (r.status === "failed")
    return {
      state: "failed",
      lines: [
        "Failed: " + title,
        r.topError ? "The run stopped: " + r.topError : "The run stopped.",
      ],
    };
  const reasons: string[] = [];
  const notes: string[] = [];
  const rate = passRate(r.passed, r.completed);
  if (rate === null) reasons.push("The run has no results.");
  else {
    const line = `Pass rate ${rate}% (${count(r.passed)} of ${rows(r.completed)})`;
    if (min === null) notes.push(line + ".");
    // passed / completed >= min / 10000, in whole numbers.
    else if (r.passed * 10000 >= min * r.completed)
      notes.push(`${line}, minimum ${min / 100}%.`);
    else reasons.push(`${line} is below the minimum of ${min / 100}%.`);
  }
  const errors = r.completed - r.answered;
  if (errors)
    notes.push(`${rows(errors)} had request errors, which count as failures.`);
  const c = b?.changes;
  if (b && c) {
    const before = runName(b.id, b.label);
    if (c.Broken)
      reasons.push(
        c.Broken === 1
          ? `1 answer that passed in ${before} fails in this run.`
          : `${count(c.Broken)} answers that passed in ${before} fail in this run.`,
      );
    if (c.lost)
      reasons.push(
        c.lost === 1
          ? `1 answer that passed in ${before} got a request error in this run.`
          : `${count(c.lost)} answers that passed in ${before} got request errors in this run.`,
      );
    if (!c.Broken && !c.lost)
      notes.push(
        `No answer that passed in ${before} fails now. ${count(c.Fixed)} fixed.`,
      );
  }
  return reasons.length
    ? { state: "failed", lines: ["Failed: " + title, ...reasons, ...notes] }
    : { state: "passed", lines: ["Passed: " + title, ...notes] };
}

// Minutes GitHub may take for the job: the time to send every row at
// the connection's rate, with room for retries, within GitHub's 6 hours.
export function workflowMinutes(rows: number, rpm: number) {
  const sending = Math.ceil((Math.max(1, rows) / Math.max(1, rpm)) * 1.5);
  return Math.min(360, Math.max(15, sending + 10));
}

export type WorkflowOptions = {
  site: string;
  dataset: string;
  connection: string;
  // A percent, or "" for no minimum.
  minRate: string;
  baseline: string;
  minutes: number;
};

// The shell script GitHub runs: start a run, then check it every 20
// seconds until it passes or fails. curl only, so any Linux runner works.
// The Idempotency-Key makes a retried start return the same run.
export const workflowScript = [
  "set -euo pipefail",
  'api="$WORKBENCH_URL/api/v1/runs"',
  'auth="Authorization: Bearer $WORKBENCH_TOKEN"',
  "# Stop with a reason: in the log, on the summary page and as an annotation.",
  "stop() {",
  `  printf '%s\\n' "$1" | tee -a "\${GITHUB_STEP_SUMMARY:-/dev/null}"`,
  "  note=${1//'%'/%25}",
  "  note=${note//$'\\r'/}",
  "  note=${note//$'\\n'/%0A}",
  '  echo "::error title=WorkBench::$note"',
  "  exit 1",
  "}",
  // A self-hosted runner can keep files from an earlier job.
  "rm -f run.json check.txt",
  `body=$(printf '{"dataset":"%s","connection":"%s","label":"%s"}' "$DATASET" "$CONNECTION" "\${LABEL:0:7}")`,
  `code=$(curl -sS -o run.json -w '%{http_code}' --retry 4 -X POST "$api" -H "$auth" -H "Content-Type: application/json" -H "Idempotency-Key: $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --data "$body") || code=000`,
  `id=$(grep -o '"id":"r-[0-9a-f-]*"' run.json 2>/dev/null | cut -d'"' -f4) || true`,
  'if { [ "$code" != 200 ] && [ "$code" != 201 ]; } || [ -z "$id" ]; then',
  `  reason=$(sed -n 's/^{"error":"\\(.*\\)"}$/\\1/p' run.json 2>/dev/null | sed 's/\\\\"/"/g') || true`,
  '  if [ -z "$reason" ]; then head -c 500 run.json 2>/dev/null || true; echo; fi',
  '  stop "Could not start the run (HTTP $code). ${reason:-Check that WORKBENCH_URL is the address shown on the CI/CD page.}"',
  "fi",
  'echo "Started run $id"',
  'query="min_pass_rate=$MIN_PASS_RATE"',
  'if [ -n "$BASELINE" ]; then query="$query&baseline=$BASELINE"; fi',
  "while true; do",
  `  code=$(curl -sS -o check.txt -w '%{http_code}' -H "$auth" "$api/$id/check?$query") || code=000`,
  '  case "$code" in',
  '    200) tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" < check.txt; exit 0 ;;',
  '    422) stop "$(cat check.txt)" ;;',
  "    202) head -n 1 check.txt ;;",
  '    000|429|500|502|503|504) echo "WorkBench is busy (HTTP $code). Trying again." ;;',
  '    *) stop "The check could not run (HTTP $code). $(cat check.txt)" ;;',
  "  esac",
  `  sleep ${CHECK_INTERVAL}`,
  "done",
];

// A GitHub Actions workflow that tests a chatbot on every pull request.
// Values are JSON strings, which YAML reads as double-quoted strings.
export function workflowYaml(o: WorkflowOptions) {
  const q = JSON.stringify;
  return (
    [
      "name: WorkBench evaluation",
      "on:",
      "  pull_request:",
      "  workflow_dispatch:",
      "jobs:",
      "  evaluate:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: " + o.minutes,
      "    steps:",
      "      - name: Test the chatbot with WorkBench",
      "        env:",
      "          WORKBENCH_URL: " + q(o.site),
      "          WORKBENCH_TOKEN: ${{ secrets.WORKBENCH_TOKEN }}",
      "          DATASET: " + q(o.dataset),
      "          CONNECTION: " + q(o.connection),
      "          MIN_PASS_RATE: " + q(o.minRate),
      "          BASELINE: " + q(o.baseline),
      // The pull request's own commit, not GitHub's merge commit.
      "          LABEL: ${{ github.event.pull_request.head.sha || github.sha }}",
      "        run: |",
      ...workflowScript.map((line) => "          " + line),
    ].join("\n") + "\n"
  );
}
