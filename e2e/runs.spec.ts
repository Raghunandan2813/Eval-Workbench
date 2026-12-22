import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "./fixtures";

// Two versions of a support chatbot, saved straight into the test server's
// local data folder. They look like a signed-in account's chatbot runs:
// version labels, response times, request errors, tokens and prices.
const timeout = "The chatbot did not reply within 30 seconds.";
const http500 = "The chatbot could not answer (HTTP 500).";
const dataset = "d-e2e-support";
const cases = [
  ["Where is my order?", "Shipping"],
  ["I was charged twice", "Billing"],
  ["Reset my password", "Account"],
  ["Cancel my plan", "Billing"],
  ["My parcel is late", "Shipping"],
  ["Change my email", "Account"],
  ["Refund my order", "Billing"],
  ["Update my card", "Billing"],
].map(([input, expected], position) => ({
  id: "e2e-case-" + position,
  datasetId: dataset,
  position,
  input,
  expected,
}));
const connection = {
  id: "00000000-0000-4000-8000-0000000000e2",
  version: 1,
  name: "Support bot",
  rpm: 30,
  timeoutMs: 30000,
  priceIn: 2,
  priceOut: 6,
};
// One entry per case: true or false for a graded answer, or an error.
type Answer = { passed?: boolean; error?: string; latency: number };
function run(id: string, label: string, minutesAgo: number, answers: Answer[]) {
  return {
    id,
    datasetId: dataset,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    model: "chatbot:" + connection.id,
    grader: "contains",
    prompt: "{{input}}",
    status: "completed",
    mode: "independent",
    providerKeyId: null,
    settings: { connection, label },
    results: answers.map((a, k) => ({
      id: id + ":" + k,
      runId: id,
      caseId: cases[k].id,
      passed: !!a.passed,
      error: a.error ?? null,
      output: a.error
        ? ""
        : a.passed
          ? `That is a ${cases[k].expected} question.`
          : "I am not sure.",
      latency: a.latency,
      tokensIn: a.error ? 0 : label === "v1" ? 120 : 100,
      tokensOut: a.error ? 0 : label === "v1" ? 30 : 20,
    })),
  };
}
// A long label, as people write them. It must fit a phone screen too.
const v2Label = "v2 · shorter instructions";
const v1 = run("r-a1b2c3d4-0000-4000-8000-000000000001", "v1", 1, [
  { passed: true, latency: 300 },
  { passed: true, latency: 420 },
  { passed: false, latency: 380 },
  { passed: true, latency: 510 },
  { passed: true, latency: 450 },
  { error: timeout, latency: 30000 },
  { passed: true, latency: 900 },
  { passed: true, latency: 2600 },
]);
// The latest run, so the overview shows it.
const v2 = run("r-f4e5d6c7-0000-4000-8000-000000000002", v2Label, 0, [
  { passed: true, latency: 200 },
  { passed: false, latency: 260 },
  { passed: true, latency: 240 },
  { passed: true, latency: 310 },
  { passed: false, latency: 280 },
  { passed: true, latency: 1200 },
  { error: timeout, latency: 30000 },
  { error: http500, latency: 150 },
]);
const records = [
  { id: dataset, name: "E2E support bot", createdAt: "2026-02-01", cases },
  v1,
  v2,
];

let folder = "";
test.beforeEach(({ baseURL }) => {
  folder = join(tmpdir(), "workbench-e2e-" + new URL(baseURL!).port);
  for (const record of records)
    writeFileSync(join(folder, record.id + ".json"), JSON.stringify(record));
});
test.afterEach(() => {
  for (const record of records)
    rmSync(join(folder, record.id + ".json"), { force: true });
});

// A score on a run page: its label, in small type, above its value.
const metric = (page: import("@playwright/test").Page, label: string) =>
  page
    .locator(".metrics small")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator("..");

test("a labeled chatbot run shows response times, errors and its cost", async ({
  page,
}) => {
  await page.goto("/runs");
  // Lists show the label, with the run ID under it.
  const row = page.getByRole("row").filter({ hasText: "Run f4e5d6c" });
  await expect(
    row.getByRole("link", { name: v2Label, exact: true }),
  ).toBeVisible();
  await expect(row).toContainText("Chatbot · Support bot");
  await expect(
    page.getByRole("row").filter({ hasText: "Run a1b2c3d" }),
  ).toContainText("v1");
  await row.getByRole("link", { name: v2Label, exact: true }).click();

  await expect(
    page.getByRole("heading", { level: 1, name: v2Label, exact: true }),
  ).toBeVisible();
  await expect(page.locator(".info b").first()).toHaveText(
    "Run f4e5d6c · E2E support bot · Chatbot · Support bot · Contains · Your connection",
  );
  for (const [label, value] of [
    ["Overall pass rate", "50%"],
    ["Correct answers", "4 / 6"],
    ["Answer accuracy", "67%"],
    ["Request errors", "2"],
    ["Median latency", "260 ms"],
    ["P95 latency", "1,200 ms"],
    ["Total tokens", "720"],
    ["Estimated cost", "$0.0019"],
  ])
    await expect(metric(page, label), label).toContainText(value);
  // A timeout's 30 seconds is not an answer time, so it isn't averaged in.
  await expect(metric(page, "Avg. latency")).toHaveCount(0);
  const failures = page.locator(".failures");
  await expect(failures.getByText("Most common errors")).toBeVisible();
  await expect(failures.getByRole("listitem")).toHaveText([
    "1" + http500,
    "1" + timeout,
  ]);
});

test("Compare warns about a regression and shows what changed @mobile", async ({
  page,
}) => {
  await page.goto(`/compare?a=${v1.id}&b=${v2.id}`);
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "E2E support bot · 75% → 50%",
    }),
  ).toBeVisible();
  await expect(page.getByText("Regression", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      `2 answers that passed in v1 fail in ${v2Label}. 1 answer was fixed. 3 rows have request errors and are not counted.`,
      { exact: true },
    ),
  ).toBeVisible();
  for (const count of ["1 Fixed", "2 Broken", "2 Unchanged", "3 Error"])
    await expect(page.getByText(count, { exact: true })).toBeVisible();
  // The picker names labeled runs with their IDs.
  await expect(page.getByRole("combobox", { name: "A · Before" })).toHaveValue(
    v1.id,
  );
  await expect(
    page
      .getByRole("combobox", { name: "A · Before" })
      .locator("option:checked"),
  ).toHaveText(
    "v1 (Run a1b2c3d) · E2E support bot · Chatbot · Support bot · 75%",
  );

  const table = page.locator(".compare-metrics table");
  await expect(table.getByRole("columnheader")).toHaveText([
    "Metric",
    "A · v1",
    "B · " + v2Label,
    "Change",
  ]);
  const line = (label: string) =>
    table.getByRole("row").filter({
      has: page.getByRole("rowheader", { name: label, exact: true }),
    });
  for (const [label, a, b, change, tone] of [
    ["Overall pass rate", "75%", "50%", "−25 points", "worse"],
    ["Request errors", "1", "2", "+1", "worse"],
    ["Median latency", "450 ms", "260 ms", "−190 ms", "better"],
    ["P95 latency", "2,600 ms", "1,200 ms", "−1,400 ms", "better"],
    ["Total tokens", "1,050", "720", "−330", ""],
    ["Estimated cost", "$0.0029", "$0.0019", "−$0.001", "better"],
  ]) {
    const cells = line(label).getByRole("cell");
    await expect(cells, label).toHaveText([
      a,
      b,
      change + (tone ? ` (${tone})` : ""),
    ]);
    if (tone)
      await expect(cells.nth(2).locator("." + tone), label).toHaveText(change);
  }
  // Nothing is wider than a phone screen.
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("Compare reads B against A, in the order chosen", async ({ page }) => {
  // v2 before v1: what v2 fixed now counts as broken in v1, and the reverse.
  await page.goto(`/compare?a=${v2.id}&b=${v1.id}`);
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "E2E support bot · 50% → 75%",
    }),
  ).toBeVisible();
  await expect(
    page.getByText(
      `1 answer that passed in ${v2Label} fails in v1. 2 answers were fixed. 3 rows have request errors and are not counted.`,
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: "Median latency" }) })
      .getByRole("cell")
      .nth(2),
  ).toHaveText("+190 ms (worse)");
});

test("the overview card keeps its short list of numbers", async ({ page }) => {
  await page.goto("/");
  const card = page.locator(".hero");
  await expect(card).toContainText(v2Label + " · completed");
  // Response times and the cost are on the run page, not on this card.
  await expect(card.locator(".metrics small")).toHaveText([
    "Overall pass rate",
    "Correct answers",
    "Answer accuracy",
    "Request errors",
    "Avg. latency",
    "Total tokens",
  ]);
  // (200 + 260 + 240 + 310 + 280 + 1200) / 6 answered rows.
  await expect(metric(page, "Avg. latency")).toContainText("415 ms");
});

test("table cells keep words whole, also on a phone @mobile", async ({
  page,
}) => {
  // Long words in the answers and long replies, like a general knowledge
  // set. A table may scroll sideways, but a word never breaks in two.
  const id = "d-e2e-words";
  const runId = "r-0d0d0d0d-0000-4000-8000-000000000004";
  const rows = [
    ["Which city was renamed Istanbul?", "Constantinople"],
    ["Who wrote the play Romeo and Juliet?", "Shakespeare"],
  ].map(([input, expected], position) => ({
    id: "e2e-word-" + position,
    datasetId: id,
    position,
    input,
    expected,
  }));
  const words = {
    id,
    name: "E2E long words",
    createdAt: "2026-02-02",
    cases: rows,
  };
  const wordsRun = {
    ...run(runId, "long words", 2, []),
    datasetId: id,
    results: rows.map((row, k) => ({
      id: runId + ":" + k,
      runId,
      caseId: row.id,
      passed: true,
      error: null,
      output:
        `The answer is ${row.expected}. ` +
        "Here is a longer explanation with many ordinary words. ".repeat(4),
      latency: 300,
      tokensIn: 50,
      tokensOut: 60,
    })),
  };
  const files = [words, wordsRun].map((r) => join(folder, r.id + ".json"));
  try {
    writeFileSync(files[0], JSON.stringify(words));
    writeFileSync(files[1], JSON.stringify(wordsRun));
    await page.goto("/runs/" + runId);
    for (const { expected } of rows) {
      const cell = page.getByRole("cell", { name: expected, exact: true });
      await expect(cell).toBeVisible();
      // One line box means the word wasn't broken across lines.
      const lines = await cell.evaluate((td) => {
        const range = document.createRange();
        range.selectNodeContents(td);
        const tops = [...range.getClientRects()].map((r) => Math.round(r.top));
        return new Set(tops).size;
      });
      expect(lines, expected).toBe(1);
    }
    // The page itself still fits the screen.
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  } finally {
    for (const file of files) rmSync(file, { force: true });
  }
});
