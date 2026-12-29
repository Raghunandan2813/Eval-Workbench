import { test } from "node:test";
import assert from "node:assert/strict";
import robots from "../src/app/robots";
import sitemap from "../src/app/sitemap";
import { publicMetadata, websiteJson } from "../src/lib/seo";
import { publicSite } from "../src/lib/site";

test("sitemap and canonical links agree on exactly three public URLs", () => {
  const paths = ["/", "/guide", "/privacy"] as const;
  const names = new Set<string>();
  const descriptions = new Set<string>();
  assert.deepEqual(
    sitemap().map(({ url }) => url),
    paths.map((path) => publicSite + path),
  );
  for (const path of paths) {
    const meta = publicMetadata(path);
    assert.equal(meta.alternates?.canonical, publicSite + path);
    assert.equal(meta.openGraph?.url, publicSite + path);
    assert.equal(meta.openGraph?.siteName, "Eval Workbench");
    assert.ok(meta.openGraph?.images);
    assert.ok(meta.twitter?.images);
    assert.ok(
      typeof meta.title === "string" && meta.title.includes("Eval Workbench"),
    );
    assert.ok(meta.description);
    names.add(meta.title);
    descriptions.add(meta.description);
  }
  assert.equal(names.size, paths.length);
  assert.equal(descriptions.size, paths.length);
});

test("robots advertises the sitemap and leaves HTML noindex directives readable", () => {
  const data = robots();
  assert.equal(data.sitemap, publicSite + "/sitemap.xml");
  assert.ok(!Array.isArray(data.rules));
  assert.equal(data.rules.userAgent, "*");
  assert.equal(data.rules.allow, "/");
  assert.ok(Array.isArray(data.rules.disallow));
  for (const path of [
    "/",
    "/guide",
    "/privacy",
    "/auth/email",
    "/sign-in",
    "/runs",
  ]) {
    assert.ok(
      !data.rules.disallow.some((prefix) => path.startsWith(prefix)),
      path,
    );
  }
});

test("homepage site name uses the public origin and preview pages stay noindex", () => {
  const site = JSON.parse(websiteJson);
  assert.equal(site["@type"], "WebSite");
  assert.equal(site.name, "Eval Workbench");
  assert.equal(site.url, publicSite + "/");
  assert.doesNotMatch(websiteJson, /<|vercel\.app/);
  const original = process.env;
  try {
    process.env = { ...original, VERCEL_ENV: "preview" };
    assert.deepEqual(publicMetadata("/").robots, {
      index: false,
      follow: true,
    });
    process.env.VERCEL_ENV = "production";
    assert.deepEqual(publicMetadata("/").robots, { index: true, follow: true });
  } finally {
    process.env = original;
  }
});
