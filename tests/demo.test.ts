// The landing page demo's steps, pictures and marked areas stay in step:
// every step has its pictures in public/demo at the sizes the player asks
// for, its ring and pointer lie inside the picture, and nothing else is in
// the folder. `npm run demo:shots` makes all three again.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import shots from "../src/app/demo-shots.json";
import {
  demoImage,
  demoScreens,
  demoSteps,
  demoWidths,
} from "../src/app/demo-steps";

const kinds = ["desktop", "phone"] as const;
const file = (path: string) => join("public", path);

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
  // A free try does every step up to the first that needs an account.
  const first = demoSteps.findIndex((s) => s.account);
  assert.ok(first > 0 && demoSteps.slice(first).every((s) => s.account));
});

test("every step's ring and pointer lie inside its pictures", () => {
  const areas: Record<
    string,
    Record<string, { ring: number[]; point: number[] }>
  > = shots;
  assert.deepEqual(
    Object.keys(areas),
    demoSteps.map((s) => s.id),
  );
  for (const s of demoSteps)
    for (const kind of kinds) {
      const a = areas[s.id][kind];
      assert.ok(a, s.id + " " + kind);
      const [x, y, w, h] = a.ring;
      assert.equal(a.ring.length, 4);
      assert.ok(x >= 0 && y >= 0 && w > 1 && h > 1, s.id + " " + kind);
      assert.ok(x + w <= 100.01 && y + h <= 100.01, s.id + " " + kind);
      const [px, py] = a.point;
      assert.equal(a.point.length, 2);
      assert.ok(px > 0 && px < 100 && py > 0 && py < 100, s.id + " " + kind);
      // A click lands on the marked part.
      if (s.click)
        assert.ok(
          px >= x && px <= x + w && py >= y && py <= y + h,
          s.id + " " + kind + ": the pointer is outside the ring",
        );
    }
});

test("every picture is there, at its size, and nothing else is", () => {
  const expected = new Set<string>();
  for (const s of demoSteps)
    for (const kind of kinds)
      for (const w of demoWidths[kind]) {
        const path = demoImage(s.id, kind, w);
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
  const bytes = (kind: "desktop" | "phone", w: number) =>
    demoSteps.map((s) => statSync(file(demoImage(s.id, kind, w))).size);
  for (const [kind, w] of [
    ["desktop", 1280],
    ["desktop", 1920],
    ["phone", 780],
  ] as const) {
    const sizes = bytes(kind, w);
    // Each picture loads as its step comes, the next one ahead of it.
    assert.ok(
      Math.max(...sizes) <= 160_000,
      `${kind} ${w}: a picture is too big`,
    );
    const total = sizes.reduce((a, b) => a + b, 0);
    assert.ok(total <= 900_000, `${kind} ${w}: ${total} bytes in all`);
  }
});
