import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ErrorPage from "../src/app/error";

const show = (error: unknown) =>
  renderToStaticMarkup(createElement(ErrorPage, { error, retry() {} }));

test("a server error shows its log reference, never its message", () => {
  const error = Object.assign(new Error("database password rejected"), {
    digest: "2849173650",
  });
  const html = show(error);
  assert.match(html, /<h1>This page couldn’t load<\/h1>/);
  assert.match(html, /<button type="button">.*Try again<\/button>/);
  assert.match(html, /href="\/"[^>]*>Go to home page<\/a>/);
  assert.match(html, /Reference 2849173650/);
  assert.doesNotMatch(html, /password/);
});

test("an error without a reference, or a thrown non-error, still shows the page", () => {
  for (const error of [new Error("x"), "a string", undefined, { digest: 7 }]) {
    const html = show(error);
    assert.match(html, /This page couldn’t load/);
    assert.doesNotMatch(html, /Reference/);
  }
});
