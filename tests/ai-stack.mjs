// Test against AI, tasks, and dataset runs on OpenAI and Claude models, end to
// end: a browser saves keys, tests questions, stops, decides, tries again,
// deletes, has answers graded and tasks attempted, uploads and compares, with
// two workers on a real PostgreSQL.
// The AI companies are tests/mock-ai.mjs, which also counts every paid call,
// so nothing leaves this computer and nothing is charged. Build first.
// Usage: node tests/ai-stack.mjs [folder for screenshots]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { address, fixturePassword, withLocalStack } from "./local-stack.mjs";

const shots = process.argv[2] || join(tmpdir(), "ai-stack-shots");
mkdirSync(shots, { recursive: true });
const paidLog = join(shots, "paid.log");
writeFileSync(paidLog, "");
const calls = (question, what) =>
  readFileSync(paidLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((call) => call.question === question)
    .map((call) => String(call[what]))
    .join(" ");
const paid = (question) => calls(question, "model");
const done = (what) => console.log("ok:", what);
const keySecret = randomBytes(32).toString("base64");

function startWorker(url) {
  return spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./tests/mock-ai.mjs", "src/worker.ts"],
    {
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        DATABASE_URL: url,
        WORKER_LISTEN_URL: "",
        PROVIDER_KEY_ENCRYPTION_KEY: keySecret,
        GROQ_API_KEY: "",
        GEMINI_API_KEY: "",
        MOCK_AI_LOG: paidLog,
        WORKER_CONCURRENCY: "6",
      },
    },
  );
}
// A worker's first line says that it has started. On a busy computer that can
// take longer than a page waits for it.
const started = (worker) =>
  Promise.race([
    once(worker.stdout, "data"),
    once(worker, "exit").then(() => Promise.reject(Error("A worker stopped"))),
  ]);

async function journeys(browser, sql, auth) {
  const errors = [];
  async function signIn(n) {
    const context = await browser.newContext({
      viewport: { width: 1360, height: 950 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(address + "/sign-in");
    const password = page.locator('input[name="password"]').first();
    await page
      .locator('form:has(input[name="password"]) input[name="email"]')
      .first()
      .fill(`user-${n}@example.invalid`);
    await password.fill(fixturePassword(n));
    await password.press("Enter");
    await page.waitForURL((url) => url.pathname === "/");
    return page;
  }
  async function saveKey(page, name, value) {
    await page.goto(address + "/keys");
    const card = page.locator(".key-card").filter({
      has: page.getByRole("heading", { name, exact: true }),
    });
    await card.locator('input[name="apiKey"]').fill(value);
    await card.getByRole("button", { name: "Save key" }).click();
    await card.getByText(/key saved/i).waitFor();
  }
  const keys = {
    OpenAI: "sk-proj-" + randomBytes(24).toString("hex"),
    Anthropic: "sk-ant-api03-" + randomBytes(24).toString("hex"),
  };
  const question = (page) => page.locator('textarea[name="question"]');
  const answer = (page) => page.locator('textarea[name="answer"]');
  const start = (page) => page.getByRole("button", { name: "Test against AI" });
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const code = (page) => page.getByLabel("AI may run code");
  async function ask(page, text, expected, runCode = true) {
    await page.goto(address + "/ai-tests");
    await question(page).fill(text);
    await answer(page).fill(expected);
    assert.equal(await code(page).isChecked(), true, "on to start with");
    await code(page).setChecked(runCode);
    await start(page).click();
    await page.waitForURL(/\/ai-tests\/q-/);
    // Lost if the page were loaded again instead of updating in place.
    await page.evaluate(() => (window.untouched = true));
  }
  const shows = (page, text) =>
    page.locator('.verdict[role="status"]').getByText(text).waitFor();
  const shot = (page, name) =>
    page.screenshot({ path: join(shots, name + ".png"), fullPage: true });
  const tries = (page) => page.locator(".ai-tries .ai-card");
  const fits = async (page, path) =>
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
      path + " is wider than a phone",
    );

  async function firstQuestions() {
    const page = await signIn(1);
    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Test against AI" })
      .click();
    await page.getByText("First, add an API key").waitFor();
    await shot(page, "no-key");
    await saveKey(page, "OpenAI", keys.OpenAI);
    await page.goto(address + "/ai-tests");
    await page.getByRole("link", { name: "add an Anthropic key" }).waitFor();
    await answer(page).fill("n(n+1)/2");
    await page.getByText("you compare the two answers yourself").waitFor();
    await saveKey(page, "Anthropic", keys.Anthropic);

    // The example, whose answer this mock doesn't know.
    await page.goto(address + "/ai-tests");
    await page.getByRole("button", { name: "Use an example" }).click();
    assert.equal(await answer(page).inputValue(), "633");
    await page.getByText("compares it by exact value").waitFor();
    await shot(page, "form");
    done("the page says which keys are missing and how answers are compared");

    // Enter must never start a paid test, and a double click only one.
    const twice = "Twice? [sol: 7] [wait: 8]";
    await question(page).fill(twice);
    await answer(page).fill("7");
    await answer(page).press("Enter");
    assert.equal(new URL(page.url()).pathname, "/ai-tests");
    await answer(page).fill("7");
    await start(page).dblclick();
    await page.waitForURL(/\/ai-tests\/q-/);
    await page.evaluate(() => (window.untouched = true));
    await page.getByText("Thinking for").waitFor();
    await shot(page, "working");
    await shows(page, "Solved by GPT-6.2 Sol");
    assert.equal(await page.evaluate(() => window.untouched), true);
    assert.equal(await tries(page).count(), 1, "the dearer model never ran");
    assert.equal(paid(twice), "sol", "a double click pays once");
    const path = new URL(page.url()).pathname;
    await page.goto(address + "/ai-tests");
    assert.equal(await page.locator(".ai-list li").count(), 1);
    done("solved by the first model, live, and paid for once");

    const stranger = await signIn(3);
    const progress = "/api" + path;
    assert.equal((await stranger.goto(address + path)).status(), 404);
    for (const [who, status] of [
      [stranger.request, 404],
      [page.request, 200],
    ])
      assert.equal((await who.get(address + progress)).status(), status);
    assert.equal((await fetch(address + progress)).status, 401);
    assert.equal((await fetch(address + "/api/ai-tests/x%00")).status, 401);
    assert.equal(
      (await page.request.get(address + "/api/ai-tests/x%00")).status(),
      404,
    );
    done("nobody else can open the question or its progress");

    await page.goto(address + path);
    await button(page, "Mark as wrong").click();
    await shows(page, "Stumped GPT-6.2 Sol");
    await page.getByText("Decided by you").waitFor();
    await button(page, "Test Claude Opus 5.6 now").click();
    await shows(page, "Needs your check");
    await page.getByRole("link", { name: "Edit as a new question" }).click();
    await page.waitForURL(/from=q-/);
    assert.equal(await question(page).inputValue(), twice);
    assert.equal(await answer(page).inputValue(), "7");
    await page.goto(address + path);
    await page.getByText("Delete this question").click();
    await button(page, "Confirm delete").click();
    await page.waitForURL((url) => url.pathname === "/ai-tests");
    await page.getByText("None yet.").waitFor();
    const [left] = await sql`select count(*)::int as n from ai_tries
      where owner_id = 'user-1'`;
    assert.equal(left.n, 0);
    done("overruled, tested with the other model, edited and deleted");
  }

  async function everyResult() {
    const page = await signIn(2);
    await saveKey(page, "OpenAI", keys.OpenAI);
    await saveKey(page, "Anthropic", keys.Anthropic);

    const hard = "Too hard? [sol: 5] [opus: 6]";
    await ask(page, hard, "7");
    await shows(page, "Stumped both");
    await shot(page, "stumped");
    await button(page, "Test GPT-6.2 Sol again").click();
    await page.getByText("try 2").waitFor();
    await tries(page).nth(2).getByText("Got it wrong").waitFor();
    assert.equal(paid(hard), "sol opus sol");

    await ask(page, "Capital? [sol: Paris, the capital]", "Paris");
    await shows(page, "Solved by GPT-6.2 Sol");
    await page.getByText("Compared by Claude Haiku 5.5").waitFor();

    const odd = "Which one? [opus: about 7]";
    await ask(page, odd, "about 7");
    await shows(page, "Needs your check");
    await shot(page, "check");
    await button(page, "It gave no answer").click();
    await shows(page, "Solved by Claude Opus 5.6");
    await tries(page).nth(0).getByText("Decided by you").waitFor();
    assert.equal(paid(odd), "sol opus");

    await ask(page, "Broken? [sol: fail]", "7");
    await page.getByText("OpenAI returned no usable reply.").waitFor();
    done("stumped, compared, checked by hand and failed");

    // With code and without it, and a model that says it has no answer.
    const count = "Count? [sol: 42] [ran: print(6 * 7)]";
    await ask(page, count, "42");
    await shows(page, "Solved by GPT-6.2 Sol");
    await page.getByText("ran code once").waitFor();
    await page.getByText("Show its whole reply and code").click();
    await page.getByText("Ran this code:").waitFor();
    await shot(page, "code");
    const withCode = new URL(page.url()).pathname;
    await ask(page, count, "42", false);
    await shows(page, "Solved by GPT-6.2 Sol");
    await page.getByText("AI can’t run code for this question.").waitFor();
    assert.equal(await page.getByText("ran code").count(), 0);
    await page.getByRole("link", { name: "Edit as a new question" }).click();
    await page.waitForURL(/from=q-/);
    assert.equal(await code(page).isChecked(), false, "the choice is kept");
    await page.goto(address + "/ai-tests");
    assert.equal(await page.getByText("Without code").count(), 1);
    await ask(page, "No clue? [sol: unknown] [opus: 6]", "7");
    await shows(page, "Stumped Claude Opus 5.6");
    await page.getByText("It said it couldn’t find the answer.").waitFor();
    await shot(page, "no-answer");
    done("code runs only when allowed, and no answer isn't a wrong one");

    const slow = "Slow? [sol: 5] [wait: 600]";
    await ask(page, slow, "7");
    await page.getByText("Thinking for").waitFor();
    await button(page, "Stop").click();
    await shows(page, "No result yet");
    await page.getByText("You stopped it.").waitFor();
    await page.getByText("It may have cost up to $0.97").waitFor();
    await shot(page, "stopped");
    done("Stop ends a try and says what it may have cost");

    // Many at once: two workers, and still each try is paid for once.
    const many = [1, 2, 3, 4, 5].map((n) => `Many ${n}? [sol: 1] [opus: 2]`);
    for (const text of many) await ask(page, text, "3");
    await page.goto(address + "/ai-tests");
    for (let i = 0; i < 60; i++) {
      if (!(await page.locator(".ai-list .busy").count())) break;
      await page.waitForTimeout(500);
      await page.reload();
    }
    for (const text of many) assert.equal(paid(text), "sol opus", text);
    // What the account is shown as spent is what its tries add up to.
    const [money] = await sql`select
      (select sum(cost_micros)::int from ai_tries where owner_id = 'user-2')
        as tries,
      (select used from usage_limits where key like 'ai-usd:%:user-2') as used`;
    assert.equal(money.used, money.tries);
    done("two workers pay for each try once, and the month adds up");

    await shot(page, "list");
    await page.setViewportSize({ width: 375, height: 800 });
    const first = page.locator(".ai-list a").last();
    for (const [name, path] of [
      ["phone-list", "/ai-tests"],
      ["phone-question", await first.getAttribute("href")],
      ["phone-code", withCode],
    ]) {
      await page.goto(address + path);
      if (path === withCode)
        await page.getByText("Show its whole reply and code").click();
      await fits(page, path);
      await shot(page, name);
    }
    // Opened from a list that was scrolled a little, a question starts at its
    // top, not with its title behind the top bar.
    await page.goto(address + "/ai-tests");
    await page.evaluate(() => window.scrollTo(0, 40));
    await first.evaluate((link) => link.click());
    await page.waitForURL(/\/ai-tests\/q-/);
    const room = await page
      .getByRole("heading", { name: "Your question", exact: true })
      .evaluate(
        (title) =>
          title.getBoundingClientRect().top -
          document.querySelector("header").getBoundingClientRect().bottom,
      );
    assert.ok(room >= 0, "the top bar covers the title");
    done("both pages fit a phone, and a question opens at its top");
  }

  async function datasetRuns() {
    const page = await signIn(4);
    const field = (name) => page.getByRole("combobox", { name, exact: true });
    const go = button(page, "Start run");
    // Luna gets two rows wrong. Claude Haiku gets one wrong.
    const rows = Array.from({ length: 12 }, (_, i) => {
      const [luna, haiku] = [i < 2 ? 0 : i + 5, i < 1 ? 0 : i + 5];
      return `What is ${i} + 5? [luna: ${luna}] [haiku: ${haiku}]`;
    });
    await page.goto(address + "/datasets/new");
    await page.getByLabel("Dataset name").fill("Sums");
    await page.getByLabel("Test cases").setInputFiles({
      name: "sums.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        ["input,expected", ...rows.map((r, i) => `${r},${i + 5}`)].join("\n"),
      ),
    });
    await button(page, "Create dataset").click();
    await page.waitForURL(/\/datasets\/d-/);
    const newRun = page.getByRole("link", { name: "New run" });
    await newRun.click();
    await page.waitForURL(/\/runs\/new/);
    await field("Model").selectOption({ label: "OpenAI · GPT-6 Luna" });
    await page.getByText("Add a key or choose another model.").waitFor();
    assert.equal(await go.isDisabled(), true);
    await shot(page, "run-no-key");
    await saveKey(page, "OpenAI", keys.OpenAI);
    await saveKey(page, "Anthropic", keys.Anthropic);
    await shot(page, "keys");
    const form = new URL("/runs/new", address);
    const open = async (model) => {
      await page.goto(form.href);
      await field("Model").selectOption({ label: model });
    };
    await page.goto(form.href);
    // The only saved keys choose the model. No workspace key is needed.
    assert.equal(await field("Model").inputValue(), "gpt-6-luna");
    await page.getByText("OpenAI charges your own account.").waitFor();
    await page.getByText("About $0.0026").waitFor();
    await page.getByText("You’ve used $0.00 of your $20.00 limit").waitFor();
    await shot(page, "run-form");
    await go.dblclick();
    await page.waitForURL(/\/runs\/r-/);
    const finished = () =>
      page
        .getByRole("status")
        .filter({ hasText: "completed · 12/12 cases" })
        .waitFor();
    await finished();
    const first = new URL(page.url()).pathname;
    const metric = (label) =>
      page
        .locator(".metrics > div")
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator("b")
        .innerText();
    assert.equal(await metric("Correct answers"), "10 / 12");
    // 12 rows of 100 input and 300 output tokens.
    assert.equal(await metric("Estimated cost"), "$0.0019");
    await page.getByText("GPT-6 Luna · Exact match · Personal key").waitFor();
    await shot(page, "run");
    for (const row of rows) assert.equal(paid(row), "luna", row);
    done("a dataset runs on GPT-6 Luna, and each row is paid for once");

    await open("Anthropic · Claude Haiku 5.5");
    await page.getByLabel("Version label (optional)").fill("haiku");
    await field("Evaluation mode").selectOption("grouped");
    await shot(page, "run-form-grouped");
    await go.click();
    await page.waitForURL(/\/runs\/r-/);
    await finished();
    assert.equal(await metric("Correct answers"), "11 / 12");
    const second = new URL(page.url()).pathname;
    const [money] = await sql`select used from usage_limits
      where key like 'ai-usd:%:user-4'`;
    assert.equal(money.used, 13 * 160, "12 single rows and one group");
    await page
      .getByRole("main")
      .getByRole("link", { name: "Compare", exact: true })
      .click();
    await page.waitForURL(/\/compare\?/);
    await page.getByRole("rowheader", { name: "Estimated cost" }).waitFor();
    await page.getByText("No regressions").waitFor();
    await shot(page, "run-compare");
    done("a grouped Claude run compares with it, cost included");

    await sql`update usage_limits set used = 19990000
      where key like 'ai-usd:%:user-4'`;
    await open("OpenAI · GPT-6.2 Sol");
    await page
      .getByText("You have $0.01 left of your $20.00 limit this month")
      .waitFor();
    await go.click();
    await page.getByText("This run could pass your $20 limit").waitFor();
    await shot(page, "run-limit");
    done("the form says when a run doesn't fit this month's limit");

    await page.setViewportSize({ width: 375, height: 800 });
    for (const [name, path] of [
      ["phone-run-form", "/runs/new"],
      ["phone-run", first],
      ["phone-run-label", second],
      ["phone-keys", "/keys"],
    ]) {
      await page.goto(address + path);
      await fits(page, path);
      await shot(page, name);
    }
    done("the run form, the run and the keys fit a phone");
  }

  async function tasks() {
    const page = await signIn(5);
    const box = (name, on = page) => on.locator(`[name="${name}"]`);
    const save = button(page, "Save");
    const check = button(page, "Check my answer");
    const saved = page.getByText("Saved", { exact: true });
    const spent = async () => {
      const [limit] = await sql`select used from usage_limits
        where key like 'ai-usd:%:user-5'`;
      return limit.used;
    };
    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Tasks" })
      .click();
    await page.getByRole("link", { name: "Add an API key to" }).waitFor();
    // Enter keeps an unfinished task. It needs no key and starts nothing.
    await box("title").fill("A draft");
    await box("title").press("Enter");
    await page.waitForURL(/\/tasks\/t-/);
    await shows(page, "Not checked yet");
    await shot(page, "task-draft");
    await saveKey(page, "OpenAI", keys.OpenAI);
    // With a task saved, the list comes first.
    await page.goto(address + "/tasks");
    await page.getByRole("link", { name: "New task" }).click();
    await button(page, "Use an example").click();
    await page.getByText("30 points to reach, 3 mistakes to avoid").waitFor();
    await shot(page, "task-form");
    done("a task can be saved unfinished and without a key");

    // Long enough for the page, which asks every 5 seconds, to see it run.
    const prompt = "Order soil for spring. [wait: 8] [sol: Order 14 pallets.]";
    await box("title").fill("Soil");
    await box("prompt").fill(prompt);
    await box("golden").fill("Order 14 pallets.");
    await box("rubric").fill('+5 Says "15 pallets"\n5 Says "a fee"');
    await page.getByText('“5 Says "a fee"” needs points').waitFor();
    await box("rubric").fill('+5 Says "15 pallets"\n-3 Says "a fee"');
    await check.dblclick();
    await page.waitForURL(/\/tasks\/t-/);
    await page.evaluate(() => (window.untouched = true));
    await shows(page, "Grading your answer");
    await page.getByText("Thinking for").first().waitFor();
    await shot(page, "task-checking");
    await shows(page, "Full marks 0 of 3 times");
    const lost = tries(page).getByText("It doesn’t say 15 pallets.");
    assert.equal(await lost.filter({ visible: true }).count(), 3);
    assert.equal(paid(prompt), "sol sol sol", "a double click checks once");
    await shot(page, "task-lost");

    // A link and Back ask first while a change isn't saved.
    await box("golden").click();
    await box("golden").fill("Order 15 pallets.");
    for (const leave of [
      () => page.getByRole("link", { name: "All tasks" }).click(),
      () => page.evaluate(() => history.back()),
    ]) {
      const asked = page.waitForEvent("dialog");
      const left = leave();
      assert.equal((await asked).message(), "Leave without saving?");
      await (await asked).dismiss();
      await left;
    }
    assert.equal(await box("golden").inputValue(), "Order 15 pallets.");
    await save.click();
    await saved.waitFor();
    await shows(page, "Changed since its check");
    await check.click();
    await shows(page, "Full marks 3 of 3 times");
    assert.equal(await page.evaluate(() => window.untouched), true);
    assert.equal(paid(prompt), "sol sol sol sol sol sol");
    // 100 input and 300 output tokens each.
    assert.equal(await spent(), 6 * 3200);
    await shot(page, "task-passed");
    done("a golden answer is graded three times, fixed and graded again");

    // Then the model does the task, and the same rubric grades its answer.
    await button(page, "Let AI try it").click();
    await shows(page, "GPT-6.2 Sol is working on it");
    await shot(page, "task-attempt");
    await shows(page, "GPT-6.2 Sol lost points in 1 of 1 tries");
    const work = tries(page).nth(1);
    await work.getByText("0 of 5 points").waitFor();
    await work.getByText("It doesn’t say 15 pallets.").first().waitFor();
    await work.getByText("Show its whole answer").click();
    await work.getByText("Order 14 pallets.").waitFor();
    assert.equal(await page.evaluate(() => window.untouched), true);
    assert.equal(paid(prompt), Array(8).fill("sol").join(" "));
    // Seven gradings, and an answer of 100 input and 10,000 output tokens.
    assert.equal(await spent(), 7 * 3200 + 100_200);
    await shot(page, "task-stumped");
    done("AI does the task itself, and loses points with the same rubric");

    const path = new URL(page.url()).pathname;
    const other = await page.context().newPage();
    await other.goto(address + path);
    await box("golden").fill("Order 15 pallets now.");
    await save.click();
    await saved.waitFor();
    await box("golden", other).fill("Order 2 pallets.");
    await button(other, "Save").click();
    await other.getByText("was changed in another tab").waitFor();
    assert.equal(await box("golden", other).inputValue(), "Order 2 pallets.");
    await other.close();
    const stranger = await signIn(3);
    for (const to of [path, "/api/ai-tests" + path.slice(6)]) {
      assert.equal((await stranger.request.get(address + to)).status(), 404);
      assert.equal((await page.request.get(address + to)).status(), 200);
    }
    done("no tab overwrites newer text, and nobody else can open a task");

    // GPT-6.2 Sol does this one right, so Claude tries it too. The expert's
    // own answer is only in a golden file.
    await saveKey(page, "Anthropic", keys.Anthropic);
    await page.goto(address + path);
    const easy = "Order! [sol: Order 15 pallets.] [opus: Order 14 pallets.]";
    const choose = (button, name, text) =>
      page
        .getByRole("button", { name: button })
        .locator("xpath=following-sibling::input")
        .setInputFiles({ name, mimeType: "", buffer: Buffer.from(text) });
    await choose("Add input files", "all.zip", "PK");
    await page.getByText("Unpack a ZIP first").waitFor();
    await choose("Add input files", "stock.csv", "bags\n120\n");
    await choose("Add input files", "stock.csv", "bags\n140\n");
    await choose("Add golden files", "plan für März.md", "Order 15 pallets.");
    assert.equal(await page.getByText("not saved yet").count(), 2);
    assert.equal(await page.getByText("Unpack a ZIP first").count(), 0);
    await box("prompt").fill(easy);
    await box("golden").fill("");
    await shot(page, "task-files");
    // A lost connection loses neither the text nor the files.
    await page.context().setOffline(true);
    await check.click();
    await page.getByText("Could not send this.").waitFor();
    await page.context().setOffline(false);
    assert.equal(await box("prompt").inputValue(), easy);
    await check.click();
    await shows(page, "Full marks 3 of 3 times");
    assert.equal(await page.getByText("not saved yet").count(), 0);
    await button(page, "Let AI try it").click();
    await shows(page, "Claude Opus 5.6 lost points in 1 of 1 tries");
    await tries(page).nth(1).getByText("Full marks").waitFor();
    assert.equal(paid(easy), "sol sol sol sol sol opus sol");
    assert.equal(
      calls(easy, "files"),
      [
        ...Array(3).fill("plan für März.md,stock.csv"),
        ...Array(4).fill("stock.csv"),
      ].join(" "),
      "AI that does the task never gets a golden file",
    );
    await shot(page, "task-both");
    await page.goto(address + "/tasks");
    await page.getByText("Claude Opus 5.6 lost points in 1 of 1").waitFor();
    await page.goto(address + path);
    done("a task with files that the first model solves goes to the next one");

    const link = page.getByRole("link", { name: "plan für März.md" });
    const download = page.waitForEvent("download");
    await link.click();
    const file = await download;
    assert.equal(file.suggestedFilename(), "plan für März.md");
    assert.equal(readFileSync(await file.path(), "utf8"), "Order 15 pallets.");
    const to = address + (await link.getAttribute("href"));
    assert.equal((await stranger.request.get(to)).status(), 404);
    assert.equal((await page.request.get(to + "x")).status(), 404);
    assert.equal((await fetch(to)).status, 401);
    // Saved again without it, there is no answer left to check.
    await button(page, "Remove plan für März.md").click();
    await check.click();
    await page.getByText("or add a golden file").waitFor();
    await box("golden").fill("Order 15 pallets.");
    await save.click();
    await saved.waitFor();
    await shows(page, "Changed since its check");
    assert.equal((await page.request.get(to)).status(), 404);
    done("only the owner can download a file, and it goes when removed");

    await box("prompt").fill("Order soil. [wait: 600]");
    await check.click();
    await page.getByText("Thinking for").nth(2).waitFor();
    await button(page, "Stop").click();
    await shows(page, "Not finished");
    await page.getByText("It may have cost up to").first().waitFor();
    await shot(page, "task-stopped");
    assert.ok((await spent()) > 500_000, "an unknown bill stays counted");
    await page.goto(address + "/tasks");
    await shot(page, "task-list");

    await page.setViewportSize({ width: 375, height: 800 });
    for (const [name, to] of [
      ["phone-tasks", "/tasks"],
      ["phone-new-task", "/tasks/new"],
      ["phone-task", path],
    ]) {
      await page.goto(address + to);
      await fits(page, to);
      await shot(page, name);
    }
    const top = async (part) => (await part.boundingBox()).y;
    assert.ok((await top(tries(page).last())) < (await top(box("title"))));
    // A read-only account sees the text and can't change it.
    const account = auth.find("user-5@example.invalid");
    account.workbench = { role: "viewer" };
    await page.reload();
    await page.getByText("Read-only").first().waitFor();
    assert.equal(await box("golden").isDisabled(), true);
    assert.equal(await page.locator("main button").count(), 0);
    await page.getByRole("link", { name: "stock.csv" }).waitFor();
    account.workbench = undefined;
    await page.reload();
    await page.getByText("Delete this task").click();
    await button(page, "Confirm delete").click();
    await page.waitForURL((url) => url.pathname === "/tasks");
    assert.equal(await page.locator(".ai-list li").count(), 1, "the draft");
    const [left] = await sql`select count(*)::int as n from ai_tries
      where owner_id = 'user-5'`;
    assert.equal(left.n, 0);
    done("a check stops, tasks fit a phone, and a deleted one is gone");
  }
  await Promise.all([firstQuestions(), everyResult(), datasetRuns(), tasks()]);
  assert.deepEqual(errors, []);
}

await withLocalStack(
  5,
  async ({ url, sql, auth }) => {
    const workers = [startWorker(url), startWorker(url)];
    const browser = await chromium.launch();
    try {
      await Promise.all(workers.map(started));
      await journeys(browser, sql, auth);
    } finally {
      await browser.close();
      for (const worker of workers) {
        if (worker.exitCode !== null) continue;
        const gone = once(worker, "exit");
        worker.kill();
        await gone;
      }
    }
  },
  { keySecret },
);
console.log("OpenAI and Claude models work. Screenshots: " + shots);
