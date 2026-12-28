// Both palettes in globals.css name the same colours, and every text colour
// can be read on every surface it sits on, by day and at night.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync("src/app/globals.css", "utf8");
const layout = readFileSync("src/app/layout.tsx", "utf8");
const palette = (selector: string) => {
  const [, block] = css.replaceAll("\r\n", "\n").split(`\n${selector} {\n`);
  assert.ok(block, selector);
  return Object.fromEntries(
    [
      ...block.split("\n}")[0].matchAll(/--([a-z-]+): (#[0-9a-f]{6}|rgb.+);/g),
    ].map((m) => [m[1], m[2]]),
  );
};
const themes = {
  light: palette(":root"),
  dark: palette(':root[data-theme="dark"]'),
};

// WCAG 2.2's contrast ratio of two colours.
function contrast(a: string, b: string) {
  const [x, y] = [a, b]
    .map((hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    })
    .sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// Words need 4.5 to 1; marks, bars and the edges of boxes 3 to 1.
const words = {
  ink: "bg surface raised hover marker select good-bg bad-bg warn-bg",
  soft: "bg surface raised hover",
  muted: "bg surface raised hover",
  good: "bg surface raised good-bg",
  bad: "bg surface raised hover bad-bg",
  warn: "bg surface raised warn-bg",
  "primary-ink": "primary primary-hover",
  "select-ink": "select",
};
const marks = {
  outline: "bg surface",
  pencil: "bg surface",
  primary: "bg surface raised",
  series: "bg surface raised track",
  good: "track",
};

test("the dark palette names every colour of the light one", () => {
  assert.ok(Object.keys(themes.light).length > 25);
  assert.deepEqual(Object.keys(themes.dark), Object.keys(themes.light));
});

for (const [name, colours] of Object.entries(themes))
  test(`the ${name} colours can be read on each other`, () => {
    for (const [pairs, least] of [
      [words, 4.5],
      [marks, 3],
    ] as const)
      for (const [colour, surfaces] of Object.entries(pairs))
        for (const surface of surfaces.split(" ")) {
          const ratio = contrast(colours[colour], colours[surface]);
          assert.ok(
            ratio >= least,
            `${colour} on ${surface}: ${ratio.toFixed(2)}`,
          );
        }
    // A phone's browser bar takes the page's colour.
    assert.ok(layout.includes(`"${colours.bg}"`), name);
  });
