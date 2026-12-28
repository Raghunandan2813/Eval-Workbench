// Takes the landing page demo's pictures: the app's real pages on the local
// test stack, with the sample CSV, on a wide screen and on a phone. Each
// step does what a person would: it clicks, types and picks from lists,
// with a picture after each change. For each step in src/app/demo-steps.ts
// it saves the pictures in public/demo, and in src/app/demo-shots.json what
// was done and where, in percent of the picture, so the player can replay
// it at any size. Nothing leaves this computer, and the pictures show only
// test data.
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
// Small enough for a landing page, with clean text.
const webp = { quality: 82, effort: 6, smartSubsample: true };
const kinds = ["desktop", "phone"];
// The top bar stays at the top of the screen, over the page.
const BAR = 57;

const shots = {};
const percent = (v, of) => Math.round((v / of) * 10000) / 100;
const toPoint = (kind, { x, y }) => [
  percent(x, demoScreens[kind].width),
  percent(y, demoScreens[kind].height),
];
const toBox = (kind, { x, y, width, height }) => [
  ...toPoint(kind, { x, y }),
  ...toPoint(kind, { x: width, y: height }),
];
const middle = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
// On a box's left part, where its words start.
const nearStart = (b) => ({
  x: b.x + Math.min(b.width / 2, 120),
  y: b.y + b.height / 2,
});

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
// An element's top just under the top bar, or its bottom near the screen's.
const toTop = (el) =>
  el.evaluate(
    (node, gap) =>
      scrollTo({
        top: node.getBoundingClientRect().top + scrollY - gap,
        behavior: "instant",
      }),
    BAR + 16,
  );
const toBottom = (el) =>
  el.evaluate((node) =>
    scrollTo({
      top: node.getBoundingClientRect().bottom + scrollY - innerHeight + 24,
      behavior: "instant",
    }),
  );

// Where elements are: the first one's box, and a box around them all with
// a little room. The pointer can only go to what's in full view, below the
// top bar unless it's in a side panel over the whole page; something only
// pointed at may be cut by the screen's edges.
async function where(page, kind, id, elements, { pad = 0, cut = false } = {}) {
  const { width, height } = demoScreens[kind];
  const boxes = [];
  for (const el of elements) {
    await el.waitFor({ state: "visible" });
    const b = await el.boundingBox();
    assert.ok(b, `${id} (${kind}): not on the screen`);
    boxes.push(b);
  }
  const ceiling = (await elements[0].evaluate((el) => !!el.closest("dialog")))
    ? 0
    : BAR;
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  const seen = [left, top, right, bottom].map(Math.round).join(", ");
  if (cut)
    assert.ok(
      Math.min(right, width) - Math.max(left, 0) > 40 &&
        Math.min(bottom, height) - Math.max(top, ceiling) > 24,
      `${id} (${kind}): ${seen} is off the screen`,
    );
  else
    assert.ok(
      left >= 0 && top >= ceiling && right <= width && bottom <= height,
      `${id} (${kind}): ${seen} isn't in full view`,
    );
  const x = Math.max(0, left - pad);
  const y = Math.max(ceiling + 2, top - pad);
  return {
    first: boxes[0],
    ring: {
      x,
      y,
      width: Math.min(width, right + pad) - x,
      height: Math.min(height, bottom + pad) - y,
    },
  };
}

// The next picture of a step, on both screens, without hover or focus.
async function picture(pages, id, shot) {
  const frame = shot.frames++;
  for (const kind of kinds) {
    const page = pages[kind];
    await scrub(page);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    });
    if (kind === "desktop") await page.mouse.move(1, 1);
    // The same moment at night and by day, which the next steps go on in.
    for (const dark of [true, false]) {
      await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
      const png = await page.screenshot({
        animations: "disabled",
        caret: "hide",
      });
      if (raw)
        writeFileSync(join(raw, `${id}-${frame}-${kind}-${dark}.png`), png);
      const meta = await sharp(png).metadata();
      assert.equal(meta.width, demoScreens[kind].width * SCALE, id);
      for (const w of demoWidths[kind])
        await sharp(png)
          .resize({ width: w, kernel: "lanczos3" })
          .webp(webp)
          .toFile(join(out, demoImage(id, frame, kind, w, dark).slice(6)));
    }
  }
  return frame;
}

// One step: its first picture once `ready` has opened the page on both
// screens, then each thing done on it, in order. A step names its elements
// with functions of the page, so the same words find them on both screens.
async function step(pages, id, ready) {
  assert.ok(
    demoSteps.some((s) => s.id === id),
    "Unknown step " + id,
  );
  const shot = (shots[id] = { frames: 0, acts: [] });
  const each = async (fn) => {
    const out = {};
    for (const kind of kinds) out[kind] = await fn(pages[kind], kind);
    return out;
  };
  await each(ready);
  await picture(pages, id, shot);
  return {
    // A click; `run` does what it changes, then the next picture is taken.
    // Without it, the click opens the next step's page.
    async click(find, { at = middle, run } = {}) {
      const act = {
        do: "click",
        ...(await each(async (page, kind) => {
          const b = await where(page, kind, id, [find(page)]);
          return {
            at: toPoint(kind, await at(b.first, page)),
            box: toBox(kind, b.first),
          };
        })),
      };
      if (run) {
        await each(run);
        act.frame = await picture(pages, id, shot);
      }
      shot.acts.push(act);
    },
    // Typing into an empty box: the words appear one letter at a time over
    // the place they take in the next picture.
    async type(find, text) {
      const places = await each(async (page, kind) => {
        const el = find(page);
        const b = await where(page, kind, id, [el]);
        await el.fill(text);
        const words = await el.evaluate((input) => {
          const s = getComputedStyle(input);
          const r = input.getBoundingClientRect();
          const size = parseFloat(s.fontSize);
          const left =
            r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
          const room =
            r.right -
            parseFloat(s.borderRightWidth) -
            parseFloat(s.paddingRight) -
            left;
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
          return {
            x: left,
            y: r.top + r.height / 2 - size * 0.75,
            width: Math.min(room, ctx.measureText(input.value).width + 2),
            height: size * 1.5,
          };
        });
        return {
          at: toPoint(kind, {
            x: b.first.x + Math.min(b.first.width * 0.3, 80),
            y: b.first.y + b.first.height / 2,
          }),
          box: toBox(kind, b.first),
          text: toBox(kind, words),
        };
      });
      const frame = await picture(pages, id, shot);
      shot.acts.push({ do: "type", frame, chars: text.length, ...places });
    },
    // Picking an option from a list: the list opens under the box, or over
    // it when there's no room below, as a browser draws it.
    async pick(find, label) {
      const lists = [];
      const places = await each(async (page, kind) => {
        const el = find(page);
        const r = (await where(page, kind, id, [el])).first;
        const list = await el.evaluate((select) => ({
          options: [...select.options].map((o) => o.text),
          from: select.selectedIndex,
          row: Math.round(parseFloat(getComputedStyle(select).fontSize) * 2.1),
        }));
        list.to = list.options.indexOf(label);
        assert.ok(list.to >= 0, `${id}: no option ${label}`);
        lists.push(list);
        const height = list.options.length * list.row + 8;
        const below = r.y + r.height + 2;
        const top =
          below + height <= demoScreens[kind].height - 4
            ? below
            : r.y - 2 - height;
        assert.ok(top >= BAR, `${id} (${kind}): no room for the list`);
        await el.selectOption({ label });
        const x = r.x + Math.min(r.width * 0.3, 100);
        return {
          at: toPoint(kind, { x, y: r.y + r.height / 2 }),
          box: toBox(kind, r),
          menu: toBox(kind, { x: r.x, y: top, width: r.width, height }),
          pick: toPoint(kind, { x, y: top + 4 + (list.to + 0.5) * list.row }),
        };
      });
      const [{ options, from, to }, other] = lists;
      assert.deepEqual(
        { options, from, to },
        { options: other.options, from: other.from, to: other.to },
      );
      const frame = await picture(pages, id, shot);
      shot.acts.push({ do: "pick", frame, options, from, to, ...places });
    },
    // Pointing at a part of the page, which gets a ring around it.
    async point(find) {
      shot.acts.push({
        do: "point",
        ...(await each(async (page, kind) => {
          const b = await where(page, kind, id, find(page), {
            pad: kind === "phone" ? 4 : 6,
            cut: true,
          });
          return {
            at: toPoint(kind, middle(b.first)),
            box: toBox(kind, b.ring),
          };
        })),
      });
    },
  };
}

// Every step on both screens, one after the other, so both pictures of a
// step show the same moment. Only the wide screen saves anything, such as
// the new dataset, which the later steps then open on the phone too.
async function journey(pages) {
  const { desktop } = pages;
  const ids = {};

  let s = await step(pages, "datasets", (page) => open(page, "/datasets"));
  await s.click((p) => p.getByRole("link", { name: "New dataset" }));

  const file = (p) => p.locator('input[name="file"]');
  const create = (p) => p.getByRole("button", { name: "Create dataset" });
  s = await step(pages, "upload", (page) => open(page, "/datasets/new"));
  await s.type((p) => p.getByLabel("Dataset name"), "Quiz answers");
  await s.click((p) => p.locator("label", { has: file(p) }), {
    // The file box's own button, on its left.
    at: async (_, p) => {
      const b = await file(p).boundingBox();
      return { x: b.x + 44, y: b.y + b.height / 2 };
    },
    run: async (p) => {
      await file(p).setInputFiles({
        name: "sample-outputs.csv",
        mimeType: "text/csv",
        buffer: sample,
      });
      await p.locator("fieldset.columns").waitFor();
      await toBottom(create(p));
    },
  });
  await s.click(create);
  await create(desktop).click();
  await desktop.waitForURL(/\/datasets\/d-/);
  ids.dataset = new URL(desktop.url()).pathname.split("/")[2];

  const grade = (p) => p.getByRole("button", { name: "Grade now" });
  // The form's lower part, with the grader and Grade now.
  s = await step(pages, "grade", async (page) => {
    if (page !== desktop) await open(page, "/datasets/" + ids.dataset);
    await toBottom(grade(page));
  });
  await s.pick((p) => p.locator('select[name="grader"]'), "Contains");
  await s.click(grade);
  await grade(desktop).click();
  await desktop.waitForURL(/\/compare\?a=/);
  const graded = new URL(desktop.url()).searchParams;
  ids.a = graded.get("a");
  ids.b = graded.get("b");

  // The first answer column's run, where an answer failed.
  const failed = (p) =>
    p
      .locator("tbody tr", { has: p.locator("span.Failed") })
      .first()
      .locator(".cell-button");
  const panel = (p) => p.locator("dialog.row-panel[open]");
  // The table is below the pass rate.
  s = await step(pages, "results", async (page) => {
    await open(page, "/runs/" + ids.a);
    await page.getByText("output_v1").first().waitFor();
    await toBottom(failed(page));
  });
  await s.click(failed, {
    at: nearStart,
    run: async (p) => {
      await failed(p).click();
      await panel(p).waitFor();
    },
  });
  await s.point((p) => [
    panel(p).locator("dd.answer-failed").locator(".."),
    panel(p).locator("dd.why").locator(".."),
  ]);

  s = await step(pages, "compare", (page) =>
    open(page, `/compare?a=${ids.a}&b=${ids.b}`),
  );
  await s.point((p) => [p.locator(".verdict").first()]);

  const field = (p, name) => p.getByLabel(name, { exact: true });
  s = await step(pages, "chatbot", async (page) => {
    await open(page, "/connections/new");
    // Empty boxes, as they look once typing starts, not their examples.
    for (const name of ["Name", "Address"])
      await field(page, name).evaluate((el) =>
        el.removeAttribute("placeholder"),
      );
  });
  await s.type((p) => field(p, "Name"), "Support bot");
  await s.type(
    (p) => field(p, "Address"),
    "https://support-bot.example.com/v1/chat/completions",
  );
  await field(desktop, "Model").fill("support-bot");
  await desktop.getByRole("button", { name: "Save connection" }).click();
  await desktop.waitForURL(/\/connections\/[^/?]+\?saved=1/);

  // A phone starts at the model, so the long list has room under it.
  s = await step(pages, "run", async (page, kind) => {
    await open(page, "/runs/new?dataset=" + ids.dataset);
    const top = kind === "phone" ? "model" : "datasetId";
    await toTop(
      page.locator("label", { has: page.locator(`select[name="${top}"]`) }),
    );
  });
  await s.pick(
    (p) => p.locator('select[name="model"]'),
    "Chatbot · Support bot",
  );
  await s.point((p) => [p.getByText("Sends each row to Support bot")]);

  const copy = (p) => p.getByRole("button", { name: "Copy file" });
  s = await step(pages, "ci", async (page) => {
    await open(page, "/ci");
    await toBottom(copy(page));
  });
  await s.point((p) => [p.locator(".code-box pre")]);
  await s.click(copy, {
    run: async (p) => {
      await copy(p).click();
      await p.getByText("Copied", { exact: true }).waitFor();
    },
  });
}

const out = mkdtempSync(join(tmpdir(), "demo-shots-"));
if (raw) mkdirSync(raw, { recursive: true });
try {
  await withLocalStack(
    3,
    async ({ sql }) => {
      // A workspace in use: what this journey adds, beside the shared samples
      // and a few older datasets, so the first picture isn't an empty page.
      await sql`delete from results where run_id in (select id from runs where owner_id = 'user-1')`;
      await sql`delete from runs where owner_id = 'user-1'`;
      await sql`delete from case_extras where case_id in (select c.id from cases c join datasets d on d.id = c.dataset_id where d.owner_id = 'user-1')`;
      await sql`delete from cases where dataset_id in (select id from datasets where owner_id = 'user-1')`;
      await sql`delete from datasets where owner_id = 'user-1'`;
      const older = [
        ["Refund questions", 120, 4],
        ["Order status", 349, 6],
        ["Product FAQ", 200, 3],
        ["Questions in Spanish", 80, 2],
        ["Delivery dates", 60, 5],
      ];
      for (const [i, [name, rows, runs]] of older.entries()) {
        const id = "d-older-" + i;
        await sql`insert into datasets (id, owner_id, name, created_at)
          values (${id}, 'user-1', ${name}, now() - ${i + 1} * interval '1 day')`;
        await sql`insert into cases (id, dataset_id, input, expected, position)
          select ${id} || ':' || n, ${id}, 'Question ' || n, 'demo', n from generate_series(1, ${rows}::int) n`;
        await sql`insert into runs (id, dataset_id, owner_id, model, grader, prompt, status)
          select ${id} || '-' || n, ${id}, 'user-1', 'mock', 'exact', '{{input}}', 'completed' from generate_series(1, ${runs}::int) n`;
      }
      const browser = await chromium.launch();
      const errors = [];
      try {
        const pages = {};
        for (const kind of kinds) {
          const phone = kind === "phone";
          const context = await browser.newContext({
            viewport: demoScreens[kind],
            deviceScaleFactor: SCALE,
            isMobile: phone,
            hasTouch: phone,
            reducedMotion: "reduce",
            colorScheme: "light",
          });
          // Copy file copies, as in a browser that allows it.
          await context.grantPermissions(
            ["clipboard-read", "clipboard-write"],
            {
              origin: address,
            },
          );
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
  assert.deepEqual(
    Object.keys(shots),
    demoSteps.map((s) => s.id),
  );
  // Only now replace the old pictures, so a failed run changes nothing.
  rmSync(folder, { recursive: true, force: true });
  cpSync(out, folder, { recursive: true });
  writeFileSync(
    manifest,
    await format(JSON.stringify(shots), { parser: "json" }),
  );
  const frames = Object.values(shots).reduce((n, s) => n + s.frames, 0);
  console.log("Saved", frames * 3, "pictures in", folder);
} finally {
  rmSync(out, { recursive: true, force: true });
}
