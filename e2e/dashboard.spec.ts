import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import {
  datasetName,
  failed,
  finished,
  older,
  runPath,
  running,
  seed,
  unseed,
} from "./dashboard-data";

test.beforeEach(({ baseURL }) => seed(new URL(baseURL!).port));
test.afterEach(({ baseURL }) => unseed(new URL(baseURL!).port));

const tile = (page: Page, label: string) =>
  page
    .locator(".stat-tile")
    .filter({ has: page.getByText(label, { exact: true }) });
const chart = (page: Page, title: string) =>
  page.getByRole("region", { name: title });
// The table the Runs page lists, one row per run, with the run names.
const listed = (page: Page) =>
  page.getByRole("main").locator("tbody tr td:first-child a");
const name = (r: (typeof finished)[number]) =>
  r.settings?.label ?? "Run " + r.id.slice(2, 9);

test("the overview sums up the account and charts its latest runs", async ({
  page,
}) => {
  await page.goto("/");
  await expect(tile(page, "Average pass rate")).toContainText(
    // 100, 75, 50, 25 and 50: the five newest finished runs.
    "60%Last 5 finished runs",
  );
  await expect(tile(page, "Datasets")).toContainText("Newest: " + datasetName);
  await expect(tile(page, "Chatbot connections")).toContainText(
    "—Needs a private account",
  );
  await expect(tile(page, "Runs")).toContainText(
    /\d+ completed, \d+ failed, \d+ in progress/,
  );

  const pass = chart(page, "Pass rate by run");
  const bars = pass.locator(".plot-bar");
  // Oldest on the left; the ninth newest run isn't drawn.
  await expect(bars).toHaveCount(8);
  const oldestFirst = [...finished].reverse();
  for (const [i, r] of oldestFirst.entries())
    await expect(bars.nth(i)).toHaveAttribute(
      "aria-label",
      new RegExp(`^Open ${name(r).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `),
    );
  await expect(pass).not.toContainText("too old");
  await expect(bars.nth(5)).toHaveAttribute(
    "aria-label",
    "Open Run da50300: 50% passed, 2 of 4 rows, E2E dashboard, Uploaded · answer",
  );
  // Only the newest bar and the lowest carry their number.
  await expect(pass.locator(".plot-cap")).toHaveText([
    "",
    "",
    "0%",
    "",
    "",
    "",
    "",
    "100%",
  ]);
  // The tooltip shows on hover, beside the bar.
  const tip = bars.nth(1).locator(".chart-tip");
  await expect(tip).toBeHidden();
  await bars.nth(1).hover();
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("100% passed");
  await expect(tip).toContainText("4 of 4 rows");
  await expect(tip).toContainText("Chatbot · Support bot");

  // The same numbers as a table, newest first, in place of the chart.
  await pass.getByText("Show table").click();
  await expect(bars.first()).toBeHidden();
  const rows = pass.locator("tbody tr");
  await expect(rows).toHaveCount(8);
  await expect(rows.first()).toContainText("v8100%4 of 4GPT-OSS 20B");
  await expect(rows.nth(3)).toContainText("25%1 of 4GPT-OSS 120B");
  await pass.getByText("Show chart").click();
  await expect(bars.first()).toBeVisible();
  await expect(rows.first()).toBeHidden();

  // A bar opens its run.
  await bars.nth(2).click();
  await expect(page).toHaveURL((url) => url.pathname === runPath(finished[5]));
  await expect(
    page.getByRole("heading", { level: 1, name: "v3", exact: true }),
  ).toBeVisible();
});

test("the latency chart compares models and opens a model's runs", async ({
  page,
}) => {
  await page.goto("/");
  const latency = chart(page, "Median latency by model");
  const bars = latency.locator(".hbar");
  // Slowest first. Each value is the average of the runs' medians; the
  // graded upload has no requests, so it has no bar.
  await expect(bars).toHaveCount(3);
  await expect(bars.nth(0)).toHaveAttribute(
    "aria-label",
    "GPT-OSS 120B: 750 ms median latency over 2 runs. Show this model’s runs.",
  );
  await expect(bars.nth(1)).toHaveAttribute(
    "aria-label",
    // (200 + 400 + 1,100) / 3
    "GPT-OSS 20B: 567 ms median latency over 3 runs. Show this model’s runs.",
  );
  await expect(bars.nth(2)).toHaveAttribute(
    "aria-label",
    "Chatbot · Support bot: 155 ms median latency over 2 runs. Show this model’s runs.",
  );
  // The longest bar is the slowest model.
  const width = (bar: Locator) =>
    bar.locator(".hbar-fill").evaluate((e) => e.getBoundingClientRect().width);
  expect(await width(bars.nth(0))).toBeGreaterThan(await width(bars.nth(1)));
  expect(await width(bars.nth(1))).toBeGreaterThan(await width(bars.nth(2)));
  await bars.nth(1).hover();
  await expect(bars.nth(1).locator(".chart-tip")).toContainText(
    "3 runs · from 200 ms to 1,100 ms",
  );
  await latency.getByText("Show table").click();
  await expect(latency.locator("tbody tr")).toHaveText([
    "GPT-OSS 120B750 ms2",
    "GPT-OSS 20B567 ms3",
    "Chatbot · Support bot155 ms2",
  ]);
  await latency.getByText("Show chart").click();

  await bars.nth(1).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/runs" &&
      url.searchParams.get("model") === "openai/gpt-oss-20b",
  );
  const chip = page.locator(".filter-chip");
  await expect(chip).toContainText("Model: GPT-OSS 20B");
  for (const r of [...finished, older, failed, running]) {
    const shown = listed(page).filter({ hasText: name(r) });
    await expect(shown).toHaveCount(r.model === "openai/gpt-oss-20b" ? 1 : 0);
  }
  await chip.getByRole("link", { name: "Remove the model filter" }).click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/runs" && !url.search,
  );
  await expect(
    listed(page).filter({ hasText: "v7 · shorter prompt" }),
  ).toHaveCount(1);
});

test("the Runs filter finds runs by text and status, and can be cleared", async ({
  page,
}) => {
  await page.goto("/runs");
  const search = page.getByRole("searchbox", {
    name: "Filter by run, dataset or model",
  });
  await search.fill("support BOT");
  await search.press("Enter");
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("q") === "support BOT",
  );
  await expect(listed(page)).toHaveText(["v7 · shorter prompt", "Run da50700"]);
  await expect(search).toHaveValue("support BOT");

  // A status keeps the text.
  const pills = page.getByRole("navigation", { name: "Status" });
  await pills.getByRole("link", { name: "Completed" }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("q") === "support BOT" &&
      url.searchParams.get("status") === "completed",
  );
  await expect(pills.getByRole("link", { name: "Completed" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(listed(page)).toHaveText(["v7 · shorter prompt", "Run da50700"]);
  await pills.getByRole("link", { name: "Failed" }).click();
  await expect(page.getByText("No runs match")).toBeVisible();
  await expect(page.getByRole("main").locator("table")).toHaveCount(0);
  await page.getByRole("link", { name: "Clear filter" }).click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/runs" && !url.search,
  );
  await expect(search).toHaveValue("");
  await expect(pills.getByRole("link", { name: "All" })).toHaveAttribute(
    "aria-current",
    "true",
  );

  // Each status on its own.
  await pills.getByRole("link", { name: "In progress" }).click();
  await expect(listed(page).filter({ hasText: "Run da50b00" })).toHaveCount(1);
  await expect(listed(page).filter({ hasText: "v8" })).toHaveCount(0);
  await pills.getByRole("link", { name: "Failed" }).click();
  await expect(listed(page).filter({ hasText: "Run da50a00" })).toHaveCount(1);
  await expect(listed(page).filter({ hasText: "v8" })).toHaveCount(0);

  // The dataset name and a run's short ID find runs too.
  await page.goto("/runs?q=" + encodeURIComponent("run da50300"));
  await expect(listed(page)).toHaveText(["Run da50300"]);
  await page.goto("/runs?q=" + encodeURIComponent(datasetName.toLowerCase()));
  await expect(listed(page)).toHaveCount(11);
  // Text that can't be stored is cleaned, not an error.
  await page.goto("/runs?q=%00v8%00&status=bogus&status=failed");
  await expect(search).toHaveValue("v8");
  await expect(listed(page)).toHaveText(["v8"]);
});

test("a question opens a side panel that explains its grade @mobile", async ({
  page,
}) => {
  await page.goto(runPath(finished[3]));
  await expect(
    page.getByText("Click a question to see why it passed or failed."),
  ).toBeVisible();
  const question = page.getByRole("button", { name: "I was charged twice" });
  const panel = page.getByRole("dialog", { name: "Row 2" });
  await expect(panel).toBeHidden();
  await question.click();
  await expect(panel).toBeVisible();
  await expect(panel.locator("dd")).toHaveText([
    "I was charged twice",
    "Billing",
    "I am not sure.",
    "Contains: the answer doesn’t include the expected answer.",
  ]);
  await expect(panel).toContainText("Failed600 ms · Run da50400");
  // Once it has slid in, the panel sits at the right edge and fits the
  // screen.
  const viewport = page.viewportSize()!;
  await expect
    .poll(async () => {
      const box = (await panel.boundingBox())!;
      return [Math.round(box.x + box.width), Math.round(box.width)];
    })
    .toEqual([viewport.width, Math.min(440, viewport.width)]);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // A request error is not a wrong answer.
  await page.getByRole("button", { name: "Refund my order" }).click();
  const error = page.getByRole("dialog", { name: "Row 4" });
  await expect(error).toContainText("The chatbot could not answer (HTTP 500).");
  await expect(error).toContainText("counts as a request error");
  await error.getByRole("button", { name: "Close" }).click();
  await expect(error).toBeHidden();

  // A click outside closes it too.
  await page.getByRole("button", { name: "Where is my parcel?" }).click();
  const passed = page.getByRole("dialog", { name: "Row 1" });
  await expect(passed).toContainText(
    "Contains: the answer includes the expected answer.",
  );
  await page.mouse.click(5, viewport.height / 2);
  await expect(passed).toBeHidden();
  await expect(page).toHaveURL((url) => url.pathname === runPath(finished[3]));
});

test("the overview tiles sit four or two a row @mobile", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  const tiles = page.locator(".stat-tile");
  await expect(tiles).toHaveCount(4);
  // Wide screens keep the menu open, which leaves the tiles less room.
  for (const width of isMobile ? [0] : [1440, 1280, 1100, 1024, 900, 768]) {
    if (width) await page.setViewportSize({ width, height: 900 });
    const rows = await tiles.evaluateAll((all) => {
      const count = new Map<number, number>();
      for (const t of all) {
        const top = Math.round(t.getBoundingClientRect().top);
        count.set(top, (count.get(top) ?? 0) + 1);
      }
      return [...count.values()];
    });
    expect([[4], [2, 2]], `${width || "phone"}: ${rows}`).toContainEqual(rows);
  }
});

test("the overview charts fit a phone screen @mobile", async ({ page }) => {
  await page.goto("/");
  await expect(chart(page, "Pass rate by run")).toBeVisible();
  await expect(chart(page, "Median latency by model")).toBeVisible();
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  // Each chart's Show table button stays inside its card.
  for (const title of ["Pass rate by run", "Median latency by model"]) {
    const card = (await chart(page, title).boundingBox())!;
    const button = (await chart(page, title)
      .getByText("Show table")
      .boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(card.x + card.width);
    expect(button.x).toBeGreaterThanOrEqual(card.x);
  }
});
