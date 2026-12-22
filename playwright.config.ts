import { defineConfig, devices } from "@playwright/test";

// Browser tests run against a production build in local mode. e2e/server.mjs
// never applies .env files and keeps test data in a throwaway folder.
const port = 3100;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./e2e",
  // The tests share one local workspace, so they run one at a time.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    // Phone-sized checks for the tests tagged @mobile.
    { name: "mobile", use: { ...devices["Pixel 7"] }, grep: /@mobile/ },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    url: baseURL + "/healthz",
    env: { E2E_PORT: String(port) },
    // A build takes about a minute. Never test a server that was already
    // running: it could be using real settings.
    timeout: 300_000,
    reuseExistingServer: false,
    stdout: "pipe",
  },
});
