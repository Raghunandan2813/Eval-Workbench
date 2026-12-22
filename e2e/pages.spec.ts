import type { Page } from "@playwright/test";
import { test, expect, allow, headerValues, securityHeaders } from "./fixtures";

// Each section: its link in the side menu, its address and its page title.
const sections = [
  ["Overview", "/", "Overview"],
  ["Datasets", "/datasets", "Datasets"],
  ["Runs", "/runs", "Runs"],
  ["Compare", "/compare", "Compare runs"],
  ["Connections", "/connections", "Connections"],
  ["API keys", "/keys", "API keys"],
  ["CI/CD", "/ci", "CI/CD"],
] as const;

test("every main page opens and fits the screen @mobile", async ({ page }) => {
  for (const [, path, title] of [
    ...sections,
    ["", "/privacy", "Privacy policy"] as const,
  ]) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    await expect(
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    ).toBeVisible();
    // Nothing is wider than the screen, so no page scrolls sideways.
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow, path + " is wider than the screen").toBeLessThanOrEqual(0);
  }
});

test("the side menu opens each section and marks the current one", async ({
  page,
}) => {
  await page.goto("/runs");
  await expect(
    page.getByRole("banner").getByText("Local storage"),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main menu" });
  for (const [label, path, title] of sections) {
    const link = nav.getByRole("link", { name: label, exact: true });
    await link.click();
    await expect(page).toHaveURL((url) => url.pathname === path);
    await expect(
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    ).toBeVisible();
    await expect(link).toHaveAttribute("aria-current", "page");
  }
});

// The gap between the menu and the page, and between the page and the
// right edge. Equal gaps mean the page sits in the middle of the space.
async function gaps(page: Page) {
  const nav = await page
    .getByRole("navigation", { name: "Main menu" })
    .boundingBox();
  const main = await page.getByRole("main").boundingBox();
  const width = page.viewportSize()!.width;
  return {
    menu: nav!.width,
    left: main!.x - (nav!.x + nav!.width),
    right: width - (main!.x + main!.width),
  };
}

test("a closed menu leaves its icons, keeps the page centred and stays closed", async ({
  page,
  context,
}) => {
  // A wide screen, where the page has more room than it uses.
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto("/");
  const button = page.getByRole("button", { name: "Main menu" });
  const nav = page.getByRole("navigation", { name: "Main menu" });
  const runs = nav.getByRole("link", { name: "Runs", exact: true });
  await expect(button).toHaveAttribute("aria-expanded", "true");
  let space = await gaps(page);
  expect(space.menu).toBe(248);
  expect(Math.abs(space.left - space.right)).toBeLessThanOrEqual(1);

  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(nav.getByText("Evaluate", { exact: true })).toBeHidden();
  space = await gaps(page);
  // 44px icons with 10px on each side, and the 1px line.
  expect(space.menu).toBe(65);
  expect(Math.abs(space.left - space.right)).toBeLessThanOrEqual(1);
  // Each link keeps its name; hovering its icon shows the name beside it.
  const label = runs.locator(".nav-label");
  expect((await label.boundingBox())!.width).toBeLessThanOrEqual(1);
  await runs.hover();
  await expect
    .poll(async () => (await label.boundingBox())!.width)
    .toBeGreaterThan(20);

  // The choice holds on the next page and after a reload.
  await runs.click();
  await expect(page).toHaveURL((url) => url.pathname === "/runs");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  expect((await gaps(page)).menu).toBe(65);
  await expect(runs).toHaveAttribute("aria-current", "page");

  await button.click();
  await expect(nav.getByText("Evaluate", { exact: true })).toBeVisible();
  expect((await gaps(page)).menu).toBe(248);
  const cookie = (await context.cookies()).find((c) => c.name === "menu");
  expect(cookie?.value).toBe("open");
});

test("on a short screen the last menu link can be reached, open or closed", async ({
  page,
}) => {
  // A phone on its side, with its browser bars: wide enough for the side
  // menu, but too short for all of its links.
  await page.setViewportSize({ width: 800, height: 360 });
  const button = page.getByRole("button", { name: "Main menu" });
  const last = page
    .getByRole("navigation", { name: "Main menu" })
    .getByRole("link", { name: "CI/CD", exact: true });
  const heading = page.getByRole("heading", {
    level: 1,
    name: "CI/CD",
    exact: true,
  });
  for (const open of ["true", "false"]) {
    await page.goto("/");
    if (open === "false") await button.click();
    await expect(button).toHaveAttribute("aria-expanded", open);
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await last.click();
    await expect(heading).toBeVisible();
  }
});

test("on a phone the menu opens on request and closes after a pick @mobile", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "A wide screen keeps its menu open.");
  await page.goto("/");
  const button = page.getByRole("button", { name: "Main menu" });
  const nav = page.getByRole("navigation", { name: "Main menu" });
  await expect(nav).toBeHidden();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await expect(nav).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  // The open menu fits the screen too.
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await nav.getByRole("link", { name: "Datasets", exact: true }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Datasets", exact: true }),
  ).toBeVisible();
  await expect(nav).toBeHidden();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  // A phone's choice isn't kept, so wide screens keep their own.
  expect((await page.context().cookies()).some((c) => c.name === "menu")).toBe(
    false,
  );
});

test("connections explain that they need an account", async ({ page }) => {
  await page.goto("/connections");
  await expect(
    page.getByText("Chatbot connections require a signed-in account."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "New connection" })).toHaveCount(
    0,
  );
});

test("CI/CD explains that it needs an account", async ({ page }) => {
  await page.goto("/ci");
  await expect(
    page.getByText("CI/CD requires a signed-in account."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Make token" })).toHaveCount(0);
});

test("missing pages, and pages that need an account, return 404", async ({
  page,
  errors,
}) => {
  // A computer set to light mode, where Next.js's own page is white.
  await page.emulateMedia({ colorScheme: "light" });
  for (const path of [
    "/connections/new",
    "/runs/r-00000000-0000-0000-0000-000000000000",
    "/datasets/missing",
    "/runs/new/extra",
    "/ci/extra",
  ]) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(404);
    await expect(
      page.getByRole("heading", { level: 1, name: "Page not found" }),
      path,
    ).toBeVisible();
  }
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(20, 21, 23)",
  );
  await page.getByRole("link", { name: "Go to home page" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Overview", exact: true }),
  ).toBeVisible();
  allow(errors, /404/);
});

test("the sample CSV files download", async ({ request }) => {
  for (const [path, header] of [
    ["/sample-upload.csv", "input,expected"],
    ["/sample-outputs.csv", "question,context,expected,expected_2"],
  ]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect((await response.text()).startsWith(header), path).toBe(true);
  }
});

test("every response carries the security headers, once each", async ({
  request,
}) => {
  // A page, a missing page, a route handler and a public file.
  for (const path of [
    "/",
    "/datasets/missing",
    "/healthz",
    "/sample-upload.csv",
  ]) {
    const response = await request.get(path);
    for (const [name, value] of Object.entries(securityHeaders))
      expect(headerValues(response, name), `${path} ${name}`).toEqual([value]);
    expect(headerValues(response, "x-powered-by"), path).toEqual([]);
  }
});

test("a browser refuses to show WorkBench inside a frame", async ({
  page,
  errors,
  baseURL,
}) => {
  const address = baseURL + "/";
  const fetched = page.waitForResponse(address);
  await page.setContent(`<iframe title="framed" src="${address}"></iframe>`);
  expect((await fetched).status()).toBe(200);
  // The frame holds the browser's own error page instead of WorkBench.
  await expect
    .poll(() =>
      page
        .frames()
        .find((frame) => frame !== page.mainFrame())
        ?.url(),
    )
    .toMatch(/^chrome-error:/);
  allow(errors, /frame-ancestors|X-Frame-Options/i);
});
