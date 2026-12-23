// The Tasks pages in a browser, signed in, through the proxy with the local
// database and the Auth stand-in: write the made-up task field by field,
// save versions, Back with unsaved changes, a tab that is behind, a list
// that is too long, practice grades, old versions, a phone, read-only and
// other accounts, and addresses that are not pages. Nothing leaves this
// computer. Needs a production build; screenshots go to the folder given
// as the first argument, if any.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { drizzle } from "drizzle-orm/postgres-js";
import { address, withLocalStack } from "./local-stack.mjs";
import { good } from "./task-fixture.ts";
import { normalize, points, scoreTicks, percent } from "../src/lib/task.ts";
import { saveTask } from "../src/lib/db/tasks.ts";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const t = normalize(good());
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const cookie = (user) => [
  { name: "ew-session", value: "fixture-" + user, url: address },
];
async function status(path, user) {
  const res = await fetch(address + path, {
    redirect: "manual",
    headers: user ? { cookie: "ew-session=fixture-" + user } : {},
  });
  return {
    status: res.status,
    html: (await res.text()).replaceAll("<!-- -->", ""),
  };
}
// The task without the IDs the page made: asks by text, criteria by ask
// number.
const plain = (x) => ({
  ...x,
  asks: x.asks.map((a) => a.text),
  criteria: x.criteria.map(({ id, ask, ...rest }) => ({
    ...rest,
    ask: x.asks.findIndex((a) => a.id === ask),
  })),
});
const errors = [];
function watch(page, name) {
  page.on("pageerror", (e) => errors.push(name + ": " + e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(name + ": " + m.text());
  });
}
async function shot(page, name) {
  if (shots)
    await page.screenshot({ path: join(shots, name + ".png"), fullPage: true });
}
const bar = (page) => page.locator(".task-savebar [role=status]").first();
async function says(locator, text) {
  await locator.filter({ hasText: text }).first().waitFor({ timeout: 15000 });
}

async function fill(page) {
  await page.locator("#task-title").fill(t.title);
  await page.locator("#task-sector").selectOption({ label: t.sector });
  await page.locator("#task-effort").fill(String(t.effort));
  await page.locator("#task-occupation").fill(t.occupation);
  await page.locator("#task-occupationTitle").fill(t.occupationTitle);
  await page.locator("#task-tasks").fill(t.tasks.join("\n"));
  await page.locator("#task-skills").fill(t.skills.join("\n"));
  await page.locator("#task-prompt").fill(t.prompt);
  for (const [i, a] of t.asks.entries()) {
    await page.getByRole("button", { name: "Add a request" }).click();
    await page.getByLabel(`Ask ${i + 1}`, { exact: true }).fill(a.text);
  }
  await page.locator("#task-golden").fill(t.golden);
  // The rubric through the paste box, then each criterion's ask and type.
  await page.getByText("Paste several criteria").click();
  await page
    .locator("#task-paste")
    .fill(t.criteria.map((c) => points(c.weight) + " " + c.text).join("\n"));
  await page.getByRole("button", { name: "Add these criteria" }).click();
  await says(
    page.locator("[role=status]"),
    `Added ${t.criteria.length} criteria.`,
  );
  const rows = page.locator(".task-criteria > li");
  for (const [i, c] of t.criteria.entries()) {
    const row = rows.nth(i);
    if (c.ask)
      await row.getByLabel("Checks").selectOption({
        index: t.asks.findIndex((a) => a.id === c.ask) + 1,
      });
    if (c.kind !== "objective")
      await row.getByLabel("Type").selectOption(c.kind);
    if (c.aspect !== "content")
      await row.getByLabel("About").selectOption(c.aspect);
  }
}

await withLocalStack(3, async ({ sql, auth }) => {
  const db = drizzle(sql);
  const versions = async (id) =>
    (
      await sql`select number from task_versions where task_id = ${id} order by number`
    ).map((r) => r.number);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: address,
    });
    await context.addCookies(cookie(1));
    const page = await context.newPage();
    watch(page, "desktop");

    // The menu has Tasks, and the list starts empty.
    await page.goto(address + "/tasks");
    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Tasks", exact: true })
      .waitFor();
    await page.getByText("No tasks yet").waitFor();
    await shot(page, "1-list-empty");

    // A new task, filled in as the made-up task. The checks beside it
    // find nothing, as the unit test does.
    await page.getByRole("link", { name: "New task" }).first().click();
    await page.waitForURL(address + "/tasks/new");
    await says(page.locator(".task-checks"), "to fix");
    await fill(page);
    await says(page.locator(".task-checks > p"), "Nothing to fix");
    assert.equal(
      await page.locator(".task-checks > p").innerText(),
      "Nothing to fix",
    );
    await shot(page, "2-editor-new");
    // Ctrl+S saves. The task gets its own address in place of /tasks/new.
    await page.keyboard.press("Control+s");
    await page.waitForURL(new RegExp(`/tasks/${UUID}/edit\\?saved=1$`));
    const id = new URL(page.url()).pathname.split("/")[2];
    await says(bar(page), "Saved as version 1.");
    const [v1] = await sql`select v.number, v.content, v.blocking, v.warnings
      from task_versions v join tasks t on t.id = v.task_id
      where t.id = ${id} and t.owner_id = 'user-1'`;
    assert.equal(v1.number, 1);
    assert.deepEqual([v1.blocking, v1.warnings], [0, 0]);
    assert.deepEqual(plain(normalize(v1.content)), plain(t));
    // Back goes to the list, which shows the task: not to an empty form.
    await page.goBack();
    await page.waitForURL(address + "/tasks");
    await says(page.locator(".task-list"), t.title);
    await says(page.locator(".task-list"), "Ready");
    await page.goForward();
    await page.waitForURL(/\/edit\?saved=1$/);
    await says(bar(page), "Saved as version 1.");

    // With unsaved changes a link asks first; staying keeps them.
    await page.locator("#task-title").fill(t.title + " (Q3)");
    await says(bar(page), "Unsaved changes · on version 1");
    let asked = "";
    page.once("dialog", (d) => ((asked = d.message()), d.dismiss()));
    await page.getByRole("link", { name: "View task" }).click();
    await page.waitForTimeout(400);
    assert.equal(asked, "Leave this page? Your changes are not saved.");
    assert.match(page.url(), /\/edit\?saved=1$/);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(page), "Saved as version 2.");
    assert.deepEqual(await versions(id), [1, 2]);
    // Saving the same text again adds nothing.
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(page), "No changes since version 2.");
    assert.deepEqual(await versions(id), [1, 2]);

    // Back with unsaved changes: the tab keeps a copy, offered on return.
    await page.locator("#task-golden").fill(t.golden + "\n\nThank you.");
    await page.waitForTimeout(700);
    await page.goBack();
    await page.waitForURL(address + "/tasks");
    // The list shows version 2, not the page kept from before the save.
    await says(page.locator(".task-list"), t.title + " (Q3)");
    await page.goForward();
    await page.waitForURL(/\/edit\?saved=1$/);
    await page.getByText("This tab kept changes you didn't save").waitFor();
    await page.getByRole("button", { name: "Restore them" }).click();
    assert.match(
      await page.locator("#task-golden").inputValue(),
      /Thank you\.$/,
    );
    await says(bar(page), "Unsaved changes · on version 2");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(page), "Saved as version 3.");

    // A second tab saves first. This one is told, and can save anyway.
    // The second tab's hours are outside the checks' range: the check says
    // so, and the Save button still saves, as Ctrl+S does.
    const other = await context.newPage();
    watch(other, "second tab");
    await other.goto(address + `/tasks/${id}/edit`);
    await other.locator("#task-effort").fill("100");
    await says(other.locator(".task-checks"), "from 0.5 to 80.");
    await other.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(other), "Saved as version 4.");
    await other.close();
    await page.locator("#task-effort").fill("3.5");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(page), "This task was saved in another tab as version 4.");
    await page
      .getByRole("button", { name: "Save as version 5 anyway" })
      .click();
    await says(bar(page), "Saved as version 5.");
    assert.deepEqual(await versions(id), [1, 2, 3, 4, 5]);

    // A list the server would refuse: the editor names it and sends nothing.
    await page.locator("#task-skills").fill(Array(16).fill("Skill").join("\n"));
    await says(bar(page), "List up to 15 skills, each up to 300 characters.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "task-skills",
    );
    await page.locator("#task-skills").fill(t.skills.join("\n"));
    await says(bar(page), "Saved as version 5.");
    // Hours over the limit, the same way.
    await page.locator("#task-effort").fill("1001");
    await says(bar(page), "Hours can be up to 1,000.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "task-effort",
    );
    await page.locator("#task-effort").fill("3.5");
    await says(bar(page), "Saved as version 5.");
    assert.deepEqual(await versions(id), [1, 2, 3, 4, 5]);
    await shot(page, "3-editor-saved");

    // The task's page: copy the prompt, grade a model's answer and the
    // golden answer, then delete a grade.
    await page.getByRole("link", { name: "View task" }).click();
    await page.waitForURL(address + `/tasks/${id}`);
    await says(page.locator(".task-meta"), "Version 5");
    const practice = page.locator(".task-practice");
    await practice.getByRole("button", { name: "Copy the prompt" }).click();
    await says(practice, "Copied");
    // Windows keeps copied line breaks as \r\n.
    assert.equal(
      (await page.evaluate(() => navigator.clipboard.readText())).replace(
        /\r\n/g,
        "\n",
      ),
      t.prompt,
    );
    await practice.getByLabel("Model and app").fill("GPT-6.2 Sol in ChatGPT");
    await practice
      .getByLabel("Its answer")
      .fill("A made-up answer for the test.");
    const ticked = [
      "crit0001",
      "crit0002",
      "crit0003",
      "crit0004",
      "crit0005",
      "crit0015",
    ];
    for (const c of ticked) {
      const n = t.criteria.findIndex((x) => x.id === c);
      await practice
        .locator(".task-ticks .choice")
        .filter({ hasText: t.criteria[n].text })
        .getByRole("checkbox")
        .check();
    }
    const expected = scoreTicks(
      t.criteria,
      Object.fromEntries(ticked.map((c) => [c, true])),
    );
    await says(practice.locator("output"), percent(expected.score));
    await shot(page, "4-practice");
    await practice.getByRole("button", { name: "Save grade" }).click();
    await says(
      practice,
      `This answer scored ${percent(expected.score)}, so your task beat it.`,
    );
    const grades = page.locator(".task-grades tbody tr");
    await says(grades, "GPT-6.2 Sol in ChatGPT");
    await says(grades, "Missed 6, 7, 8, 9, 10, 11, 12, 13, 14 · Mistakes 15");
    // The form is empty again for the next answer.
    assert.equal(await practice.getByLabel("Its answer").inputValue(), "");
    // The golden answer, every positive criterion met.
    await practice.getByLabel("My golden answer, to check the rubric").check();
    for (const box of await practice
      .locator("fieldset", { hasText: "What it got right" })
      .getByRole("checkbox")
      .all())
      await box.check();
    // Text matching ignores case, and "Not solved" holds "solved".
    await says(practice.locator("output"), "100%");
    await practice.getByRole("button", { name: "Save grade" }).click();
    await says(practice, "Saved. Your golden answer meets every criterion.");
    await says(grades, "Meets every criterion");
    await says(page.locator(".task-rubric"), "Met by 1 of 1");
    await says(page.locator(".task-rubric"), "Made by 1 of 1");
    const stored =
      await sql`select g.source, g.score, g.solved from practice_grades g
      join task_versions v on v.id = g.version_id
      where v.task_id = ${id} and v.number = 5 order by g.source`;
    assert.deepEqual(
      stored.map((g) => [g.source, g.score, g.solved]),
      [
        ["golden", 10000, true],
        ["model", Math.floor(expected.score * 10000 + 1e-6), false],
      ],
    );
    await shot(page, "5-task-page");
    page.once("dialog", (d) => d.accept());
    await grades
      .filter({ hasText: "GPT-6.2 Sol" })
      .getByRole("button", { name: "Delete this grade" })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".task-grades tbody tr").length === 1,
    );

    // An old version: read it, then bring it back as the newest.
    await page.getByRole("link", { name: "Version 1", exact: true }).click();
    await page.waitForURL(address + `/tasks/${id}?v=1`);
    await page
      .getByText("This is version 1. The newest is version 5.")
      .waitFor();
    assert.equal(await page.locator(".task-practice").count(), 0);
    await page.getByRole("link", { name: "Edit from this version" }).click();
    await page.waitForURL(address + `/tasks/${id}/edit?from=1`);
    await says(bar(page), "Filled from version 1 · save to make it version 6");
    assert.equal(await page.locator("#task-title").inputValue(), t.title);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await says(bar(page), "Saved as version 6.");
    // The address no longer names version 1, so a reload opens the newest.
    await page.waitForURL(address + `/tasks/${id}/edit`);
    await page.reload();
    await page.locator("#task-title").waitFor();
    assert.equal(await bar(page).innerText(), "Version 6");
    const [a, b] = await sql`select hash from task_versions
      where task_id = ${id} and number in (1, 6) order by number`;
    assert.equal(a.hash, b.hash);
    await page.goto(address + "/tasks");
    await says(page.locator(".task-list"), "Not tried");
    await page.getByText("1 of 50 tasks").waitFor();

    // Addresses that are not pages, and other accounts.
    for (const path of [
      "/tasks/not-a-task",
      `/tasks/${randomUUID()}`,
      `/tasks/${id}?v=abc`,
      `/tasks/${id}?v=0`,
      `/tasks/${id}?v=01`,
      `/tasks/${id}?v=99`,
      `/tasks/${id}/edit?from=99`,
      `/tasks/${id}/edit/more`,
      `/tasks/${id}/other`,
      "/tasks/new/edit",
      "/runs/r-d-1-1/edit",
    ])
      assert.equal((await status(path, 1)).status, 404, path);
    assert.equal((await status(`/tasks/${id}?v=1`, 1)).status, 200);
    assert.equal((await status(`/tasks/${id}`, 2)).status, 404);
    assert.equal((await status(`/tasks/${id}/edit`, 2)).status, 404);
    const theirs = await status("/tasks", 2);
    assert.ok(theirs.html.includes("No tasks yet"));
    assert.ok(!theirs.html.includes(t.title));
    // No one signed in: the sign-in page, and no task.
    const visitor = await status(`/tasks/${id}`);
    assert.ok(!visitor.html.includes(t.title));
    assert.ok(visitor.html.includes("Sign in"));

    // A read-only account opens its task but changes nothing.
    const own = randomUUID();
    const made = await saveTask(db, "user-3", own, 0, t);
    assert.ok("number" in made && made.number === 1);
    auth.find("user-3@example.invalid").workbench = { role: "viewer" };
    const list = await status("/tasks", 3);
    assert.ok(list.html.includes(t.title));
    assert.ok(!list.html.includes('href="/tasks/new"'));
    const view = await status(`/tasks/${own}`, 3);
    assert.equal(view.status, 200);
    for (const part of ['id="practice"', "Delete task", `/tasks/${own}/edit`])
      assert.ok(!view.html.includes(part), part);
    assert.equal((await status("/tasks/new", 3)).status, 404);
    assert.equal((await status(`/tasks/${own}/edit`, 3)).status, 404);

    // A phone: one column, nothing wider than the screen, even with a long
    // link in a request and a criterion. Version 5 shows a grades table.
    const link =
      "https://www.example.com/contracts/freight/2026/q3/rate-schedule-appendix-b-fuel-surcharge-table-final-v7.pdf";
    const linked = await saveTask(db, "user-1", id, 6, {
      ...t,
      asks: t.asks.map((a, i) => (i ? a : { ...a, text: a.text + " " + link })),
      criteria: t.criteria.map((c, i) =>
        i ? c : { ...c, text: c.text + " " + link },
      ),
    });
    assert.ok("number" in linked && linked.number === 7);
    const phone = await browser.newContext({
      viewport: { width: 412, height: 915 },
      isMobile: true,
      hasTouch: true,
    });
    await phone.addCookies(cookie(1));
    const small = await phone.newPage();
    watch(small, "phone");
    for (const path of [
      `/tasks/${id}/edit`,
      `/tasks/${id}`,
      `/tasks/${id}?v=5`,
      "/tasks",
    ]) {
      await small.goto(address + path);
      await small.locator("h1").waitFor();
      // Against the screen, not innerWidth: a phone widens innerWidth to
      // fit a page that is too wide.
      const wide = await small.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      assert.ok(wide <= 0, path + " is wider than the screen by " + wide);
      await shot(small, "6-phone" + path.replace(/\W+/g, "-"));
    }
    await phone.close();

    // How long the pages take on the server, signed in.
    for (const path of ["/tasks", `/tasks/${id}`, `/tasks/${id}/edit`]) {
      const times = [];
      for (let i = 0; i < 9; i++) {
        const start = performance.now();
        assert.equal((await status(path, 1)).status, 200);
        times.push(performance.now() - start);
      }
      times.sort((x, y) => x - y);
      console.log(`${path}: median ${Math.round(times[4])} ms`);
    }

    // On a wide screen no table scrolls sideways, even with the link.
    for (const path of [`/tasks/${id}`, `/tasks/${id}?v=5`]) {
      await page.goto(address + path);
      await page.locator("h1").waitFor();
      const sideways = await page.evaluate(() =>
        [...document.querySelectorAll(".overflow-auto")]
          .filter((box) => box.scrollWidth > box.clientWidth + 1)
          .map((box) => box.className),
      );
      assert.deepEqual(sideways, [], path);
    }

    // Deleting the task removes its versions and grades.
    await page.goto(address + `/tasks/${id}`);
    await page.getByText("Delete task", { exact: true }).click();
    await page.getByRole("button", { name: "Confirm delete" }).click();
    await page.waitForURL(address + "/tasks");
    await page.getByText("No tasks yet").waitFor();
    const [left] = await sql`select
      (select count(*)::int from tasks where id = ${id}) as tasks,
      (select count(*)::int from task_versions where task_id = ${id}) as versions`;
    assert.deepEqual(left, { tasks: 0, versions: 0 });
  } finally {
    await browser.close();
  }
  assert.deepEqual(errors, []);
  console.log("Tasks pages: every step passed.");
});
