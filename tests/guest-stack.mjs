// The free try without an account, end to end: the landing page, a
// visitor's upload, grading, compare and export, the pages a visitor can't
// open, moving the free dataset into an account at sign-in, expiry and the
// limits. Two web processes run behind the proxy with the local database
// and the Auth stand-in, so every query sends postgres.js's typed
// parameters, as in production; tests/guests.test.ts runs the same SQL on
// PGlite. Then a browser takes the same journey. Nothing leaves this
// computer. Usage: node tests/guest-stack.mjs [folder for screenshots]
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { address, fixturePassword, withLocalStack } from "./local-stack.mjs";
import { end, field, formFields } from "./form-client.mjs";

const shots = process.argv[2] || join(tmpdir(), "guest-stack-shots");
const boundary = end.slice(2, -4);
const sample = readFileSync("public/sample-outputs.csv", "utf8");
const newToken = () => randomBytes(32).toString("base64url");
// As src/lib/guest.ts names a cookie's owner.
const ownerOf = (token) =>
  "guest:" + createHash("sha256").update(token).digest("hex").slice(0, 32);
// A CSV with n rows, one cell per header column.
const csv = (n, header = "question,expected,output") =>
  [
    header,
    ...Array.from({ length: n }, (_, i) =>
      header
        .split(",")
        .map((_, k) => (k ? "a" : "q") + i)
        .join(","),
    ),
  ].join("\n") + "\n";

function upload(name, filename, content, type = "text/csv") {
  return (
    "--" +
    boundary +
    `\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n` +
    content +
    "\r\n"
  );
}
async function request(path, { cookie, body } = {}) {
  const started = performance.now();
  const res = await fetch(address + path, {
    method: body ? "POST" : "GET",
    redirect: "manual",
    body,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body
        ? {
            origin: address,
            "content-type": "multipart/form-data; boundary=" + boundary,
          }
        : {}),
    },
  });
  // React separates neighbouring pieces of text with empty comments.
  const html = (await res.text()).replaceAll("<!-- -->", "");
  return {
    status: res.status,
    location: res.headers.get("location") ?? "",
    cookies: res.headers.getSetCookie(),
    type: res.headers.get("content-type") ?? "",
    html,
    ms: performance.now() - started,
  };
}
const guestCookie = (res) => res.cookies.find((c) => c.startsWith("ew-guest="));
const tokenOf = (res) => /^ew-guest=([^;]*)/.exec(guestCookie(res) ?? "")?.[1];
const cleared = (res) =>
  /^ew-guest=;|^ew-guest=[^;]*;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i.test(
    guestCookie(res) ?? "",
  );
// The try form's fields, fresh from the landing page: a new submission ID
// each time, like a newly opened page.
async function tryForm() {
  return formFields("/", "file");
}
async function tryUpload(
  content,
  { cookie, filename = "data.csv", fields } = {},
) {
  const hidden = fields ?? (await tryForm());
  const body = hidden + upload("file", filename, content) + end;
  return { res: await request("/", { cookie, body }), hidden };
}
const landing = (html) =>
  html.includes("<h1>Who checks the <em>answer key?<svg") &&
  html.includes('class="run-wall"') &&
  html.includes("Check a CSV") &&
  html.includes('name="file"') &&
  html.includes('id="sign-in"') &&
  html.includes('name="password"');
// The demo's steps and what's done on them, as the player reads them.
const demoShots = JSON.parse(readFileSync("src/app/demo-shots.json", "utf8"));
const stepIds = Object.keys(demoShots);
const signInPage = (html) =>
  html.includes("<h1>Sign in</h1>") && html.includes('name="password"');
const guestPage = (html) =>
  html.includes("Free try") &&
  html.includes('class="guest-note"') &&
  !html.includes("Sign out");
const menu = (html) =>
  [...html.matchAll(/<span class="nav-label">([^<]+)<\/span>/g)].map(
    (m) => m[1],
  );
const timings = {};
function time(name, ms) {
  (timings[name] ??= []).push(ms);
}
function summary() {
  const out = {};
  for (const [name, list] of Object.entries(timings)) {
    const sorted = [...list].sort((a, b) => a - b);
    const at = (p) => Math.round(sorted[Math.ceil(p * sorted.length) - 1]);
    out[name] = { n: sorted.length, p50: at(0.5), p95: at(0.95) };
  }
  return out;
}

async function exercise({ sql }) {
  const resetLimits = () =>
    sql`delete from usage_limits where "key" like 'auth:guest-%'`;
  // Expired free data from before this deploy, inserted directly: the first
  // landing page view in each process deletes it after answering.
  const stale = newToken();
  const staleOwner = ownerOf(stale);
  await sql`insert into datasets (id, owner_id, name, created_at, columns)
    values ('d-stale', ${staleOwner}, 'Stale', now() - interval '25 hours',
      ${sql.json({ inputs: ["q"], answers: ["e"], outputs: ["o"] })})`;
  await sql`insert into cases (id, dataset_id, input, expected, position)
    values ('d-stale:0', 'd-stale', 'Q', 'A', 0)`;
  await sql`insert into case_extras (case_id, data)
    values ('d-stale:0', ${sql.json({ inputs: [], answers: ["A"], outputs: ["A"] })})`;
  await sql`insert into runs (id, dataset_id, owner_id, model, grader, prompt, status)
    values ('r-stale', 'd-stale', ${staleOwner}, 'uploaded:o', 'exact', '{}', 'completed')`;
  await sql`insert into results (id, run_id, case_id, output, passed, latency_ms, tokens_in, tokens_out)
    values ('r-stale:0', 'r-stale', 'd-stale:0', 'A', true, 0, 0, 0)`;

  // 1. Signed out, the home page is the landing page, with the free try
  // and the sign-in form. An expired cookie shows it too.
  for (let i = 0; i < 6; i++) {
    const home = await request("/", { cookie: "ew-guest=" + stale });
    assert.equal(home.status, 200);
    assert.ok(landing(home.html), "Landing page missing");
    assert.ok(!home.html.includes("stat-tile"));
    time("landing", home.ms);
  }
  // The example run, the demo with one picture and a dot and a caption per
  // step, the free try and the sign-in form all come with the page, and
  // every link to a part of it has that part.
  const home = (await request("/")).html;
  assert.equal(home.match(/data-row="/g)?.length, 16);
  assert.ok(home.includes('aria-roledescription="carousel"'));
  const pictures = home.match(/<img (?=[^>]*loading="lazy")[^>]*>/g);
  assert.equal(pictures?.length, 1);
  assert.match(pictures[0], /src="\/demo\/datasets-0-phone-/);
  assert.equal(home.match(/role="tab"/g)?.length, stepIds.length);
  assert.ok(
    home.includes("Screen " + stepIds.length + " of " + stepIds.length),
  );
  const parts = new Set(home.match(/(?<=href="#)[^"]+/g));
  assert.ok(parts.has("try") && parts.has("sign-in"));
  for (const part of parts)
    assert.ok(home.includes(`id="${part}"`), "Nothing at #" + part);
  let swept = false;
  for (let i = 0; i < 40 && !swept; i++, await wait(100))
    swept = !(await sql`select 1 from datasets where id = 'd-stale'`).length;
  assert.ok(swept, "The sweep didn't delete the expired dataset");
  for (const table of ["runs", "results", "cases"])
    assert.equal(
      (
        await sql`select count(*)::int as n from ${sql(table)} where id like '%stale%'`
      )[0].n,
      0,
      table,
    );
  for (const [path, text] of [
    ["/?auth=failed", "Google sign-in did not finish"],
    ["/?auth=cancelled", "Google sign-in was cancelled"],
  ]) {
    const page = await request(path);
    assert.ok(landing(page.html) && page.html.includes(text), path);
  }
  // Other pages ask a visitor to sign in, as before.
  for (const path of [
    "/datasets",
    "/runs",
    "/compare",
    "/connections",
    "/ci",
  ]) {
    const page = await request(path);
    assert.equal(page.status, 200, path);
    assert.ok(signInPage(page.html) && !landing(page.html), path);
  }
  const signIn = await request("/sign-in");
  assert.ok(signIn.status === 200 && signInPage(signIn.html));
  const signedIn = await request("/sign-in", {
    cookie: "ew-session=fixture-3",
  });
  assert.ok(
    [303, 307].includes(signedIn.status) && signedIn.location.endsWith("/"),
  );
  // An account's home page is unchanged.
  const account = await request("/", { cookie: "ew-session=fixture-3" });
  assert.ok(
    account.html.includes("stat-tile") && account.html.includes("Sign out"),
  );
  assert.ok(!account.html.includes("guest-note") && !landing(account.html));

  // 2. Refusals, before anything is saved or counted.
  const before = (await sql`select count(*)::int as n from datasets`)[0].n;
  const refusals = [
    [csv(201), "data.csv", "The free try takes up to 200 rows"],
    [
      csv(3, "question,expected"),
      "data.csv",
      "Mark the column with your app&#x27;s answers as Output",
    ],
    [
      '[{"input":"q","expected":"a"}]',
      "data.json",
      "Choose a CSV file up to 1 MiB.",
    ],
    [
      "q,e,output\n" + "x,y,z\n".repeat(180_000),
      "data.csv",
      "Choose a CSV file up to 1 MiB.",
    ],
    ["", "data.csv", ""],
  ];
  for (const [content, filename, message] of refusals) {
    const { res } = await tryUpload(content, { filename });
    assert.equal(res.status, 200, filename + " " + message);
    assert.ok(!guestCookie(res), "A refused upload set a cookie");
    if (message) assert.ok(res.html.includes(message), message);
  }
  const noNonce = await request("/", {
    body:
      (await tryForm()).replace(
        /name="submission"\r\n\r\n[^\r]*/,
        'name="submission"\r\n\r\nnot-a-uuid',
      ) +
      upload("file", "data.csv", sample) +
      end,
  });
  assert.ok(noNonce.html.includes("Refresh the page before uploading."));
  assert.equal(
    (await sql`select count(*)::int as n from datasets`)[0].n,
    before,
  );
  assert.equal(
    (
      await sql`select count(*)::int as n from usage_limits where "key" like 'auth:guest-%' and used > 0`
    )[0].n,
    0,
  );
  // A signed-in person's old landing page uses the account's upload.
  const fromAccount = await tryUpload(sample, {
    cookie: "ew-session=fixture-3",
  });
  assert.equal(fromAccount.res.status, 303);
  assert.ok(fromAccount.res.location.endsWith("/datasets/new"));

  // 3. The free try: upload, then the dataset page offers grading only.
  const { res: first, hidden } = await tryUpload(sample);
  assert.equal(first.status, 303);
  const datasetPath = new URL(first.location, address).pathname;
  assert.match(datasetPath, /^\/datasets\/d-[0-9a-f-]{36}$/);
  const datasetId = datasetPath.split("/")[2];
  const cookieLine = guestCookie(first);
  assert.ok(cookieLine, "No guest cookie");
  assert.match(cookieLine, /; HttpOnly/i);
  assert.match(cookieLine, /; SameSite=lax/i);
  assert.match(cookieLine, /; Path=\//i);
  assert.match(cookieLine, /; Max-Age=86400/i);
  const token = tokenOf(first);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const guest = "ew-guest=" + token;
  const owner = ownerOf(token);
  const [saved] =
    await sql`select owner_id, name, columns from datasets where id = ${datasetId}`;
  assert.deepEqual(
    { ...saved },
    {
      owner_id: owner,
      name: "data",
      columns: {
        inputs: ["question", "context"],
        answers: ["expected", "expected_2"],
        outputs: ["output_v1", "output_v2"],
      },
    },
  );
  // The token itself is stored nowhere.
  assert.equal(
    (
      await sql`select count(*)::int as n from datasets where owner_id like ${"%" + token + "%"}`
    )[0].n,
    0,
  );
  // A retry of the same upload opens the same dataset, without a second
  // dataset or try.
  const retry = await tryUpload(sample, { cookie: guest, fields: hidden });
  assert.equal(retry.res.status, 303);
  assert.equal(new URL(retry.res.location, address).pathname, datasetPath);
  assert.equal(
    (
      await sql`select count(*)::int as n from datasets where owner_id = ${owner}`
    )[0].n,
    1,
  );
  const page = await request(datasetPath, { cookie: guest });
  assert.equal(page.status, 200);
  assert.ok(guestPage(page.html), "Guest note missing");
  assert.ok(page.html.includes("Grade uploaded outputs"));
  assert.ok(
    page.html.includes("data and its results are deleted in 24 hours."),
  );
  assert.ok(!page.html.includes('href="/runs/new'), "New run shown to a guest");
  assert.ok(
    !page.html.includes('href="/datasets/new"'),
    "New dataset shown to a guest",
  );
  // The Evaluate pages and the guide; Connect needs an account.
  assert.deepEqual(menu(page.html), [
    "Overview",
    "Datasets",
    "Runs",
    "Compare",
    "Guide",
  ]);
  time("guest dataset", page.ms);

  // Grade both output columns: two runs and the compare page.
  const gradeFields =
    (await formFields(datasetPath, "grader", guest)) +
    field("output", "0") +
    field("output", "1") +
    field("grader", "exact") +
    end;
  const graded = await request(datasetPath, {
    cookie: guest,
    body: gradeFields,
  });
  assert.equal(graded.status, 303, graded.html.slice(0, 300));
  const compare = new URL(graded.location, address);
  assert.equal(compare.pathname, "/compare");
  const [a, b] = [compare.searchParams.get("a"), compare.searchParams.get("b")];
  const runs =
    await sql`select id, owner_id, status from runs where dataset_id = ${datasetId} order by id`;
  assert.deepEqual(runs.map((r) => r.id).sort(), [a, b].sort());
  assert.ok(
    runs.every((r) => r.owner_id === owner && r.status === "completed"),
  );
  const compared = await request(compare.pathname + compare.search, {
    cookie: guest,
  });
  assert.ok(compared.status === 200 && guestPage(compared.html));
  assert.ok(
    compared.html.includes("output_v1") && compared.html.includes("output_v2"),
  );
  const overview = await request("/", { cookie: guest });
  assert.ok(guestPage(overview.html) && overview.html.includes("stat-tile"));
  assert.ok(overview.html.includes("Needs a private account"));
  assert.ok(!overview.html.includes('href="/connections/new"'));
  time("guest overview", overview.ms);
  const runList = await request("/runs", { cookie: guest });
  assert.ok(
    runList.html.includes("/runs/" + a) && runList.html.includes("/runs/" + b),
  );
  const run = await request("/runs/" + a, { cookie: guest });
  assert.ok(run.status === 200 && run.html.includes("Export CSV"));
  const exported = await request("/api/runs/" + a + "/export", {
    cookie: guest,
  });
  assert.equal(exported.status, 200);
  assert.match(exported.type, /^text\/csv/);
  assert.ok(exported.html.includes("What is the capital of France?"));
  // Pages a free try doesn't include ask the visitor to sign in.
  for (const path of ["/connections", "/keys", "/ci", "/connections/new"]) {
    const other = await request(path, { cookie: guest });
    assert.ok(signInPage(other.html) && !other.html.includes(datasetId), path);
  }
  for (const path of ["/datasets/new", "/runs/new"])
    assert.equal((await request(path, { cookie: guest })).status, 404, path);
  // Nobody else can open the visitor's rows.
  const strangers = [
    "",
    "ew-session=fixture-2",
    "ew-guest=" + newToken(),
    "ew-guest=" + token.slice(1),
  ];
  for (const cookie of strangers) {
    const other = await request(datasetPath, { cookie });
    assert.ok(!other.html.includes("Grade uploaded outputs"), cookie);
    assert.ok(!other.html.includes("What is the capital of France?"), cookie);
    const download = await request("/api/runs/" + a + "/export", { cookie });
    assert.ok([401, 404].includes(download.status), cookie);
  }
  // A second upload with the cookie is refused, and nothing is saved.
  const second = await tryUpload(csv(3), { cookie: guest });
  assert.equal(second.res.status, 200);
  assert.ok(!guestCookie(second.res));
  assert.equal(
    (
      await sql`select count(*)::int as n from datasets where owner_id like 'guest:%'`
    )[0].n,
    1,
  );

  // 4. Signing in moves the free dataset and its runs into the account and
  // clears the cookie.
  const login =
    (await formFields("/sign-in", "email")) +
    field("email", "user-1@example.invalid") +
    field("password", fixturePassword(1)) +
    end;
  const moved = await request("/sign-in", { cookie: guest, body: login });
  assert.equal(moved.status, 303);
  assert.ok(moved.cookies.some((c) => c.startsWith("ew-session=fixture-1")));
  assert.ok(cleared(moved), "The guest cookie wasn't cleared");
  assert.deepEqual(
    (await sql`select owner_id from datasets where id = ${datasetId}`).map(
      (r) => r.owner_id,
    ),
    ["user-1"],
  );
  assert.deepEqual(
    [
      ...new Set(
        (
          await sql`select owner_id from runs where dataset_id = ${datasetId}`
        ).map((r) => r.owner_id),
      ),
    ],
    ["user-1"],
  );
  const mine = await request("/datasets", { cookie: "ew-session=fixture-1" });
  assert.ok(mine.html.includes(datasetId) && !mine.html.includes("guest-note"));
  const mineRun = await request("/runs/" + a, {
    cookie: "ew-session=fixture-1",
  });
  assert.ok(mineRun.status === 200 && mineRun.html.includes("Export CSV"));
  // The old cookie opens nothing now.
  const after = await request(datasetPath, { cookie: guest });
  assert.ok(
    signInPage(after.html) && !after.html.includes("What is the capital"),
  );
  assert.ok(landing((await request("/", { cookie: guest })).html));

  // Continue with Google does the same, from the callback route.
  await resetLimits();
  const { res: viaGoogle } = await tryUpload(sample);
  const googleGuest = "ew-guest=" + tokenOf(viaGoogle);
  const googleSet = new URL(viaGoogle.location, address).pathname.split("/")[2];
  const start = await request("/sign-in", {
    cookie: googleGuest,
    body:
      (await formFields("/sign-in", "provider")) +
      field("provider", "google") +
      end,
  });
  assert.equal(start.status, 303);
  assert.ok(start.location.includes("/auth/v1/authorize?provider=google"));
  const pkce = start.cookies
    .find((c) => c.startsWith("ew-pkce-google="))
    ?.split(";")[0];
  assert.ok(pkce, "No PKCE cookie");
  const consent = await fetch(start.location, {
    redirect: "manual",
    headers: { "x-fixture-google": "9" },
  });
  const back = consent.headers.get("location") ?? "";
  assert.ok(back.startsWith(address + "/auth/callback?"), back);
  const callback = await request(
    new URL(back).pathname + new URL(back).search,
    {
      cookie: googleGuest + "; " + pkce,
    },
  );
  assert.ok([303, 307].includes(callback.status), String(callback.status));
  assert.ok(callback.cookies.some((c) => c.startsWith("ew-session=")));
  assert.ok(cleared(callback), "Google sign-in left the guest cookie");
  assert.deepEqual(
    (await sql`select owner_id from datasets where id = ${googleSet}`).map(
      (r) => r.owner_id,
    ),
    ["google-9"],
  );

  // 5. An expired free dataset is hidden at once, before it's deleted, and
  // signing in with its cookie moves nothing.
  await resetLimits();
  const { res: late } = await tryUpload(sample);
  const lateCookie = "ew-guest=" + tokenOf(late);
  const lateId = new URL(late.location, address).pathname.split("/")[2];
  await sql`update datasets set created_at = now() - interval '24 hours 1 second' where id = ${lateId}`;
  assert.ok(landing((await request("/", { cookie: lateCookie })).html));
  assert.ok(
    signInPage(
      (await request("/datasets/" + lateId, { cookie: lateCookie })).html,
    ),
  );
  const loginTwo =
    (await formFields("/sign-in", "email")) +
    field("email", "user-2@example.invalid") +
    field("password", fixturePassword(2)) +
    end;
  const lateSignIn = await request("/sign-in", {
    cookie: lateCookie,
    body: loginTwo,
  });
  assert.ok(lateSignIn.status === 303 && cleared(lateSignIn));
  // Still the visitor's, or already deleted by a sweep: never the account's.
  const lateRows =
    await sql`select owner_id from datasets where id = ${lateId}`;
  assert.ok(lateRows.every((r) => r.owner_id === ownerOf(tokenOf(late))));
  assert.ok(
    !(
      await request("/datasets", { cookie: "ew-session=fixture-2" })
    ).html.includes(lateId),
  );

  // 6. The limits: five free datasets a day per network, then the site's.
  await resetLimits();
  for (let i = 0; i < 5; i++) {
    const { res } = await tryUpload(sample);
    assert.equal(res.status, 303, "Upload " + (i + 1));
  }
  const sixth = await tryUpload(sample);
  assert.equal(sixth.res.status, 200);
  assert.ok(!guestCookie(sixth.res));
  assert.ok(
    sixth.res.html.includes("This network has used today&#x27;s free tries."),
  );
  // The site's limit, with the network's counter cleared.
  await sql`delete from usage_limits where "key" like 'auth:guest-client:%'`;
  const filled = await sql`update usage_limits set used = 500
    where "key" like 'auth:guest-site:%' returning "key"`;
  assert.equal(filled.length, 1);
  const full = await tryUpload(sample);
  assert.ok(full.res.html.includes("Today&#x27;s free tries are used up."));
  await resetLimits();
  return { owner, datasetId, runs: [a, b], cookie: guest };
}

// The same journey in a browser, with screenshots of the landing page and
// a visitor's pages on a wide screen and a phone.
// Nothing is wider than the screen, and the top bar's buttons stay on one
// line.
async function fits(page, label) {
  const wide = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert.ok(wide <= 0, label + " overflows by " + wide + "px");
  for (const button of await page.locator(".topbar .btn:visible").all()) {
    const box = await button.boundingBox();
    assert.ok(box && box.height <= 44, label + ": a top bar button wraps");
  }
}

// Retries a check for up to three seconds: the page answers a click at
// once, a mouse leaving it a moment later.
async function until(check, message) {
  let last;
  for (let i = 0; i < 30; i++) {
    try {
      return await check();
    } catch (e) {
      last = e;
    }
    await wait(100);
  }
  throw new Error(message + ": " + (last?.message ?? last));
}

// The landing page's demo plays by itself, holds still when asked, and goes
// through its steps by hand, with the pictures and marked areas of the
// screen it's on.
async function demo(page, label, mobile) {
  const region = page.locator("section.demo");
  const bar = region.locator(".demo-bar span");
  const hand = region.locator(".demo-hand");
  const play = region.locator("button[data-play]");
  const picture = region.locator(".demo-window");
  let kind = "phone";
  const n = stepIds.length;
  const state = (want, el = bar) =>
    until(
      async () => {
        const got = await el.evaluate(
          (node) => node.getAnimations()[0]?.playState,
        );
        assert.equal(got, want);
      },
      label + ": the demo isn't " + want,
    );
  const caption = () =>
    region.locator(".demo-captions > .on .demo-count").innerText();
  const at = (step) =>
    until(
      async () => {
        const text = await caption();
        assert.match(text, new RegExp(`^Screen ${step} of ${n}\\b`));
        return text;
      },
      label + ": not on step " + step,
    );
  const now = () =>
    until(
      async () => Number((await caption()).match(/^Screen (\d+)/)[1]),
      label + ": no caption",
    );
  const after = (step) => (step % n) + 1;
  const away = () => page.mouse.move(2, 2);
  const press = async (name) => {
    await region.getByRole("button", { name }).click();
    await away();
  };
  // The step's pictures are this screen's, loaded.
  const pictured = (id) =>
    until(
      async () => {
        const srcs = await region
          .locator(".demo-scene.on img")
          .evaluateAll((list) =>
            list.map(
              (img) => img.complete && img.naturalWidth > 0 && img.currentSrc,
            ),
          );
        assert.equal(srcs.length, demoShots[id].frames);
        srcs.forEach((src, k) => {
          assert.ok(src, "picture " + k + " not loaded");
          assert.match(
            new URL(src).pathname,
            kind === "phone"
              ? new RegExp(`^/demo/${id}-${k}-phone-780\\.webp$`)
              : new RegExp(`^/demo/${id}-${k}-desktop-(1024|1600)\\.webp$`),
          );
        });
      },
      label + " " + id,
    );
  // A step held at its end, as moving by hand shows it: its last picture,
  // and the pointer where the step leaves it on this screen's picture.
  const ended = (id) =>
    until(
      async () => {
        await pictured(id);
        const last = demoShots[id].acts.at(-1);
        const [x, y] = (last.do === "pick" && last[kind].pick) || last[kind].at;
        const screen = await region.locator(".demo-screen").boundingBox();
        const tip = await hand.boundingBox();
        assert.ok(
          Math.abs(tip.x - screen.x - (x / 100) * screen.width) < 1.5 &&
            Math.abs(tip.y - screen.y - (y / 100) * screen.height) < 1.5,
          `pointer at ${tip.x}, ${tip.y}`,
        );
        const shown = await region
          .locator(".demo-scene.on img")
          .last()
          .evaluate((el) => getComputedStyle(el).opacity);
        assert.equal(shown, "1", "the last picture isn't showing");
      },
      label + ": " + id + " didn't end",
    );

  await picture.scrollIntoViewIfNeeded();
  await away();
  // It plays by itself, wherever it has got to: the bar and the pointer
  // run, and a full bar shows the next step.
  let step = await now();
  await pictured(stepIds[step - 1]);
  await state("running");
  await state("running", hand);
  assert.equal(await play.getAttribute("aria-label"), "Pause the demo");
  await bar.evaluate((el) => el.getAnimations()[0].finish());
  step = after(step);
  await at(step);
  await state("running");
  // Each of the three steps plays the demo from its first screen, and is
  // the one marked meanwhile.
  for (const [i, from] of [1, 3, 5].entries()) {
    await region.locator(".demo-parts button").nth(i).click();
    await picture.scrollIntoViewIfNeeded();
    await at(from);
    await state("running");
    const marked = await region.locator("[aria-current]").allTextContents();
    assert.equal(marked.length, 1);
    assert.ok(marked[0].startsWith(i + 1 + ""), marked[0]);
  }
  step = 5;
  // Off the screen it waits.
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await state("paused");
  await picture.scrollIntoViewIfNeeded();
  await state("running");
  // Moving by hand shows the chosen step's end and stays there, and goes
  // round at the ends.
  await press("Next screen");
  step = after(step);
  await at(step);
  await state("paused");
  await ended(stepIds[step - 1]);
  assert.equal(await play.getAttribute("aria-label"), "Play the demo");
  while (step !== 1) {
    await press("Previous screen");
    step = step - 1;
    await at(step);
  }
  await press("Previous screen");
  await at(n);
  await press("Next screen");
  await at(1);
  if (mobile) {
    // A sideways swipe on the picture changes the step; up or down is a
    // scroll, not a step.
    const swipe = (from, to) =>
      region.locator(".demo-screen").evaluate(
        (el, [a, b]) => {
          const box = el.getBoundingClientRect();
          for (const [type, [x, y]] of [
            ["pointerdown", a],
            ["pointerup", b],
          ])
            el.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                pointerType: "touch",
                isPrimary: true,
                clientX: box.left + box.width * x,
                clientY: box.top + box.height * y,
              }),
            );
        },
        [from, to],
      );
    await swipe([0.8, 0.5], [0.2, 0.5]);
    await at(2);
    await swipe([0.2, 0.5], [0.8, 0.5]);
    await at(1);
    await swipe([0.5, 0.2], [0.55, 0.8]);
    await wait(200);
    await at(1);
    // Without the browser's full screen, as on an iPhone, the demo fills the
    // page instead, with nothing behind it to reach, until the same button or
    // Escape is pressed.
    await page.evaluate(() =>
      Object.defineProperty(document, "fullscreenEnabled", { value: false }),
    );
    const fills = async (want, key) => {
      if (key) await page.keyboard.press(key);
      else await region.getByRole("button", { name: "Full screen" }).click();
      const { height } = await region.boundingBox();
      assert.equal(height === page.viewportSize().height, want, label);
      const reached = await page
        .locator(".landing-cta a")
        .first()
        .evaluate((el) => {
          document.activeElement.blur();
          el.focus({ preventScroll: true });
          return document.activeElement === el;
        });
      assert.equal(reached, !want, label);
    };
    await fills(true);
    await fills(false);
    await fills(true);
    await fills(false, "Escape");
  } else {
    // The other device goes on from the same moment of the step, with its own
    // pictures and places.
    const part = () =>
      bar.evaluate((el) => {
        const [a] = el.getAnimations();
        return a.currentTime / a.effect.getComputedTiming().endTime;
      });
    await press("Play the demo");
    await state("running");
    await press("Pause the demo");
    await bar.evaluate((el) => {
      const [a] = el.getAnimations();
      a.currentTime = 0.4 * a.effect.getComputedTiming().endTime;
    });
    for (const [name, to] of [
      ["Desktop", "desktop"],
      ["iPhone", "phone"],
      ["Desktop", "desktop"],
    ]) {
      await press(name);
      kind = to;
      // Not every picture shown so far, only this step's and the next one's.
      assert.equal(await region.locator(".demo-scene").count(), 2);
      await pictured(stepIds[0]);
      await state("paused");
      assert.ok(Math.abs((await part()) - 0.4) < 0.01, label + ": " + name);
      assert.equal(
        await region.locator('.demo-views [aria-pressed="true"]').innerText(),
        name,
      );
    }
    // A dot opens its step; the arrow keys move along the dots, and the
    // focus with them.
    await region.getByRole("tab", { name: /^Screen 4: / }).click();
    await at(4);
    await page.keyboard.press("ArrowRight");
    await at(5);
    const focused = await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    );
    assert.match(focused, /^Screen 5: /);
    assert.equal(
      await region
        .getByRole("tab", { selected: true })
        .getAttribute("aria-label"),
      focused,
    );
    await page.keyboard.press("End");
    await at(n);
    await page.keyboard.press("Home");
    await at(1);
    // Full screen shows the pictures larger, and the same button ends it.
    const full = region.getByRole("button", { name: "Full screen" });
    const width = async () =>
      (await region.locator(".demo-screen").boundingBox()).width;
    const usual = await width();
    await full.click();
    await until(
      async () => assert.ok((await width()) > usual + 50),
      label + ": the demo is not full screen",
    );
    await full.click();
    await until(
      async () => assert.equal(await width(), usual),
      label + ": the demo is still full screen",
    );
    await away();
  }
  // Every step ends as it should, and a step that needs an account says
  // so. A list being picked from is drawn where the browser drew it, with
  // the app's own options.
  for (let i = 1; i <= n; i++) {
    const id = stepIds[i - 1];
    const text = await at(i);
    await ended(id);
    assert.equal(
      text.includes("Needs an account"),
      !["grade", "results", "compare"].includes(id),
      id,
    );
    const pick = demoShots[id].acts.find((a) => a.do === "pick");
    if (pick) {
      const screen = await region.locator(".demo-screen").boundingBox();
      const menu = region.locator(".demo-menu");
      const box = await menu.boundingBox();
      const [x, y, w, h] = pick[kind].menu;
      for (const [got, want] of [
        [box.x, screen.x + (x / 100) * screen.width],
        [box.y, screen.y + (y / 100) * screen.height],
        [box.width, (w / 100) * screen.width],
        [box.height, (h / 100) * screen.height],
      ])
        assert.ok(
          Math.abs(got - want) < 1.5,
          `${id}: list at ${got}, not ${want}`,
        );
      assert.deepEqual(
        await menu.locator("span").allTextContents(),
        pick.options,
      );
    }
    if (i < n) await press("Next screen");
  }
  const frames = stepIds.reduce((sum, id) => sum + demoShots[id].frames, 0);
  assert.equal(await region.locator(".demo-scene img").count(), frames);
  // After the last step it starts again from the first and keeps playing,
  // so nobody has to press anything.
  await press("Play the demo");
  await state("running");
  await bar.evaluate((el) => el.getAnimations()[0].finish());
  await at(1);
  await state("running");
  assert.equal(await play.getAttribute("aria-label"), "Pause the demo");
}

// A link to a part of the page puts it just under the top bar, or, for a
// part near the bottom, as far up as the page scrolls, still on screen.
async function landed(page, selector, label) {
  await until(async () => {
    const { top, bottom, height } = await page
      .locator(selector)
      .evaluate((el) => ({
        top: el.getBoundingClientRect().top,
        bottom:
          scrollY + innerHeight >= document.documentElement.scrollHeight - 1,
        height: innerHeight,
      }));
    assert.ok(
      Math.abs(top - 84) < 2 || (bottom && top > 82 && top < height - 120),
      selector + " is at " + top,
    );
  }, label);
}

// The example run: a square for each question, filled in row by row. The
// arrows go through the flagged ones and round again, a click picks a square,
// and correcting the file's dates changes both models' scores and back.
// Then the picture of a test, the six rules, the drawings to press, and the
// top bar's links.
async function sections(page, label, mobile) {
  const wall = page.locator(".run-wall");
  const card = page.locator(".run-card");
  const press = (name) => card.getByRole("button", { name }).click();
  await wall.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished)),
  );
  const flagged = wall.locator('[data-flag="on"]');
  const totals = async (passed, marked) => {
    assert.equal(await wall.locator("> span").count(), 349);
    assert.equal(await flagged.count(), marked, label);
    assert.deepEqual(
      await page.locator(".run-total b").allTextContents(),
      [`${passed} of 349 passed`, `${marked} flagged`],
      label,
    );
  };
  const question = () =>
    card.locator(".run-question:not([data-spare])").textContent();
  const badge = () => card.locator("dt span").textContent();
  const next = card.getByRole("button", { name: "Next row that was flagged" });
  const size = async () => JSON.stringify(await card.boundingBox());
  await totals(333, 16);
  const first = await question();
  await next.scrollIntoViewIfNeeded();
  const usual = await size();
  const asked = new Set();
  for (let i = 1; i <= 16; i++) {
    asked.add(await question());
    assert.equal(await wall.locator("[data-picked][data-flag=on]").count(), 1);
    await next.click();
    assert.equal(await size(), usual, label + ": the page moved at " + i);
  }
  assert.equal(asked.size, 16, label);
  assert.equal(await question(), first, label);
  await press("Previous row that was flagged");
  await next.click();
  assert.equal(await question(), first, label);
  assert.equal(await badge(), "Failed");
  await press("Preview corrected scores");
  await totals(346, 3);
  assert.equal(await badge(), "Passed");
  await press("GPT-6.2 Sol");
  await totals(349, 0);
  assert.equal(await question(), first, label);
  await press("Show original scores");
  await totals(336, 13);
  assert.equal(await badge(), "Failed");
  await flagged.last().click();
  assert.notEqual(await question(), first);
  assert.equal(await wall.locator("[data-picked]").count(), 1);
  await press("GPT-6 Luna");
  await totals(333, 16);
  // The picture of a test keeps moving: a question's on its way, then its
  // reply is marked.
  for (const part of [".flow-ask", ".flow-check:is(.flow-good, .flow-bad)"])
    await page.locator(part + "[data-on]").waitFor();
  // One button holds it and the cat, and lets them go on.
  for (const [name, want] of [
    ["Pause the animations", "paused"],
    ["Play the animations", "running"],
  ]) {
    await page.getByRole("button", { name }).click();
    for (const part of [".flow", ".cat-eyes", ".cat-eyes svg"])
      assert.equal(
        await page
          .locator(part)
          .evaluate((el) => el.getAnimations()[0].playState),
        want,
        label + ": " + part,
      );
  }
  // Each rule's first reply passes and its second one fails; a reply of your
  // own is graded as you type.
  const checks = page.locator(".checks");
  const says = (box, want) =>
    until(
      async () =>
        assert.equal((await box.getByRole("status").innerText()).trim(), want),
      label + ": " + want,
    );
  for (const rule of await checks.locator(".check-kinds button").all()) {
    await rule.click();
    await says(checks, "Passed");
    await checks.getByRole("button", { name: "Try another reply" }).click();
    await says(checks, "Failed");
  }
  await checks.getByRole("button", { name: "Exact match" }).click();
  await checks.getByLabel("Chatbot reply").fill(" PARIS ");
  await says(checks, "Passed");
  await checks.getByLabel("Chatbot reply").fill("");
  await says(checks, "Failed");
  // Clicking again gives no second run, the calls wait for the next minute,
  // and the second worker goes on from the last saved group.
  const [clicks, minutes, workers] = await page.locator(".rule").all();
  for (let i = 0; i < 3; i++) await clicks.getByRole("button").click();
  assert.deepEqual(await clicks.locator(".rule-count b").allTextContents(), [
    "3",
    "1",
  ]);
  await minutes.getByRole("button").click();
  await workers.getByRole("button").click();
  await says(minutes, "Minute 1: 8 are asked, 12 wait.");
  await says(workers, "Worker A asks questions 1 to 10.");
  await says(workers, "Worker A asks questions 11 to 20.");
  await workers.getByRole("button", { name: "Pull the plug" }).click();
  await says(workers, "Worker A is off. Questions 11 to 20 aren’t saved.");
  assert.equal(await workers.locator('[data-is="saved"]').count(), 10);
  await says(workers, "Worker B asks questions 11 to 20.");
  await says(minutes, "All 20 are asked, in 3 minutes.");
  await says(workers, "Worker B asks questions 21 to 30.");
  await says(workers, "All 30 replies are saved.");
  if (!mobile)
    for (const link of await page.locator('.landing-nav a[href^="#"]').all()) {
      const target = await link.getAttribute("href");
      await link.click();
      await until(
        async () => {
          const top = await page
            .locator(target)
            .evaluate((el) => el.getBoundingClientRect().top);
          assert.ok(top > 60 && top < 120, target + " is at " + top);
        },
        label + ": " + target,
      );
    }
  // Sign in stays in the top bar on every screen.
  await page.locator('.landing-actions a[href="#sign-in"]').click();
  await landed(page, "#sign-in", label + ": Sign in");
}

async function browse({ sql }) {
  mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  try {
    // A device that asks for less motion: the demo waits for Play, and
    // nothing on its picture moves on the way to the next step.
    const still = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    const quiet = await still.newPage();
    quiet.on("pageerror", (e) => errors.push("still: " + e.message));
    await quiet.goto(address + "/");
    const button = quiet.locator("section.demo button[data-play]");
    const stillBar = quiet.locator(".demo-bar span");
    const stillState = (want) =>
      until(async () => {
        assert.equal(
          await stillBar.evaluate((el) => el.getAnimations()[0]?.playState),
          want,
        );
      }, "still: the progress bar isn't " + want);
    await until(
      async () =>
        assert.equal(await button.getAttribute("aria-label"), "Play the demo"),
      "still: the demo started by itself",
    );
    await stillState("paused");
    // The first step's end, held still: the pointer doesn't move either.
    assert.ok(
      await stillBar.evaluate((el) => {
        const a = el.getAnimations()[0];
        return a.currentTime === a.effect.getComputedTiming().endTime;
      }),
      "still: not held at the step's end",
    );
    assert.equal(
      await quiet
        .locator(".demo-hand")
        .evaluate((el) => el.getAnimations()[0]?.playState),
      "paused",
    );
    // The link in the title plays it all the same.
    await quiet.getByRole("link", { name: "Try the demo" }).click();
    await stillState("running");
    assert.equal(await button.getAttribute("aria-label"), "Pause the demo");
    // Nothing else moves either: the cat, the example run, the picture of a
    // test and the drawings are all there at once.
    await quiet.getByRole("button", { name: "Click Start" }).click();
    await quiet.getByRole("button", { name: "Ask 20 questions" }).click();
    for (const selector of [
      ".landing-hero",
      ".run-card",
      ".flow",
      ".checks",
      ".rules",
    ])
      assert.equal(
        await quiet
          .locator(selector)
          .evaluate((el) => el.getAnimations({ subtree: true }).length),
        0,
        "still: " + selector + " moves",
      );
    await still.close();
    for (const [label, viewport, mobile] of [
      ["desktop", { width: 1280, height: 900 }, false],
      ["phone", { width: 360, height: 780 }, true],
      ["small", { width: 320, height: 640 }, true],
    ]) {
      const context = await browser.newContext({
        viewport,
        isMobile: mobile,
        hasTouch: mobile,
        deviceScaleFactor: mobile ? 2 : 1,
      });
      const page = await context.newPage();
      page.on("pageerror", (e) => errors.push(label + ": " + e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(label + ": " + m.text());
      });
      page.on("response", (r) => {
        if (r.status() >= 400 && /\.(webp|svg)$/.test(r.url()))
          errors.push(label + ": " + r.status() + " " + r.url());
      });
      const sent = [];
      page.on("request", (r) => {
        if (r.method() !== "GET" || !r.url().startsWith(address))
          sent.push(r.method() + " " + r.url());
      });
      await page.goto(address + "/");
      const title = page.getByRole("heading", {
        name: "Who checks the answer key?",
      });
      await title.waitFor();
      // The example run fills in once.
      assert.equal(
        await page
          .locator(".run-wall")
          .evaluate((el) => el.getAnimations().length),
        1,
        label + ": the run doesn't fill in",
      );
      await fits(page, label + " landing");
      // The whole page as a still picture, with everything on it showing.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.screenshot({
        path: join(shots, label + "-landing.png"),
        fullPage: true,
      });
      await page.emulateMedia({ reducedMotion: "no-preference" });
      if (label !== "small") {
        await demo(page, label, mobile);
        await sections(page, label, mobile);
        await fits(page, label + " landing, scrolled");
        // Nothing on the page asks a model or sends what's typed.
        assert.deepEqual(sent, [], label);
        // Check a CSV scrolls to the free try, under the top bar.
        await page.locator(".landing-cta").getByText("Check a CSV").click();
        await landed(page, "#try", label + ": Check a CSV");
      }
      // The smallest phone: the landing page and its top bar only.
      if (label === "small") {
        await context.close();
        continue;
      }
      // A second tab keeps the landing page, to try a second upload later.
      const other = await context.newPage();
      await other.goto(address + "/");
      // A wrong file is refused before uploading.
      const input = page.locator('input[name="file"]');
      await input.setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("hi"),
      });
      await page.getByText("Choose a CSV file up to 1 MiB.").waitFor();
      assert.ok(
        await page
          .getByRole("button", { name: "Upload and continue" })
          .isDisabled(),
      );
      await input.setInputFiles({
        name: "my answers.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(sample),
      });
      await page.locator(".try-form fieldset.columns").waitFor();
      await page.getByRole("button", { name: "Upload and continue" }).click();
      await page.waitForURL(/\/datasets\/d-/);
      await page.getByText("Grade uploaded outputs").waitFor();
      await page
        .getByText("my answers and its results are deleted in")
        .waitFor();
      const cookies = await context.cookies();
      assert.ok(
        cookies.some((c) => c.name === "ew-guest" && c.httpOnly),
        "Browser kept no guest cookie",
      );
      await fits(page, label + " guest dataset");
      await page.screenshot({
        path: join(shots, label + "-guest-dataset.png"),
        fullPage: true,
      });
      await page.getByRole("button", { name: "Grade now" }).click();
      await page.waitForURL(/\/compare\?a=/);
      await page.screenshot({
        path: join(shots, label + "-guest-compare.png"),
        fullPage: true,
      });
      await page.goto(address + "/");
      await page.locator(".stat-tile").first().waitFor();
      await fits(page, label + " guest overview");
      // The pass rate chart shows all of itself, axis included.
      const chart = await page
        .locator(".plot-scroll")
        .evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(chart <= 0, label + ": the chart scrolls by " + chart + "px");
      await page.screenshot({
        path: join(shots, label + "-guest-overview.png"),
        fullPage: true,
      });
      // The tab opened before the upload says a second one needs an account.
      await other.locator('input[name="file"]').setInputFiles({
        name: "more.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(sample),
      });
      await other.getByRole("button", { name: "Upload and continue" }).click();
      await other.getByText("You already have a free dataset.").waitFor();
      // Signing in from the guest page moves the dataset into the account.
      const n = mobile ? 2 : 1;
      await page.goto(address + "/sign-in");
      await page.getByLabel("Email").fill(`user-${n}@example.invalid`);
      await page
        .getByLabel("Password", { exact: true })
        .fill(fixturePassword(n));
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.waitForURL(address + "/");
      await page.getByRole("button", { name: "Sign out" }).waitFor();
      assert.ok(!(await context.cookies()).some((c) => c.name === "ew-guest"));
      await page.goto(address + "/datasets");
      await page.getByText("my answers").first().waitFor();
      // The same dataset in the account, to compare with the free try's.
      await page.getByText("my answers").first().click();
      await page.getByText("Grade uploaded outputs").waitFor();
      assert.equal(await page.locator(".guest-note").count(), 0);
      await fits(page, label + " account dataset");
      await page.screenshot({
        path: join(shots, label + "-account-dataset.png"),
        fullPage: true,
      });
      await context.close();
      await sql`delete from usage_limits where "key" like 'auth:guest-%'`;
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(errors, []);
}

await withLocalStack(3, async (stack) => {
  const result = await exercise(stack);
  await browse(stack);
  const left = await stack.sql`select owner_id, count(*)::int as n from datasets
    where owner_id like 'guest:%' group by owner_id`;
  console.log(
    JSON.stringify(
      {
        ok: true,
        moved: { dataset: result.datasetId, runs: result.runs.length },
        guestDatasetsLeft: left.length,
        timingsMs: summary(),
        screenshots: shots,
      },
      null,
      2,
    ),
  );
});
