import { test, expect, allow, headerValues, securityHeaders } from "./fixtures";

// Each section: its link in the top bar, its address and its page title.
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

test("the top bar opens each section and marks the current one", async ({
  page,
}) => {
  await page.goto("/runs");
  const nav = page.getByRole("banner").getByRole("navigation");
  await expect(nav.getByText("Local storage")).toBeVisible();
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
  for (const path of [
    "/connections/new",
    "/runs/r-00000000-0000-0000-0000-000000000000",
    "/datasets/missing",
    "/runs/new/extra",
    "/ci/extra",
  ]) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(404);
  }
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
