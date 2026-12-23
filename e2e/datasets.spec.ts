import { readFile } from "node:fs/promises";
import { test, expect, headerValues, securityHeaders } from "./fixtures";

// Two versions of a chatbot's answers to the same five questions. With
// Exact match, version 1 gets 3 right and version 2 gets 2 right.
const csv = [
  "question,context,expected,expected_2,output_v1,output_v2",
  "What is the capital of France?,Geography,Paris,,Paris,paris",
  "What is 2 + 2?,Math,4,four,4,5",
  "Which planet is the largest?,Astronomy,Jupiter,,Saturn,Jupiter",
  "Who wrote Hamlet?,Literature,William Shakespeare,Shakespeare,Shakespeare,Marlowe",
  "How many legs does a spider have?,Nature,8,eight,six,8 legs",
].join("\n");

test("a CSV with outputs is graded instantly, compared and exported", async ({
  page,
}) => {
  await page.goto("/datasets/new");
  await page.getByLabel("Dataset name").fill("E2E grading");
  await page.getByLabel("Test cases").setInputFiles({
    name: "answers.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });

  // Each column's type is guessed from its name and can be changed.
  const columns = page.getByRole("group", { name: "Columns" });
  const roles = page.locator('input[name="roles"]');
  const guessed = ["input", "input", "answer", "answer", "output", "output"];
  await expect(roles).toHaveValue(JSON.stringify(guessed));
  await expect(columns.getByText("question · {{question}}")).toBeVisible();
  await expect(columns.getByText("context · {{context}}")).toBeVisible();
  await columns.locator("select").nth(5).selectOption("ignore");
  await expect(roles).toHaveValue(
    JSON.stringify([...guessed.slice(0, 5), "ignore"]),
  );
  await columns.locator("select").nth(5).selectOption("output");
  await expect(roles).toHaveValue(JSON.stringify(guessed));
  await page.getByRole("button", { name: "Create dataset" }).click();

  // The dataset page offers to grade both output columns at once.
  await page.waitForURL((url) => url.pathname.startsWith("/datasets/d-"));
  await expect(
    page.getByRole("heading", { level: 1, name: "E2E grading", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("5 test cases")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Grade uploaded outputs" }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "output_v1" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "output_v2" })).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Grader" })).toHaveValue(
    "exact",
  );
  await page.getByRole("button", { name: "Grade now" }).click();

  // Grading two columns opens the comparison of the two new runs.
  await page.waitForURL((url) => url.pathname === "/compare");
  await expect(
    page.getByRole("heading", { level: 1, name: "Compare runs", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "E2E grading · 60% → 40%" }),
  ).toBeVisible();
  for (const count of ["1 Fixed", "2 Broken", "2 Unchanged", "0 Error"])
    await expect(page.getByText(count, { exact: true })).toBeVisible();
  // Two answers that were right in version 1 are wrong in version 2.
  await expect(page.getByText("Regression", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      /^2 answers that passed in Run [0-9a-f]{7} fail in Run [0-9a-f]{7}\. 1 answer was fixed\.$/,
    ),
  ).toBeVisible();
  // Graded uploads have no response times or cost to compare.
  await expect(page.getByRole("rowheader")).toHaveCount(0);

  // The first run's page shows its score and exports every row.
  const first = new URL(page.url()).searchParams.get("a");
  await page.goto("/runs/" + first);
  // A score: its label, in small type, sits above its value.
  const metric = (label: string) =>
    page
      .locator("small")
      .filter({ hasText: new RegExp(`^${label}$`) })
      .locator("..");
  await expect(metric("Overall pass rate")).toContainText("60%");
  await expect(metric("Correct answers")).toContainText("3 / 5");
  await expect(metric("Rows graded")).toContainText("5");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Export CSV" }).click(),
  ]);
  const text = await readFile(await download.path(), "utf8");
  expect(text.replace(/^\uFEFF/, "").split("\r\n")).toEqual([
    "#,question,context,expected,expected_2,output_v1,result",
    "1,What is the capital of France?,Geography,Paris,,Paris,Passed",
    "2,What is 2 + 2?,Math,4,four,4,Passed",
    "3,Which planet is the largest?,Astronomy,Jupiter,,Saturn,Failed",
    "4,Who wrote Hamlet?,Literature,William Shakespeare,Shakespeare,Shakespeare,Passed",
    "5,How many legs does a spider have?,Nature,8,eight,six,Failed",
    "",
  ]);
  // The export sets nosniff itself as well. Each header is still sent once.
  const exported = await page.request.get(
    (await page
      .getByRole("link", { name: "Export CSV" })
      .getAttribute("href"))!,
  );
  expect(headerValues(exported, "content-type")).toEqual([
    "text/csv; charset=utf-8",
  ]);
  for (const [name, value] of Object.entries(securityHeaders))
    expect(headerValues(exported, name), name).toEqual([value]);
});

test("the upload form explains a CSV it can't use", async ({ page }) => {
  await page.goto("/datasets/new");
  await page.getByLabel("Dataset name").fill("No inputs");
  await page.getByLabel("Test cases").setInputFiles({
    name: "bad.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("expected,output\nParis,Paris\n"),
  });
  const problem =
    "CSV needs an input column. Mark at least one column as Input.";
  const create = page.getByRole("button", { name: "Create dataset" });
  await expect(page.locator("form").getByRole("alert")).toHaveText(problem);
  await expect(create).toBeDisabled();
  // Marking a column as Input fixes it.
  await page
    .getByRole("group", { name: "Columns" })
    .locator("select")
    .first()
    .selectOption("input");
  await expect(page.getByText(problem)).toHaveCount(0);
  await expect(create).toBeEnabled();
});

test("a run's own export uploads again, ready to grade its output", async ({
  page,
}) => {
  await page.goto("/datasets/new");
  await page.getByLabel("Dataset name").fill("E2E export");
  // What Export CSV writes for a model run: its row number, the dataset's
  // columns, the run's answer, then its grade, error, time and tokens.
  const exported = [
    "#,question,context,expected,expected_2,output,result,error,latency_ms,tokens_in,tokens_out",
    "1,What is 2 + 2?,Math,4,four,4,Passed,,120,10,2",
    "2,Which planet is the largest?,Astronomy,Jupiter,,Saturn,Failed,,98,12,3",
  ].join("\r\n");
  await page.getByLabel("Test cases").setInputFiles({
    name: "run-abc1234.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("\uFEFF" + exported + "\r\n"),
  });
  await expect(page.locator('input[name="roles"]')).toHaveValue(
    JSON.stringify([
      "ignore",
      "input",
      "input",
      "answer",
      "answer",
      "output",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
    ]),
  );
  const columns = page.getByRole("group", { name: "Columns" });
  await expect(columns.getByText("question · {{question}}")).toBeVisible();
  await page.getByRole("button", { name: "Create dataset" }).click();

  await page.waitForURL((url) => url.pathname.startsWith("/datasets/d-"));
  await expect(page.getByText("2 test cases")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "output" })).toBeChecked();
  // The export's row numbers, and the old run's grade, time and tokens,
  // aren't part of the dataset: its first input is the question.
  const header = page.locator("thead");
  await expect(header.getByText("Input · {{question}}")).toBeVisible();
  await expect(header.getByText("Input · {{input}}")).toHaveCount(0);
  for (const name of ["result", "error", "latency_ms", "tokens_in"])
    await expect(header.getByText(name, { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Grade now" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/runs/r-"));
  await expect(
    page.getByText('Graded the uploaded "output" column with no model call.'),
  ).toBeVisible();
});
