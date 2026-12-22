import {
  test as base,
  expect,
  type APIResponse,
  type Page,
} from "@playwright/test";

// Every test fails on a browser error: an uncaught exception or a console
// error. A test that expects one, such as a 404, removes it with allow().
export const test = base.extend<{ errors: string[] }>({
  errors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await use(errors);
      expect(errors, "Browser errors").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

export function allow(errors: string[], pattern: RegExp) {
  const kept = errors.filter((error) => !pattern.test(error));
  errors.splice(0, errors.length, ...kept);
}

// The headers next.config.ts sends with every response.
export const securityHeaders = {
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

// Every value sent for one header, so a header sent twice shows up.
export const headerValues = (response: APIResponse, name: string) =>
  response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === name)
    .map((header) => header.value);

// Uploads a CSV with the form, as a person would, and returns its id.
export async function upload(page: Page, name: string, csv: string) {
  await page.goto("/datasets/new");
  await page.getByLabel("Dataset name").fill(name);
  await page.getByLabel("Test cases").setInputFiles({
    name: "cases.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await expect(page.getByRole("group", { name: "Columns" })).toBeVisible();
  await page.getByRole("button", { name: "Create dataset" }).click();
  await page.waitForURL((url) =>
    /^\/datasets\/(?!new$)[^/]+$/.test(url.pathname),
  );
  await expect(
    page.getByRole("heading", { level: 1, name, exact: true }),
  ).toBeVisible();
  return new URL(page.url()).pathname.split("/").pop()!;
}
