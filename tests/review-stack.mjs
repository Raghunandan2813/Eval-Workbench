// Review task end to end: a browser writes a task, uploads its files, reviews
// it, edits it during a review, accepts a question and compares versions, with
// two web processes, the real worker and a real PostgreSQL.
// A worker that asks an AI would reach tests/mock-ai.mjs, which counts it.
// Everything stays on this computer and the task is made up. Build first.
// Usage: node --import tsx tests/review-stack.mjs [folder for screenshots]
//        node --import tsx tests/review-stack.mjs --speed
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { drizzle } from "drizzle-orm/postgres-js";
import { address, withLocalStack } from "./local-stack.mjs";
const { directions, large, largeTotals, pack, roles } =
  await import("./retail-pack.ts");
const { claimReview } = await import("../src/lib/db/review-worker.ts");
const { reviewTask } = await import("../src/lib/db/reviews.ts");
const { saveTask } = await import("../src/lib/db/tasks.ts");

const speed = process.argv.includes("--speed");
const shots = (!speed && process.argv[2]) || join(tmpdir(), "review-shots");
mkdirSync(shots, { recursive: true });
const paidLog = join(shots, "paid.log");
writeFileSync(paidLog, "");
const done = (what) => console.log("ok:", what);
const keySecret = randomBytes(32).toString("base64");

const text = {
  sector: "Retail Trade",
  prompt: "Compare the two counts and write handoff.xlsx for the next shift.",
  golden: "See the workbook.",
  rubric:
    "+5 Has one row for each record.\n+3 Says what stays open.\n-4 Turns a missing receipt into 0.",
};
const spec = {
  deliverable: "An Excel workbook, handoff.xlsx, with one row for each record",
  rules: "retail-inventory",
  ...{ roles, directions, repair: false },
  proof: ["RI-02", "", "RI-04"],
};
const good = await pack(large, { totals: largeTotals });
const wrong = await pack(large, {
  totals: largeTotals,
  change: (rows) =>
    rows.map((r, i) => (i ? r : { ...r, net: Number(r.net) + 1 })),
});
const golden = wrong.find((f) => f.golden);

const workers = new Set();
async function startWorker(url) {
  const worker = spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./tests/mock-ai.mjs", "src/worker.ts"],
    {
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        DATABASE_URL: url,
        // As on a real host. The journeys show that it works without it.
        WORKER_LISTEN_URL: speed ? url : "",
        PROVIDER_KEY_ENCRYPTION_KEY: keySecret,
        GROQ_API_KEY: "",
        GEMINI_API_KEY: "",
        MOCK_AI_LOG: paidLog,
      },
    },
  );
  workers.add(worker);
  worker.lines = "";
  worker.stdout.on("data", (data) => (worker.lines += data));
  await once(worker.stdout, "data");
  return worker;
}
async function stopWorker(worker) {
  workers.delete(worker);
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const gone = once(worker, "exit");
  // Nothing in it gets a chance to finish or to tidy up.
  worker.kill("SIGKILL");
  await gone;
}
async function until(what, check) {
  for (let i = 0; i < 1500; i++) {
    const value = await check();
    if (value) return value;
    await wait(20);
  }
  throw Error("Waited too long until " + what);
}

async function journeys({ browser, sql, auth, url, dispatch }) {
  const errors = [];
  const conn = drizzle(sql);
  const count = async (from) =>
    (await sql.unsafe("select count(*)::int as n from " + from))[0].n;
  async function open(n, path = "/tasks") {
    const context = await browser.newContext({
      viewport: { width: 1360, height: 950 },
    });
    await context.addCookies([
      { name: "ew-session", value: "fixture-" + n, url: address },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(address + path);
    return page;
  }
  const make = async (owner, files, over = {}) => {
    const from = { id: "", seen: "", nonce: randomUUID() };
    const task = { title: "Stock handoff", ...text, ...over };
    const all = files.map((f) => ({ size: f.data.length, tokens: 1, ...f }));
    return saveTask(conn, owner, from, task, false, all);
  };
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const report = (page) => page.locator("#review");
  const shot = (page, name) =>
    page.screenshot({ path: join(shots, name + ".png"), fullPage: true });
  // Waits until one of the four conclusions has this label.
  const concluded = (page, name, label) =>
    report(page)
      .locator(".review-cards > div")
      .filter({ has: page.getByText(name, { exact: true }) })
      .locator(".ai-state")
      .getByText(label, { exact: true })
      .waitFor();
  const choose = (page, name, files) =>
    page
      .getByRole("button", { name })
      .locator("xpath=following-sibling::input")
      .setInputFiles(
        files.map((f) => ({ name: f.name, mimeType: "", buffer: f.data })),
      );
  async function fill(page) {
    const box = (name) => report(page).locator(`[name="${name}"]`);
    await box("deliverable").fill(spec.deliverable);
    await box("rules").selectOption(spec.rules);
    for (const [name, slot] of Object.entries(roles))
      await box("role:" + name).selectOption(slot);
    await box("directions").fill("RESERVE > SHELF");
    for (const [i, rule] of spec.proof.entries())
      await box("proof").nth(i).selectOption(rule);
  }
  // What the button sends, to send it again as somebody else.
  const sent = async (page, press) => {
    const asked = page.waitForRequest((r) => !!r.headers()["next-action"]);
    await press();
    const request = await asked;
    const { "content-type": type, "next-action": action } = request.headers();
    return {
      url: request.url(),
      headers: { "content-type": type, "next-action": action, origin: address },
      data: request.postDataBuffer(),
    };
  };

  // One worker has just taken an account's first review, which a second worker
  // can't see yet. It leaves the other review of that account in line.
  for (const { id, changedAt } of [
    await make("user-5", good),
    await make("user-5", good),
  ])
    await reviewTask(conn, "user-5", id, changedAt, spec);
  await conn.transaction(async (tx) => {
    assert.ok(await claimReview(tx));
    assert.equal(await claimReview(conn), null);
  });
  await sql`delete from ai_tasks where owner_id = 'user-5'`;
  await sql`delete from task_blobs where owner_id = 'user-5'`;
  done("two workers at once never take two reviews of one account");

  // No worker yet, so the review waits in line.
  const page = await open(1);
  for (const [name, value] of Object.entries({ title: "Handoff", ...text }))
    if (name !== "sector") await page.locator(`[name="${name}"]`).fill(value);
  await page.locator('[name="sector"]').selectOption(text.sector);
  await choose(
    page,
    "Add input files",
    good.filter((f) => !f.golden),
  );
  await choose(
    page,
    "Add golden files",
    good.filter((f) => f.golden),
  );
  await button(page, "Save").click();
  await page.waitForURL(/\/tasks\/t-/);
  const path = new URL(page.url()).pathname;
  await fill(page);
  await report(page).locator('[name="directions"]').fill("RESERVE SHELF");
  const start = button(page, "Review task");
  await start.click();
  await report(page).getByText("Write one direction in each line").waitFor();
  assert.equal(await count("task_revisions"), 0);
  await report(page).locator('[name="directions"]').fill("RESERVE > SHELF");
  await page.evaluate(() => (window.untouched = true));
  await start.dblclick();
  await report(page).getByText("13 of 32 checks are done").waitFor();
  await concluded(page, "Readiness", "Checking");
  assert.equal(await count("task_reviews"), 1);
  await shot(page, "waiting");
  done("a double click freezes one version, and shows what is outstanding");

  // The task changes while its review is still in line.
  const again = button(page, "Review it again");
  await choose(page, "Add golden files", [golden]);
  await report(page).getByText("Review it again").first().click();
  await again.click();
  await report(page).getByText("Save it first").waitFor();
  assert.equal(await count("task_revisions"), 1);
  await button(page, "Save").click();
  await report(page).getByText("Save it first").waitFor({ state: "hidden" });
  const changed = report(page).getByText("You changed the task after this");
  await changed.waitFor();
  const first = await startWorker(url);
  await report(page).getByText("25 of 32 checks ran").waitFor();
  assert.equal(await page.evaluate(() => window.untouched), true);
  // The first version had the right workbook, so its report has no failure.
  assert.equal(
    await report(page)
      .getByText(/^Fail \(/)
      .count(),
    0,
  );
  await changed.waitFor();
  await concluded(page, "Readiness", "Not ready");
  for (const name of ["Answer correctness", "Similarity", "Difficulty for AI"])
    await concluded(page, name, "Untested");
  await shot(page, "first-version");
  done("an edit during a review leaves the report with its own version");

  await again.click();
  await report(page).getByText("Version 2, saved").waitFor();
  await report(page).getByText("Fail (1)").waitFor();
  const [where, expected, found] = await report(page)
    .locator(".review-examples li")
    .first()
    .locator("span")
    .allTextContents();
  assert.match(where, /handoff\.xlsx, sheet Handoff, row 2, F2/);
  assert.deepEqual(
    [expected, found],
    ["Expected: net -1 for K-201 at RSV-1", "Found: 0"],
  );
  await shot(page, "second-version");
  // Accepting keeps the finding as it is, and is no pass.
  const question = report(page)
    .locator("li")
    .filter({ hasText: "R-02, version" });
  await question.getByText("This is fine as it is").click();
  await question.locator("textarea").fill("I read the sheet with a colleague.");
  await button(page, "Accept with this reason").first().click();
  await report(page).getByText("Accepted by you (1)").click();
  await question.getByText("“I read the sheet with a colleague.”").waitFor();
  await question.getByText("No program checks 1 of 3 rubric lines").waitFor();
  await report(page).getByText("All versions (2)").click();
  await page.getByRole("link", { name: "Version 1" }).click();
  await report(page).getByText("This is an earlier version").waitFor();
  assert.equal(
    await report(page)
      .getByText(/^Fail \(/)
      .count(),
    0,
  );
  assert.equal(await again.count(), 0, "an old version starts nothing");
  const file = (on, revision) =>
    on.request.get(
      `${address}/api${path}/file?name=handoff.xlsx${revision ? "&revision=" + revision : ""}`,
    );
  const right = good.find((f) => f.golden);
  assert.ok(right.data.equals(await (await file(page, 1)).body()));
  assert.ok(golden.data.equals(await (await file(page, 2)).body()));
  assert.ok(golden.data.equals(await (await file(page)).body()));
  done("versions keep their own report and files, and a reason is no pass");

  // From the list to the last version. Then only the sector changes, which
  // doesn't touch the grades, and the next report shows by itself.
  await page.getByRole("link", { name: "Version 2" }).click();
  await report(page).getByText("Version 2, saved").waitFor();
  await page.locator('[name="sector"]').selectOption("Wholesale Trade");
  await report(page).getByText("Review it again").first().click();
  await again.click();
  await report(page).getByText("Save it first").waitFor();
  await button(page, "Save").click();
  await report(page).getByText("Save it first").waitFor({ state: "hidden" });
  await again.click();
  await report(page).getByText("Version 3, saved").waitFor();
  await report(page).getByText("25 of 32 checks ran").waitFor();
  done("the next report shows after the last one was opened from the list");

  // Four tabs at once, on two web processes.
  const twin = await make("user-2", good);
  const tabs = [await open(2, "/tasks/" + twin.id)];
  for (let i = 0; i < 3; i++) tabs.push(await tabs[0].context().newPage());
  await Promise.all(
    tabs.map(async (tab, i) => {
      if (i) await tab.goto(tabs[0].url());
      await fill(tab);
    }),
  );
  await Promise.all(tabs.map((tab) => button(tab, "Review task").dblclick()));
  await Promise.all(
    tabs.map((tab) => report(tab).getByText("25 of 32 checks ran").waitFor()),
  );
  assert.equal(await count("task_reviews where owner_id = 'user-2'"), 1);
  assert.equal(await count("task_findings where owner_id = 'user-2'"), 32);
  assert.ok(dispatch.every(Boolean), "both web processes were used");
  // One of them has newer text now, so the others can't review the old one.
  await tabs[0].locator('[name="golden"]').fill("Another answer.");
  await button(tabs[0], "Save").click();
  await report(tabs[0]).getByText("You changed the task after this").waitFor();
  await report(tabs[1]).getByText("Review it again").first().click();
  await button(tabs[1], "Review it again").click();
  await report(tabs[1]).getByText("changed in another tab").waitFor();
  assert.equal(await count("task_revisions where owner_id = 'user-2'"), 1);
  done("four tabs make one review, and an old tab can't start another");

  // Somebody else with the task's address, and with its owner's own requests.
  await page.goto(address + path);
  const start2 = await sent(page, () =>
    report(page)
      .getByText("Review it again")
      .first()
      .click()
      .then(() => again.click()),
  );
  const accept = await sent(page, async () => {
    await report(page).getByText("This is fine as it is").first().click();
    await report(page).locator("textarea[name=note]").first().fill("Fine.");
    await button(page, "Accept with this reason").first().click();
  });
  const stranger = await open(3);
  for (const to of [
    path,
    path + "?revision=1",
    `/api${path}/file?name=handoff.xlsx&revision=1`,
    "/api/ai-tests" + path.slice(6),
  ]) {
    assert.equal((await stranger.request.get(address + to)).status(), 404, to);
    assert.equal((await page.request.get(address + to)).status(), 200, to);
  }
  const all = "task_findings where accepted_at is not null";
  const accepted = await until("it is accepted", async () => {
    const n = await count(all);
    return n > 1 && n;
  });
  const post = async (on, { url, ...request }) =>
    (await on.request.post(url, request)).text();
  assert.match(await post(stranger, start2), /This task was deleted/);
  assert.match(await post(stranger, accept), /already accepted/);
  // A viewer reads its own reports, and changes nothing.
  auth.find("user-2@example.invalid").workbench = { role: "viewer" };
  await tabs[0].reload();
  await report(tabs[0]).getByText("25 of 32 checks ran").waitFor();
  for (const name of ["Review it again", "This is fine as it is"])
    assert.equal(await report(tabs[0]).getByText(name).count(), 0, name);
  for (const request of [start2, accept])
    assert.match(await post(tabs[0], request), /account is required/);
  assert.equal(await count("task_revisions where owner_id = 'user-3'"), 0);
  assert.equal(await count(all), accepted);
  done("nobody else can open, start or accept, and a viewer only reads");

  // Files as nobody would make them. The upload would refuse some of these.
  const bad = (name, data) => ({ name, golden: false, data });
  const odd = await make("user-4", [
    bad("cut.xlsx", good[1].data.subarray(0, 900)),
    bad(
      "locked.xlsx",
      Buffer.from("d0cf11e0a1b11ae1".padEnd(1200, "0"), "hex"),
    ),
    bad("words.docx", Buffer.from("no document")),
    bad("deep.json", Buffer.from("[".repeat(200_000))),
    bad(
      "laughs.xml",
      Buffer.from(
        '<!DOCTYPE x [<!ENTITY a "ha"><!ENTITY b "&a;&a;">]><x>&b;</x>',
      ),
    ),
    bad("picture.png", Buffer.from("PNG")),
    bad("fine.csv", Buffer.from("a,b\n1,2\n")),
  ]);
  const plain = { ...spec, rules: "", roles: {}, directions: [], proof: [] };
  await reviewTask(conn, "user-4", odd.id, odd.changedAt, plain);
  const other = await open(4, "/tasks/" + odd.id);
  await report(other)
    .getByText(/^7 of 19 checks ran/)
    .waitFor();
  const opened = await sql`select place, conclusion, execution
    from task_findings where owner_id = 'user-4' and rule = 'F-01'
    order by place`;
  assert.deepEqual(
    opened.map((f) => [f.place, f.conclusion, f.execution].join()),
    [
      "cut.xlsx,untested,unsupported",
      "deep.json,untested,unsupported",
      "fine.csv,pass,done",
      "laughs.xml,untested,unsupported",
      "locked.xlsx,untested,unsupported",
      "picture.png,untested,unsupported",
      "words.docx,untested,unsupported",
    ],
  );
  await shot(other, "odd-files");
  done("broken and hostile files are untested, never failed or passed");

  // Its worker is killed in the middle, and another one takes over.
  const rows = Array.from({ length: 45_000 }, (_, i) => `K-${i},RSV-1,${i}`);
  const heavy = bad("large.csv", Buffer.from("a,b,c\n" + rows.join("\n")));
  const big = await make("user-3", [
    ...good,
    ...[1, 2, 3].map((i) => ({ ...heavy, name: `large ${i}.csv` })),
  ]);
  await reviewTask(conn, "user-3", big.id, big.changedAt, spec);
  const state = async () =>
    (
      await sql`select status, claims,
        (select count(*)::int from task_findings f
          where f.review_id = r.id and execution = 'waiting') as waiting
      from task_reviews r where owner_id = 'user-3'`
    )[0];
  await until("it runs", async () => (await state()).status === "running");
  await stopWorker(first);
  const lost = await state();
  assert.equal(lost.status, "running");
  assert.ok(lost.waiting > 0);
  // Nobody waits 90 seconds in a test.
  await sql`update task_reviews set due = now() where owner_id = 'user-3'`;
  const second = await startWorker(url);
  await until("it is done", async () => (await state()).status === "done");
  assert.deepEqual(
    { ...(await state()) },
    { status: "done", claims: 2, waiting: 0 },
  );
  done("a killed worker's review is finished by the next one");

  for (const [name, scheme] of [
    ["phone-light", "light"],
    ["phone-dark", "dark"],
  ]) {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(address + path);
    await page.evaluate(() =>
      document
        .querySelectorAll("#review details")
        .forEach((d) => (d.open = true)),
    );
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
      name + " is wider than a phone",
    );
    await shot(page, name);
  }
  assert.equal(readFileSync(paidLog, "utf8"), "");
  assert.equal(await count("ai_tries"), 0);
  assert.equal(await count("usage_limits where key like 'ai-%'"), 0);
  const { lines } = second;
  assert.doesNotMatch(lines, /handoff|K-2|user-|xlsx|csv/i);
  assert.match(lines, /Review task: \d+ checks done in \d+ ms/);
  done("it fits a phone, no AI was asked, nothing was spent or logged");

  // Without the database update: everything else about tasks still works.
  await sql`drop table task_findings, task_reviews, task_revision_files,
    task_revisions, task_blobs`;
  await page.goto(address + path);
  await report(page).getByText("hasn’t been applied").waitFor();
  await page.locator('[name="golden"]').fill("Saved without it.");
  await button(page, "Save").click();
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.equal((await file(page)).status(), 200);
  await page.getByText("Delete this task").click();
  await button(page, "Confirm delete").click();
  await page.waitForURL((to) => to.pathname === "/tasks");
  assert.equal(await count("ai_tasks where owner_id = 'user-1'"), 0);
  done("without its tables, tasks can be read, saved and deleted as before");
  assert.deepEqual(errors, []);
}

// The 80 records again and again, each time with new files, so no result can
// be used twice. The time is from the click's transaction to the last result.
async function timing({ sql, url, browser }) {
  const conn = drizzle(sql);
  const worker = await startWorker(url);
  const seconds = async (owner) => {
    const [{ s }] = await sql`select extract(epoch from
        max(finished_at) - max(asked_at))::float8 as s
      from task_reviews where owner_id = ${owner}`;
    return s;
  };
  const percent = (times, p) =>
    times.toSorted((a, b) => a - b)[Math.ceil((times.length * p) / 100) - 1];
  const say = (what, times) =>
    console.log(
      `${what}: ${times.length} runs, half within ${percent(times, 50).toFixed(2)} s, 95% within ${percent(times, 95).toFixed(2)} s, longest ${Math.max(...times).toFixed(2)} s, ${times.filter((t) => t > 2).length} over 2 s`,
    );
  let made = 0;
  const task = async (owner) => {
    const own = "N" + ++made + "-";
    const files = await pack(
      large.map(([product, ...line]) => [own + product, ...line]),
      { totals: largeTotals },
    );
    const from = { id: "", seen: "", nonce: randomUUID() };
    const all = files.map((f) => ({ size: f.data.length, tokens: 1, ...f }));
    return saveTask(conn, owner, from, { title: "80", ...text }, false, all);
  };
  const review = async (owner, { id, changedAt }) => {
    await reviewTask(conn, owner, id, changedAt, spec);
    await until("done", async () => {
      const [r] = await sql`select status from task_reviews
        where owner_id = ${owner} order by asked_at desc limit 1`;
      return r.status === "done";
    });
    const time = await seconds(owner);
    const [{ n }] = await sql`select count(*)::int as n from task_findings
      where owner_id = ${owner} and rule like 'RI-%' and conclusion = 'pass'`;
    assert.equal(n, 10, "every run checks the 80 records");
    await sql`delete from ai_tasks where owner_id = ${owner}`;
    return time;
  };
  // Two accounts, and a pause of any length before each click.
  const times = [];
  await Promise.all(
    ["user-1", "user-2"].map(async (owner) => {
      for (let i = 0; i < 50; i++) {
        const next = await task(owner);
        await wait(Math.random() * 1000);
        times.push(await review(owner, next));
      }
    }),
  );
  say("80 records", times);
  // By the worker's own log. A busy computer shows in the second.
  const log = [
    ...worker.lines.matchAll(/in (\d+) ms, after (\d+) ms in line/g),
  ];
  say(
    "of that in line",
    log.map((m) => m[2] / 1000),
  );
  say(
    "of that checking",
    log.map((m) => m[1] / 1000),
  );
  // From the click to the finished report on the screen.
  const context = await browser.newContext();
  await context.addCookies([
    { name: "ew-session", value: "fixture-3", url: address },
  ]);
  const page = await context.newPage();
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const { id, changedAt } = await task("user-3");
    // The form then starts with these choices.
    await reviewTask(conn, "user-3", id, changedAt, spec);
    await until("done", () => seconds("user-3"));
    await sql`update task_findings set execution = 'failed', conclusion = 'untested'
      where owner_id = 'user-3' and rule ~ '^(F-01|RI-)'`;
    await sql`update task_reviews set status = 'failed' where owner_id = 'user-3'`;
    await page.goto(address + "/tasks/" + id);
    await wait(Math.random() * 1000);
    const clicked = performance.now();
    await page.getByRole("button", { name: "Review it again" }).click();
    // Looked at with every frame. waitFor() can be half a second late.
    await page.waitForFunction(
      () => document.body.innerText.includes("25 of 32 checks ran"),
      null,
      { polling: "raf" },
    );
    seen.push((performance.now() - clicked) / 1000);
    await sql`delete from ai_tasks where owner_id = 'user-3'`;
  }
  say("From click to screen", seen);
  // Everybody at once.
  const crowd = Array.from({ length: 20 }, (_, i) => "user-" + (i + 4));
  const ready = await Promise.all(
    crowd.map(async (owner) => [owner, await task(owner)]),
  );
  say("20 accounts at once", await Promise.all(ready.map((r) => review(...r))));
}

await withLocalStack(
  23,
  async (stack) => {
    const browser = await chromium.launch();
    try {
      await (speed ? timing : journeys)({ ...stack, browser });
    } finally {
      await browser.close();
      for (const worker of workers) await stopWorker(worker);
    }
  },
  { keySecret },
);
console.log(speed ? "Measured." : "Review task works. Screenshots: " + shots);
