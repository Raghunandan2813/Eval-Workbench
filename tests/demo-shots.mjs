// Takes the landing page demo's pictures: the app's real pages on the local
// test stack, with the sample CSV, on a wide screen and on a phone. For each
// step in src/app/demo-steps.ts it saves the pictures in public/demo, and in
// src/app/demo-shots.json the area to mark and where the pointer goes, as
// percentages of the picture, so the player can draw them at any size.
// Nothing leaves this computer, and the pictures show only test data.
// Usage, after `next build`: npm run demo:shots [folder for the raw PNGs]
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { format } from "prettier";
import sharp from "sharp";
import { address, withLocalStack } from "./local-stack.mjs";
import {
  demoImage,
  demoScreens,
  demoSteps,
  demoWidths,
} from "../src/app/demo-steps.ts";

const folder = "public/demo";
const manifest = "src/app/demo-shots.json";
const raw = process.argv[2];
const sample = readFileSync("public/sample-outputs.csv");
// Screenshots are taken at twice the CSS size, then made smaller, so every
// size is sharp.
const SCALE = 2;
// Small enough for a landing page, with clean text on the dark surfaces.
const webp = { quality: 82, effort: 6, smartSubsample: true };

// Where the pointer and ring go, per step and screen, in percent.
const areas = Object.fromEntries(demoSteps.map((s) => [s.id, {}]));
const percent = (v, of) => Math.round((v / of) * 10000) / 100;

// Test addresses and the local server's own address, as a visitor would see
// a real workspace's.
async function scrub(page) {
  await page.evaluate(() => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const v = n.nodeValue
        .replace(/user-\d+@example\.invalid/g, "you@example.com")
        .replaceAll(location.origin, "https://eval-workbench.example.com");
      if (v !== n.nodeValue) n.nodeValue = v;
    }
  });
}

async function open(page, path) {
  await page.goto(address + path);
  await page.waitForLoadState("load");
  await page.evaluate(() => document.fonts.ready);
}

// The top bar stays at the top of the screen, over the page.
const BAR = 57;

// Bring the step into view: `view`'s top just under the top bar when the
// marked element still fits on the screen below it. Otherwise the marked
// element goes in the middle of the screen, or its top just under the top
// bar when it's taller than the screen.
async function bringIntoView(page, first, view) {
  const room = page.viewportSize().height - BAR - 16;
  const top = (el) =>
    el.evaluate(
      (node, gap) =>
        scrollTo({
          top: node.getBoundingClientRect().top + scrollY - gap,
          behavior: "instant",
        }),
      BAR + 16,
    );
  const fallback = async () => {
    const box = await first.boundingBox();
    if (box && box.height > room) return top(first);
    await first.evaluate((el) =>
      el.scrollIntoView({ block: "center", inline: "nearest" }),
    );
  };
  if (!view) return fallback();
  await top(view);
  const box = await first.boundingBox();
  if (!box || box.y < BAR || box.y + box.height > page.viewportSize().height)
    await fallback();
}

// One picture: the marked area covers the given elements with a little room
// around them, and the pointer goes to `at` (the first element's middle if
// not given).
async function capture(page, kind, id, { ring: elements, at, view }) {
  const step = demoSteps.find((s) => s.id === id);
  assert.ok(step, "Unknown step " + id);
  for (const el of elements) await el.waitFor({ state: "visible" });
  await bringIntoView(page, elements[0], view);
  await scrub(page);
  // No hover or focus styles in the picture.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  if (kind === "desktop") await page.mouse.move(1, 1);
  const { width, height } = demoScreens[kind];
  const boxes = [];
  for (const el of elements) {
    const box = await el.boundingBox();
    assert.ok(box, id + ": not on the screen");
    boxes.push(box);
  }
  const pad = kind === "phone" ? 4 : 6;
  // Below the top bar, which covers the page under it, unless the part is
  // in a side panel over the whole page.
  const ceiling = (await elements[0].evaluate((el) => !!el.closest("dialog")))
    ? 0
    : BAR + 2;
  const left = Math.max(0, Math.min(...boxes.map((b) => b.x)) - pad);
  const top = Math.max(ceiling, Math.min(...boxes.map((b) => b.y)) - pad);
  const right = Math.min(
    width,
    Math.max(...boxes.map((b) => b.x + b.width)) + pad,
  );
  const bottom = Math.min(
    height,
    Math.max(...boxes.map((b) => b.y + b.height)) + pad,
  );
  assert.ok(right - left > 16 && bottom - top > 16, id + ": area off screen");
  const point = at
    ? await at(boxes[0])
    : {
        x: boxes[0].x + boxes[0].width / 2,
        y: boxes[0].y + boxes[0].height / 2,
      };
  assert.ok(
    point.x > 0 && point.x < width && point.y > 0 && point.y < height,
    id + ": pointer off screen",
  );
  areas[id][kind] = {
    ring: [
      percent(left, width),
      percent(top, height),
      percent(right - left, width),
      percent(bottom - top, height),
    ],
    point: [percent(point.x, width), percent(point.y, height)],
  };
  const png = await page.screenshot({ animations: "disabled", caret: "hide" });
  if (raw) writeFileSync(join(raw, `${id}-${kind}.png`), png);
  const meta = await sharp(png).metadata();
  assert.equal(meta.width, width * SCALE, id + ": wrong picture width");
  for (const w of demoWidths[kind])
    await sharp(png)
      .resize({ width: w, kernel: "lanczos3" })
      .webp(webp)
      .toFile(join(out, demoImage(id, kind, w).replace(/^\/demo\//, "")));
}

// The pointer on a box's left part, where its text starts.
const nearStart = (box) => ({
  x: box.x + Math.min(box.width / 2, 160),
  y: box.y + box.height / 2,
});

// Every step on both screens, one after the other, so both pictures of a
// step show the same moment. Only the wide screen saves anything, after
// both pictures of its step.
async function journey(pages) {
  const ids = {};
  const both = async (id, show) => {
    for (const [kind, page] of Object.entries(pages))
      await capture(page, kind, id, await show(page));
  };
  const { desktop } = pages;

  await both("datasets", async (page) => {
    await open(page, "/datasets");
    return { ring: [page.getByRole("link", { name: "New dataset" })] };
  });

  await both("upload", async (page) => {
    await open(page, "/datasets/new");
    await page.getByLabel("Dataset name").fill("Quiz answers");
    const file = page.locator('input[name="file"]');
    return {
      ring: [page.locator("label", { has: file })],
      view: page.locator("label").filter({ hasText: "Dataset name" }),
      // The file box's own button, on its left.
      at: async () => {
        const box = await file.boundingBox();
        return { x: box.x + 44, y: box.y + box.height / 2 };
      },
    };
  });

  await both("columns", async (page) => {
    await page.locator('input[name="file"]').setInputFiles({
      name: "sample-outputs.csv",
      mimeType: "text/csv",
      buffer: sample,
    });
    return { ring: [page.locator("fieldset.columns")] };
  });
  await desktop.getByRole("button", { name: "Create dataset" }).click();
  await desktop.waitForURL(/\/datasets\/d-/);
  ids.dataset = new URL(desktop.url()).pathname.split("/")[2];

  await both("grade", async (page) => {
    if (page !== desktop) await open(page, "/datasets/" + ids.dataset);
    const grade = page.getByRole("button", { name: "Grade now" });
    return { ring: [grade], view: page.locator("form", { has: grade }) };
  });
  await desktop.getByRole("button", { name: "Grade now" }).click();
  await desktop.waitForURL(/\/compare\?a=/);
  const graded = new URL(desktop.url()).searchParams;
  ids.a = graded.get("a");
  ids.b = graded.get("b");

  // The first answer column's run, where some answers failed.
  await both("results", async (page) => {
    await open(page, "/runs/" + ids.a);
    await page.getByText("output_v1").first().waitFor();
    return { ring: [page.locator(".metrics").first()] };
  });

  await both("why", async (page) => {
    const failed = page.locator("tbody tr", {
      has: page.locator("span.Failed"),
    });
    await failed.first().locator(".cell-button").click();
    const panel = page.locator("dialog.row-panel[open]");
    await panel.waitFor();
    return {
      ring: [
        panel.locator("dd.answer-failed").locator(".."),
        panel.locator("dd.why").locator(".."),
      ],
    };
  });

  await both("compare", async (page) => {
    await open(page, `/compare?a=${ids.a}&b=${ids.b}`);
    return { ring: [page.locator(".verdict").first()] };
  });

  await both("chatbot", async (page) => {
    await open(page, "/connections/new");
    await page.getByLabel("Name", { exact: true }).fill("Support bot");
    const url = page.getByLabel("Address", { exact: true });
    await url.fill("https://support-bot.example.com/v1/chat/completions");
    await page.getByLabel("Model", { exact: true }).fill("support-bot");
    return {
      ring: [page.locator("label", { has: url })],
      at: async () => nearStart(await url.boundingBox()),
    };
  });
  await desktop.getByRole("button", { name: "Save connection" }).click();
  await desktop.waitForURL(/\/connections\/[^/?]+\?saved=1/);

  await both("run", async (page) => {
    await open(page, "/runs/new?dataset=" + ids.dataset);
    const model = page.locator('select[name="model"]');
    await model.selectOption({ label: "Chatbot · Support bot" });
    return {
      ring: [
        page.locator("label", { has: model }),
        page.getByText("Sends each row to Support bot"),
      ],
      view: page.locator("label", {
        has: page.locator('select[name="datasetId"]'),
      }),
      at: async () => nearStart(await model.boundingBox()),
    };
  });

  await both("ci", async (page) => {
    await open(page, "/ci");
    return {
      ring: [page.locator(".code-box").first()],
      view: page.locator("ol.steps"),
    };
  });
}

const out = mkdtempSync(join(tmpdir(), "demo-shots-"));
if (raw) mkdirSync(raw, { recursive: true });
try {
  await withLocalStack(
    3,
    async ({ sql }) => {
      // A new account's workspace: only what this journey adds, beside the
      // shared samples.
      await sql`delete from results where run_id in (select id from runs where owner_id = 'user-1')`;
      await sql`delete from runs where owner_id = 'user-1'`;
      await sql`delete from case_extras where case_id in (select c.id from cases c join datasets d on d.id = c.dataset_id where d.owner_id = 'user-1')`;
      await sql`delete from cases where dataset_id in (select id from datasets where owner_id = 'user-1')`;
      await sql`delete from datasets where owner_id = 'user-1'`;
      const browser = await chromium.launch();
      const errors = [];
      try {
        const pages = {};
        for (const kind of ["desktop", "phone"]) {
          const phone = kind === "phone";
          const context = await browser.newContext({
            viewport: demoScreens[kind],
            deviceScaleFactor: SCALE,
            isMobile: phone,
            hasTouch: phone,
            reducedMotion: "reduce",
            colorScheme: "dark",
          });
          await context.addCookies([
            { name: "ew-session", value: "fixture-1", url: address },
          ]);
          const page = (pages[kind] = await context.newPage());
          page.on("pageerror", (e) => errors.push(kind + ": " + e.message));
          page.on("console", (m) => {
            if (m.type() === "error") errors.push(kind + ": " + m.text());
          });
        }
        await journey(pages);
      } finally {
        await browser.close();
      }
      assert.deepEqual(errors, []);
    },
    { keySecret: randomBytes(32).toString("base64") },
  );
  for (const step of demoSteps)
    for (const kind of ["desktop", "phone"])
      assert.ok(areas[step.id][kind], `${step.id}: no ${kind} picture`);
  // Only now replace the old pictures, so a failed run changes nothing.
  rmSync(folder, { recursive: true, force: true });
  cpSync(out, folder, { recursive: true });
  writeFileSync(
    manifest,
    await format(JSON.stringify(areas), { parser: "json" }),
  );
  console.log("Saved", demoSteps.length * 3, "pictures in", folder);
} finally {
  rmSync(out, { recursive: true, force: true });
}
