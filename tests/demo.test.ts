// The landing page demo's steps, pictures and timeline stay in step: every
// step has its pictures in public/demo at the sizes the player asks for,
// everything done on them lies inside them, the timeline the player builds
// is short and in order, and nothing else is in the folder.
// `npm run demo:shots` makes the pictures and the places again.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import data from "../src/app/demo-shots.json";
import {
  demoImage,
  demoPlan,
  demoRest,
  demoScreens,
  demoSteps,
  demoWidths,
  type Box,
  type DemoShot,
  type Point,
} from "../src/app/demo-steps";

const shots = data as unknown as Record<string, DemoShot>;
const kinds = ["desktop", "phone"] as const;
// Each picture's widths, by day and at night.
const pictures = (kind: (typeof kinds)[number]) =>
  demoWidths[kind].flatMap((w) => [[w, false] as const, [w, true] as const]);
const file = (path: string) => join("public", path);
const fits = ([x, y, w, h]: Box) =>
  x >= 0 && y >= 0 && w > 0.5 && h > 0.5 && x + w <= 100.01 && y + h <= 100.01;
const inside = ([x, y]: Point, [bx, by, bw, bh]: Box) =>
  x >= bx && x <= bx + bw && y >= by && y <= by + bh;

// A WebP picture's width and height, from its first bytes: the lossy,
// lossless and extended formats each keep them in a different place.
function webpSize(path: string) {
  const b = readFileSync(path);
  assert.equal(b.toString("latin1", 0, 4), "RIFF", path);
  assert.equal(b.toString("latin1", 8, 12), "WEBP", path);
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8 ")
    return {
      width: b.readUInt16LE(26) & 0x3fff,
      height: b.readUInt16LE(28) & 0x3fff,
    };
  if (kind === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  assert.equal(kind, "VP8X", path);
  return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
}

test("every step has words and a unique name", () => {
  const ids = demoSteps.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 4 && ids.length <= 12);
  for (const s of demoSteps) {
    assert.match(s.id, /^[a-z]+$/);
    for (const words of [s.page, s.title, s.text, s.alt])
      assert.ok(words.trim() && words.length <= 140, s.id);
    assert.match(s.text, /\.$/, s.id);
    assert.match(s.alt, /\.$/, s.id);
  }
  // A free try opens its own file's page, its results and the comparison.
  assert.deepEqual(
    demoSteps.filter((s) => !s.account).map((s) => s.id),
    ["grade", "results", "compare"],
  );
});

test("everything done on a step lies inside its pictures", () => {
  assert.deepEqual(
    Object.keys(shots),
    demoSteps.map((s) => s.id),
  );
  for (const [id, shot] of Object.entries(shots)) {
    assert.ok(Number.isInteger(shot.frames) && shot.frames >= 1, id);
    assert.ok(shot.acts.length >= 1 && shot.acts.length <= 4, id);
    // Each later picture is shown once, in order.
    assert.deepEqual(
      shot.acts.flatMap((a) => (a.frame === undefined ? [] : [a.frame])),
      Array.from({ length: shot.frames - 1 }, (_, i) => i + 1),
      id,
    );
    for (const act of shot.acts)
      for (const kind of kinds) {
        const at = act[kind];
        const where = `${id} ${act.do} ${kind}`;
        assert.ok(fits(at.box), where + ": box");
        assert.ok(
          at.at.every((v) => v > 0 && v < 100),
          where + ": pointer",
        );
        if (act.do !== "point")
          assert.ok(inside(at.at, at.box), where + ": pointer off the box");
        if (act.do === "type") {
          assert.ok(act.chars && act.chars > 0, where);
          assert.ok(at.text && fits(at.text), where + ": words");
          const [x, y, w, h] = at.text;
          assert.ok(inside([x, y + h / 2], at.box), where + ": words start");
          assert.ok(inside([x + w, y + h / 2], at.box), where + ": words end");
        }
        if (act.do === "pick") {
          const { options = [], from = -1, to = -1 } = act;
          assert.ok(options.length >= 2 && from >= 0 && to >= 0, where);
          assert.ok(from !== to && to < options.length, where);
          assert.ok(at.menu && fits(at.menu) && at.pick, where + ": list");
          // The pointer picks the option's row, in a list that doesn't
          // cover its own box.
          const [, y, , h] = at.menu;
          const row = y + (h * (to + 0.5)) / options.length;
          assert.ok(Math.abs(at.pick[1] - row) < 1.5, where + ": row");
          assert.ok(inside(at.pick, at.menu), where + ": pick");
          assert.ok(
            y >= at.box[1] + at.box[3] || y + h <= at.box[1],
            where + ": the list covers its box",
          );
        }
      }
  }
});

test("the demo plays in about half a minute, each part in order", () => {
  for (const kind of kinds) {
    let start = demoRest(shots[demoSteps[demoSteps.length - 1].id], kind);
    let total = 0;
    for (const { id } of demoSteps) {
      const shot = shots[id];
      const plan = demoPlan(shot, kind, start);
      const where = `${id} ${kind}`;
      assert.ok(plan.ms >= 2800 && plan.ms <= 7000, `${where}: ${plan.ms} ms`);
      const times = [
        ...plan.path.map((p) => p.t),
        ...plan.presses,
        ...plan.shows.map((s) => s.t + s.ms),
        ...plan.marks.flatMap((m) => [m.from, m.to]),
      ];
      assert.ok(
        times.every((t) => t >= 0 && t <= plan.ms),
        where + ": past the end",
      );
      for (const list of [plan.path.map((p) => p.t), plan.presses])
        assert.deepEqual(
          list,
          [...list].sort((a, b) => a - b),
          where,
        );
      // The pointer starts where the step before left it, and every click,
      // pick or typing comes with a press.
      assert.deepEqual(plan.path[0], { t: 0, at: start }, where);
      const pressed = shot.acts.reduce(
        (sum, a) => sum + (a.do === "point" ? 0 : a.do === "pick" ? 2 : 1),
        0,
      );
      assert.equal(plan.presses.length, pressed, where);
      for (const m of plan.marks) assert.ok(m.from < m.to, where);
      for (const s of plan.shows.filter((s) => s.text))
        assert.ok(s.ms > 0 && s.ms <= 1300, where + ": typing too slow");
      total += plan.ms;
      start = demoRest(shot, kind);
    }
    assert.ok(total >= 25_000 && total <= 40_000, `${kind}: ${total} ms`);
  }
});

test("every picture is there, at its size, and nothing else is", () => {
  const expected = new Set<string>();
  for (const s of demoSteps)
    for (let frame = 0; frame < shots[s.id].frames; frame++)
      for (const kind of kinds)
        for (const [w, dark] of pictures(kind)) {
          const path = demoImage(s.id, frame, kind, w, dark);
          expected.add(path.replace(/^\/demo\//, ""));
          const { width, height } = webpSize(file(path));
          const screen = demoScreens[kind];
          assert.equal(width, w, path);
          assert.equal(
            height,
            Math.round((w * screen.height) / screen.width),
            path,
          );
        }
  assert.deepEqual(new Set(readdirSync("public/demo")), expected);
});

test("the pictures stay small enough for a landing page", () => {
  for (const [kind, w, dark] of kinds.flatMap((kind) =>
    pictures(kind).map((picture) => [kind, ...picture] as const),
  )) {
    const sizes = demoSteps.flatMap((s) =>
      Array.from(
        { length: shots[s.id].frames },
        (_, frame) =>
          statSync(file(demoImage(s.id, frame, kind, w, dark))).size,
      ),
    );
    assert.ok(
      Math.max(...sizes) <= 160_000,
      `${kind} ${w}: a picture is too big`,
    );
    // Each step's pictures load while the step before plays, so this much
    // comes over the whole half minute, never at once.
    const total = sizes.reduce((a, b) => a + b, 0);
    assert.ok(total <= 1_200_000, `${kind} ${w}: ${total} bytes in all`);
  }
});
