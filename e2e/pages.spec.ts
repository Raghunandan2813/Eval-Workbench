import type { Page } from "@playwright/test";
import { test, expect, allow, headerValues, securityHeaders } from "./fixtures";

// The page's colour by day and at night.
const LIGHT = "rgb(250, 248, 239)";
const DARK = "rgb(25, 25, 22)";

// Each section: its link in the side menu, its address and its page title.
const sections = [
  ["Overview", "/", "Overview"],
  ["Datasets", "/datasets", "Datasets"],
  ["Runs", "/runs", "Runs"],
  ["Compare", "/compare", "Compare runs"],
  ["Test against AI", "/ai-tests", "Test against AI"],
  ["Tasks", "/tasks", "Tasks"],
  ["Connections", "/connections", "Connections"],
  ["API keys", "/keys", "API keys"],
  ["CI/CD", "/ci", "CI/CD"],
] as const;

test("every main page opens and fits the screen @mobile", async ({ page }) => {
  for (const [, path, title] of [
    ...sections,
    ["", "/guide", "Guide"] as const,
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
  const button = page.getByRole("button", { name: "Main menu" });
  const last = page
    .getByRole("navigation", { name: "Main menu" })
    .getByRole("link", { name: "Guide", exact: true });
  const heading = page.getByRole("heading", {
    level: 1,
    name: "Guide",
    exact: true,
  });
  // A phone on its side, with its browser bars: wide enough for the side
  // menu, but too short for all of its links. Then short laptop windows,
  // just under and just over the height where the menu stops scrolling
  // with the page.
  for (const height of [360, 590, 610]) {
    await page.setViewportSize({ width: height < 400 ? 800 : 1280, height });
    // Each size starts with the menu open, as a first visit does.
    await page.context().clearCookies();
    for (const open of ["true", "false"]) {
      await page.goto("/");
      if (open === "false") await button.click();
      await expect(button).toHaveAttribute("aria-expanded", open);
      await last.scrollIntoViewIfNeeded();
      await expect(last, `${height}px, open ${open}`).toBeInViewport({
        ratio: 1,
      });
      await last.click();
      await expect(heading).toBeVisible();
    }
  }
});

test("the guide's list of sections reaches each one, clear of the top bar @mobile", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  // On a phone the side menu opens on request.
  if (isMobile) await page.getByRole("button", { name: "Main menu" }).click();
  await page
    .getByRole("navigation", { name: "Main menu" })
    .getByRole("link", { name: "Guide", exact: true })
    .click();
  await expect(page).toHaveURL((url) => url.pathname === "/guide");
  // On a phone the list is folded above the text.
  if (isMobile)
    await page.locator("summary").filter({ hasText: "On this page" }).click();
  const links = page
    .getByRole("navigation", { name: "On this page" })
    .getByRole("link");
  const count = await links.count();
  expect(count).toBeGreaterThanOrEqual(10);
  // Every link in the text leads to a part of the page. "#top" is the
  // browser's own name for the top of the page.
  const missing = await page.evaluate(() =>
    [...document.querySelectorAll('main a[href^="#"]')]
      .map((a) => a.getAttribute("href")!.slice(1))
      .filter((id) => id !== "top" && !document.getElementById(id)),
  );
  expect(missing, "links to missing parts of the guide").toEqual([]);
  const bar = (await page.getByRole("banner").boundingBox())!;
  for (let i = 0; i < count; i++) {
    const link = links.nth(i);
    const name = (await link.textContent())!;
    const hash = (await link.getAttribute("href"))!;
    await link.click();
    await expect(page).toHaveURL((url) => url.hash === hash);
    const heading = page.getByRole("heading", { level: 2, name, exact: true });
    await expect(heading, name).toBeInViewport();
    const top = (await heading.boundingBox())!.y;
    expect(top, name + " is under the top bar").toBeGreaterThanOrEqual(
      bar.y + bar.height,
    );
  }
});

test("CI/CD's help sits beside the page when it's wide and under it when it isn't @mobile", async ({
  page,
  isMobile,
}) => {
  await page.goto("/ci");
  const notice = page.getByText("CI/CD requires a signed-in account.");
  const help = page.getByRole("complementary", { name: "How CI/CD works" });
  await expect(help).toBeVisible();
  await expect(
    help.getByRole("link", { name: "Read the step-by-step CI/CD guide" }),
  ).toHaveAttribute("href", "/guide#ci-cd");
  // Without an account there is nothing to check off.
  await expect(help.getByText("Before your first check")).toHaveCount(0);
  const beside = async () => {
    const a = (await notice.boundingBox())!;
    const b = (await help.boundingBox())!;
    if (b.x >= a.x + a.width && b.y < a.y + a.height) return "beside";
    return b.y >= a.y + a.height ? "under" : "overlapping";
  };
  if (isMobile) {
    expect(await beside()).toBe("under");
    return;
  }
  // The page's own width decides, not the screen's: a laptop screen with
  // the side menu open is too narrow, and wide enough once it's closed.
  await page.setViewportSize({ width: 1280, height: 900 });
  expect(await beside()).toBe("under");
  await page.getByRole("button", { name: "Main menu" }).click();
  await expect.poll(beside).toBe("beside");
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.getByRole("button", { name: "Main menu" }).click();
  await expect.poll(beside).toBe("beside");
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
  // A computer set to dark mode, where Next.js's own page is black.
  await page.emulateMedia({ colorScheme: "dark" });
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
  await expect(page.locator("body")).toHaveCSS("background-color", DARK);
  await page.getByRole("link", { name: "Go to home page" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Overview", exact: true }),
  ).toBeVisible();
  allow(errors, /404/);
});

test("the look follows the device until one is picked, and is there from the start @mobile", async ({
  page,
  errors,
}) => {
  const looks = (color: string) =>
    expect(page.locator("body")).toHaveCSS("background-color", color);
  const theme = page.getByLabel("Theme");
  // What the page was set to when its body began, before anything showed.
  await page.addInitScript(() => {
    new MutationObserver((_, seen) => {
      if (!document.body) return;
      sessionStorage.first = document.documentElement.dataset.theme;
      seen.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  const first = () => page.evaluate(() => sessionStorage.first);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  expect(await first()).toBe("dark");
  await expect(theme).toHaveValue("system");
  await looks(DARK);
  await page.emulateMedia({ colorScheme: "light" });
  await looks(LIGHT);

  await theme.selectOption("Dark");
  await looks(DARK);
  for (const path of ["/runs", "/guide"]) {
    await page.goto(path);
    expect(await first(), path).toBe("dark");
    await expect(theme, path).toHaveValue("dark");
    await looks(DARK);
  }
  await theme.selectOption("System");
  await looks(LIGHT);

  // A pick counts even before the page's own scripts have loaded.
  await page.route("**/_next/static/chunks/**", (route) => route.abort());
  await page.reload();
  await theme.selectOption("Dark");
  await looks(DARK);
  allow(errors, /ERR_FAILED/);
});

test("a shared link has a sentence and a picture, and the tab an icon", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute(
    "content",
    /compares your chatbot’s replies/,
  );
  // The app's own pages take every other address, so these must be pictures.
  for (const [tag, name] of [
    ['meta[property="og:image"]', "content"],
    ['link[rel="icon"]', "href"],
  ]) {
    const address = await page.locator(tag).getAttribute(name);
    const { pathname } = new URL(address ?? "", page.url());
    const response = await request.get(pathname);
    expect(response.headers()["content-type"], pathname).toMatch(/^image\//);
  }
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
