// Shared helpers for the local burst tests. They submit the same server-rendered
// forms a browser receives, over loopback HTTP/2 connections to the proxy.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { address } from "./local-stack.mjs";

const boundary = "----WorkbenchLocalForm0001";
export function field(name, value, file = false) {
  const suffix = file ? '; filename="data.csv"\r\nContent-Type: text/csv' : "";
  return (
    "--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="' +
    name +
    '"' +
    suffix +
    "\r\n\r\n" +
    value +
    "\r\n"
  );
}
export const end = "--" + boundary + "--\r\n";

// Use the same public form fields a browser receives on a page.
export async function formFields(path, selector, session) {
  const res = await fetch(address + path, {
    redirect: "error",
    headers: session ? { cookie: session } : {},
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  return hiddenFields(text, selector, path);
}

export function hiddenFields(text, selector, path) {
  const form = text
    .match(/<form\b[\s\S]*?<\/form>/g)
    ?.find((form) => form.includes('name="' + selector + '"'));
  assert.ok(form, "Form missing on " + path);
  const hidden = form.match(/<input [^>]*type="hidden"[^>]*>/g) ?? [];
  assert.ok(hidden.length, "Missing form fields on " + path);
  return hidden
    .map((tag) => {
      const key = tag.match(/ name="([^"]+)"/)[1];
      const value = tag.match(/ value="([^"]*)"/)?.[1] ?? "";
      return field(
        key,
        value
          .replaceAll("&quot;", '"')
          .replaceAll("&#x27;", "'")
          .replaceAll("&amp;", "&"),
      );
    })
    .join("");
}

export function send(session, path, sessionCookie, body, extra = {}) {
  const started = performance.now();
  return new Promise((resolve) => {
    const headers = { ":path": path, ...extra };
    if (sessionCookie) headers.cookie = sessionCookie;
    if (body)
      Object.assign(headers, {
        ":method": "POST",
        origin: address,
        "content-type": "multipart/form-data; boundary=" + boundary,
        "content-length": Buffer.byteLength(body),
      });
    let meta = {},
      html = "";
    const done = (failure) =>
      resolve({
        status: meta[":status"],
        meta,
        html,
        failure,
        ms: performance.now() - started,
      });
    if (session.closed || session.destroyed) return done("transport");
    const req = session.request(headers);
    req.setEncoding("utf8");
    req.setTimeout(90000, () => {
      done("timeout");
      req.close();
    });
    req.on("response", (h) => (meta = h));
    req.on("data", (chunk) => (html += chunk));
    req.on("error", () => done("transport"));
    req.on("end", () => done());
    req.on("close", () => done("closed"));
    req.end(body);
  });
}

export function busy({ status, meta, html, failure }) {
  return (
    !failure &&
    status === 503 &&
    meta["retry-after"] === "5" &&
    html.includes("Temporarily busy")
  );
}

export function summary(records) {
  const counts = { ok: 0, busy: 0 };
  const times = [];
  for (const { code, ms } of records) {
    counts[code] = (counts[code] || 0) + 1;
    if (code === "ok") times.push(ms);
  }
  times.sort((a, b) => a - b);
  const pct = (p) =>
    times.length ? Math.round(times[Math.ceil(p * times.length) - 1]) : null;
  return {
    sent: records.length,
    ...counts,
    successP50ms: pct(0.5),
    successP95ms: pct(0.95),
    successMaxMs: pct(1),
  };
}
