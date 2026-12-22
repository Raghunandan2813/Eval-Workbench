// Local-only burst test of the sign-in page: email sign-up and sign-in, Google
// sign-in, password reset, lockout and the signed-in tabs. Each synthetic
// person connects from their own loopback address, so the proxy forwards a
// different client IP for each, as it would for real visitors. Auth is the
// stand-in from auth-fixture.mjs. Nothing leaves this computer.
//
//   node tests/auth-burst.mjs [--smoke] [--users 2000] [--instances 2]
//   node tests/auth-burst.mjs --no-forwarding   (shows Supabase's shared limit)
import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { connect } from "node:http2";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { address, fixturePassword, withLocalStack } from "./local-stack.mjs";
import {
  busy,
  end,
  field,
  formFields,
  hiddenFields,
  send,
  summary,
} from "./form-client.mjs";

const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = Number(args[i + 1]);
  assert.ok(Number.isSafeInteger(value) && value > 0, name + " needs a number");
  return value;
}
const count = option("--users", args.includes("--smoke") ? 20 : 2000);
const instances = option("--instances", 2);
const forwarding = !args.includes("--no-forwarding");
assert.ok(count % 10 === 0 && count <= 50000, "--users: a multiple of 10");
assert.ok(instances >= 2, "--instances: at least 2");
// The proxy admits 1,100 requests in progress per app process. Below that,
// every request must succeed; above it, the 503 retry page is allowed.
const allowBusy = count > 1100 * instances;

// Seeded accounts: people 1…count, then accounts for the lockout wave, the
// address-limit checks and the warm-up.
const lockoutFirst = count + 1;
const sprayFirst = lockoutFirst + count / 10;
const warmFirst = sprayFirst + 31;
const total = warmFirst + 4;

const who = (n) => "user-" + n + "@example.invalid";
const sent = "If an account exists for that email, a reset link is on its way.";
const passwords = new Map();
const password = (n) => passwords.get(n) ?? fixturePassword(n);
const transportErrors = [];

// One synthetic person: an account, a loopback address and a cookie jar.
const everyone = [];
function person(n, ip) {
  const p = { n, ip, jar: new Map(), session: null, used: 0 };
  everyone.push(p);
  return p;
}
const ipOf = (i) => `127.10.${Math.floor(i / 250)}.${(i % 250) + 1}`;
const people = Array.from({ length: count }, (_, i) => person(i + 1, ipOf(i)));

function open(p) {
  p.session?.destroy();
  p.session = connect(address, { localAddress: p.ip });
  p.session.on("error", (e) => transportErrors.push(e.code ?? String(e)));
  p.used = performance.now();
  return once(p.session, "remoteSettings");
}
// The proxy closes connections idle for a minute. Reopen those that are
// closed or quiet for 40 seconds, 100 at a time, before a wave starts.
async function ready(list) {
  const now = performance.now();
  const stale = list.filter(
    (p) =>
      !p.session ||
      p.session.closed ||
      p.session.destroyed ||
      now - p.used > 40000,
  );
  for (let i = 0; i < stale.length; i += 100)
    await Promise.all(stale.slice(i, i + 100).map(open));
}

function cookieHeader(jar) {
  return jar.size ? [...jar].map(([k, v]) => k + "=" + v).join("; ") : null;
}
function remember(jar, meta) {
  const lines = meta["set-cookie"] ?? [];
  for (const line of Array.isArray(lines) ? lines : [lines]) {
    const [pair, ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    const gone =
      !value ||
      attributes.some((a) => {
        const [k, v = ""] = a.split("=");
        const key = k.trim().toLowerCase();
        return (
          (key === "max-age" && Number(v) <= 0) ||
          (key === "expires" && Date.parse(v) <= Date.now())
        );
      });
    if (gone) jar.delete(name);
    else jar.set(name, value);
  }
}
const setCookie = (res, name) =>
  [res.meta["set-cookie"] ?? []].flat().find((x) => x.startsWith(name + "="));

// Send one request as this person, keeping their cookies like a browser.
async function call(p, path, body, { jar = true, headers } = {}) {
  const res = await send(
    p.session,
    path,
    jar ? cookieHeader(p.jar) : null,
    body,
    headers,
  );
  p.used = performance.now();
  if (jar) remember(p.jar, res.meta);
  return res;
}
const pathOf = (link) => {
  const url = new URL(link);
  assert.equal(url.origin, address);
  return url.pathname + url.search;
};
const at = (res, target) =>
  res.meta.location !== undefined &&
  new URL(res.meta.location, address).href === new URL(target, address).href;

// A private page shows this person's email and only their own dataset label.
function ownPage(html, n, needLabel = true) {
  const labels = html.match(/Private set \[\d+\]/g) ?? [];
  return (
    html.includes(who(n)) &&
    (!needLabel || labels.length > 0) &&
    labels.every((x) => x === "Private set [" + n + "]")
  );
}

// The Google consent screen, reached directly as a browser would. It runs in
// this test process, so reuse a few connections: thousands of new ones at
// once overflow its accept queue, which says nothing about the app.
const consentAgent = new Agent({ keepAlive: true, maxSockets: 32 });
function consent(url, k) {
  const started = performance.now();
  return new Promise((resolve) => {
    const req = request(
      url,
      {
        agent: consentAgent,
        headers: { "x-fixture-google": String(k) },
        timeout: 90000,
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            meta: { location: res.headers.location },
            html: "",
            ms: performance.now() - started,
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(Error("timeout")));
    req.on("error", (e) =>
      resolve({
        meta: {},
        html: "",
        failure: "transport " + (e.code ?? e.message),
        ms: performance.now() - started,
      }),
    );
    req.end();
  });
}

function recorder() {
  const stages = {},
    samples = [];
  function track(stage, res, expected, valid) {
    const code =
      res.failure ??
      (busy(res)
        ? "busy"
        : res.status !== expected
          ? "HTTP-" + res.status
          : valid
            ? "ok"
            : "invalid");
    (stages[stage] ??= []).push({ code, ms: res.ms });
    if (code !== "ok" && code !== "busy" && samples.length < 5)
      samples.push({
        stage,
        code,
        location: res.meta.location,
        text: res.html
          .replace(/<script[\s\S]*?<\/script>/g, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 300),
      });
    return code === "ok";
  }
  return { stages, samples, track };
}

await withLocalStack(
  total,
  async (stack) => {
    try {
      await exercise(stack);
    } finally {
      for (const p of everyone) p.session?.destroy();
      consentAgent.destroy();
    }
  },
  { instances, forwarding, providerLimits: true },
);

async function exercise({ apps, dispatch, sql, auth }) {
  const alive = () =>
    assert.ok(
      apps.every((app) => app.exitCode === null && app.signalCode === null),
      "An app process stopped",
    );
  const forms = {
    login: await formFields("/", "email"),
    register: await formFields("/create-account", "email"),
    google: await formFields("/", "provider"),
    forgot: await formFields("/forgot-password", "email"),
    reset: "",
  };
  const credentials = (email, secret) =>
    field("email", email) + field("password", secret) + end;
  const login = (email, secret) => forms.login + credentials(email, secret);
  const register = (email, secret) =>
    forms.register + credentials(email, secret);
  const googleForm = () => forms.google + field("provider", "google") + end;
  const forgot = (email) => forms.forgot + field("email", email) + end;
  const choose = (secret, confirm = secret) =>
    forms.reset + field("password", secret) + field("confirm", confirm) + end;

  // Journeys. Each records its steps and returns true when all succeeded.
  async function signUp(p, track, email) {
    p.jar.clear();
    const res = await call(
      p,
      "/create-account",
      register(email, "fixture-new-" + p.n),
    );
    return track(
      "signUp",
      res,
      200,
      res.html.includes("Check your email") &&
        res.html.includes("Resend confirmation email") &&
        res.html.includes(email) &&
        !res.html.includes('name="password"') &&
        p.jar.has("ew-pkce-signup"),
    );
  }
  async function signIn(p, track) {
    p.jar.clear();
    const res = await call(p, "/", login(who(p.n), password(p.n)));
    const header = setCookie(res, "ew-session") ?? "";
    const ok = track(
      "signIn",
      res,
      303,
      at(res, "/") &&
        p.jar.get("ew-session") === "fixture-" + p.n &&
        /; HttpOnly/i.test(header) &&
        /; SameSite=lax/i.test(header),
    );
    if (!ok) return false;
    const home = await call(p, "/");
    return track("signInHome", home, 200, ownPage(home.html, p.n));
  }
  async function google(p, track, k) {
    p.jar.clear();
    const start = await call(p, "/", googleForm());
    const target = start.meta.location ?? "";
    if (
      !track(
        "googleStart",
        start,
        303,
        target.includes("/auth/v1/authorize?provider=google") &&
          p.jar.has("ew-pkce-google"),
      )
    )
      return false;
    const back = await consent(target, k);
    if (
      !track(
        "googleConsent",
        back,
        302,
        back.meta.location?.startsWith(address + "/auth/callback?"),
      )
    )
      return false;
    const callback = await call(p, pathOf(back.meta.location));
    if (
      !track(
        "googleCallback",
        callback,
        307,
        at(callback, "/") &&
          p.jar.has("ew-session") &&
          !p.jar.has("ew-pkce-google"),
      )
    )
      return false;
    const home = await call(p, "/");
    return track(
      "googleHome",
      home,
      200,
      home.html.includes("google-" + k + "@example.invalid") &&
        !home.html.includes("Private set ["),
    );
  }
  async function requestReset(p, track) {
    p.jar.clear();
    const res = await call(p, "/forgot-password", forgot(who(p.n)));
    return track(
      "resetRequest",
      res,
      200,
      res.html.includes(sent) && p.jar.has("ew-pkce-recovery"),
    );
  }
  async function reset(p, track) {
    if (!(await requestReset(p, track))) return false;
    const link = await call(p, pathOf(auth.outbox.get(who(p.n)).link));
    if (
      !track(
        "resetLink",
        link,
        307,
        at(link, "/reset-password") &&
          p.jar.has("ew-recovery") &&
          !p.jar.has("ew-pkce-recovery"),
      )
    )
      return false;
    const secret = "fixture-reset-" + p.n;
    const save = await call(p, "/reset-password", choose(secret));
    if (
      !track(
        "resetSave",
        save,
        303,
        at(save, "/") && p.jar.has("ew-session") && !p.jar.has("ew-recovery"),
      )
    )
      return false;
    passwords.set(p.n, secret);
    const page = await call(p, "/datasets/d-" + p.n);
    return track("resetHome", page, 200, ownPage(page.html, p.n));
  }
  const tabs = [
    ["/", true],
    ["/runs", false],
    ["/datasets", true],
    ["/compare", false],
  ];
  async function browse(p, track) {
    for (const [path, label] of tabs) {
      const res = await call(p, path);
      if (!track("tab " + path, res, 200, ownPage(res.html, p.n, label)))
        return false;
    }
    return true;
  }

  // Start every journey in the plan at the same moment.
  const reports = [];
  async function wave(name, plan, { exact = true } = {}) {
    await ready(plan.map((x) => x.person));
    const { stages, samples, track } = recorder();
    const finished = [];
    dispatch.fill(0);
    const start = performance.now();
    await Promise.all(
      plan.map(async ({ run }) => {
        if (await run(track))
          finished.push({ code: "ok", ms: performance.now() - start });
      }),
    );
    const elapsedMs = Math.round(performance.now() - start);
    const journeys = summary(finished);
    const report = {
      wave: name,
      people: plan.length,
      finished: finished.length,
      elapsedMs,
      journeyP50ms: journeys.successP50ms,
      journeyP95ms: journeys.successP95ms,
      authCallsPerProcess: [...dispatch],
      stages: Object.fromEntries(
        Object.entries(stages).map(([k, v]) => [k, summary(v)]),
      ),
      ...(samples.length ? { samples } : {}),
    };
    reports.push(report);
    console.log(JSON.stringify(report));
    assert.deepEqual(transportErrors, [], "Connection errors in " + name);
    for (const [stage, list] of Object.entries(stages))
      assert.ok(
        list.every((r) => r.code === "ok" || (allowBusy && r.code === "busy")),
        `${name}: unexpected responses at ${stage}`,
      );
    if (exact && !allowBusy) assert.equal(finished.length, plan.length);
    alive();
    return report;
  }
  const check = (ok, what, res) =>
    assert.ok(
      ok,
      what +
        ` (HTTP ${res?.status}, location ${res?.meta?.location}, ` +
        (res?.failure ?? "") +
        ")",
    );

  if (!forwarding) {
    // Without a secret key Supabase sees every request coming from the
    // server, so its per-address limit is shared by all visitors.
    const report = await wave(
      "Sign in without address forwarding",
      people.map((p) => ({
        person: p,
        run: async (track) => {
          const res = await call(p, "/", login(who(p.n), password(p.n)), {
            jar: false,
          });
          return res.status === 303
            ? track("signedIn", res, 303, at(res, "/"))
            : track(
                "toldToWait",
                res,
                200,
                res.html.includes("Sign-in is busy right now"),
              );
        },
      })),
    );
    const [{ held }] = await sql`
        select count(*)::int as held from usage_limits
        where key like 'auth:signin-account:%' and used > 0`;
    console.log(
      JSON.stringify({
        refusedByAuth: auth.stats.limited,
        signedIn: report.stages.signedIn?.ok ?? 0,
        toldToWait: report.stages.toldToWait?.ok ?? 0,
        accountCountersHeld: held,
      }),
    );
    assert.ok(auth.stats.limited > 0, "Expected the shared limit to refuse");
    assert.equal(held, 0, "A refused attempt must not count as a failure");
    console.log(
      "Without forwarding, Supabase's per-address limit turned most people away. Set SUPABASE_SECRET_KEY and enable IP forwarding.",
    );
    return;
  }

  // Warm-up: one person through each flow, plus the failure paths.
  {
    const { track, samples } = recorder();
    const w1 = person(warmFirst, "127.20.1.1"),
      w2 = person(warmFirst + 1, "127.20.1.2"),
      other = person(warmFirst + 1, "127.20.1.3"),
      w4 = person(warmFirst + 3, "127.20.1.4"),
      phone = person(warmFirst + 3, "127.20.1.5"),
      stranger = person(0, "127.20.1.6");
    await ready([w1, w2, other, w4, phone, stranger]);
    // Exercise the actual Supabase client, including errors without a code.
    // Only the safe message should cross the server action boundary.
    for (const [status, code, expected] of [
      [401, undefined, "denied access"],
      [500, "unexpected_failure", "service error"],
      [422, "captcha_failed", "security check"],
      [403, "email_address_not_authorized", "Email delivery is restricted"],
      [429, "over_email_send_rate_limit", "email limit has been reached"],
    ]) {
      const email = `error-${status}@example.invalid`;
      auth.signupFailures.set(email, [status, code, "private-provider-detail"]);
      const res = await call(
        stranger,
        "/create-account",
        register(email, "test-failure-password"),
      );
      assert.equal(res.status, 200);
      assert.ok(
        res.html.includes(expected),
        `Missing sign-up guidance for ${status}`,
      );
      assert.doesNotMatch(
        res.html,
        /private-provider-detail|test-failure-password/,
      );
      assert.ok(
        !stranger.jar.has("ew-session") && !stranger.jar.has("ew-pkce-signup"),
      );
      assert.ok(!auth.confirmations.has(email));
    }
    // Follow the actual forms without relying on a clicked submit button.
    // A returning email gets a new identity after its previous user is removed.
    {
      const email = "new-9900001@example.invalid";
      const path = "/create-account";
      const first = await call(stranger, "/");
      assert.match(first.html, /href="\/create-account"/);
      assert.match(first.html, /current-password/);
      assert.doesNotMatch(first.html, /new-password/);
      const create = await call(stranger, path);
      assert.match(create.html, /Create your account/);
      assert.match(create.html, /new-password/);
      assert.doesNotMatch(create.html, /Forgot password/);
      const sent = await call(
        stranger,
        path,
        register(email, "old-password-1"),
      );
      assert.ok(sent.html.includes("Check your email"));
      assert.ok(!sent.html.includes("old-password-1"));
      assert.ok(!stranger.jar.has("ew-session"));
      const oldOwner = auth.find(email).id;
      const firstLink = auth.confirmations.get(email);
      assert.ok(pathOf(firstLink).startsWith("/auth/callback?flow=signup"));
      const done = await call(stranger, pathOf(firstLink));
      assert.ok(at(done, "/") && stranger.jar.has("ew-session"));
      assert.ok(!stranger.jar.has("ew-pkce-signup"));
      const oldPage = await call(stranger, "/");
      assert.ok(oldPage.html.includes(email));
      await sql`insert into datasets (id,owner_id,name) values ('d-old-signup',${oldOwner},'Only the first identity')`;
      auth.removeRegistration(email);
      const next = await call(
        stranger,
        path,
        register(email, "new-password-2"),
      );
      assert.ok(next.html.includes("Check your email"));
      assert.notEqual(oldOwner, auth.find(email).id);
      const unconfirmed = await call(
        stranger,
        "/",
        login(email, "new-password-2"),
      );
      assert.ok(unconfirmed.html.includes("Resend confirmation email"));
      const before = auth.confirmations.get(email);
      const resend = hiddenFields(next.html, "email", path) + end;
      const again = await call(stranger, path, resend);
      assert.equal(again.status, 200);
      assert.ok(again.html.includes("newest link in your inbox"));
      assert.ok(again.html.includes("Check your email"));
      const newest = auth.confirmations.get(email);
      assert.notEqual(newest, before);
      const stale = await call(stranger, pathOf(before));
      assert.ok(at(stale, "/?auth=confirmation"));
      assert.ok(stranger.jar.has("ew-pkce-signup"));
      const signup = await call(stranger, pathOf(newest));
      assert.ok(at(signup, "/") && stranger.jar.has("ew-session"));
      const freshHome = await call(stranger, "/");
      assert.ok(freshHome.html.includes(email));
      const privatePage = await call(stranger, "/datasets/d-old-signup");
      assert.equal(privatePage.status, 404);
      assert.ok(!privatePage.html.includes("Only the first identity"));
      stranger.jar.clear();
      const oldLink = await call(stranger, pathOf(firstLink));
      assert.ok(
        at(oldLink, "/?auth=confirmation") && !stranger.jar.has("ew-session"),
      );
      const blocked = await call(
        stranger,
        path,
        register(email, "new-password-2"),
      );
      assert.ok(blocked.html.includes("Too many sign-up attempts"));
      const loginAgain = await call(
        stranger,
        "/",
        login(email, "new-password-2"),
      );
      assert.ok(at(loginAgain, "/") && stranger.jar.has("ew-session"));
      stranger.jar.clear();
      console.log(
        "Account creation, confirmation, same-email re-registration, resend and private data isolation passed.",
      );
    }
    const steps = [
      await signUp(w1, track, "new-9000001@example.invalid"),
      await signIn(w1, track),
      await google(w1, track, 9000001),
    ];
    assert.ok(steps.every(Boolean), "Warm-up: " + JSON.stringify(samples));

    // Password reset with a link opened in the same browser.
    assert.ok(await requestReset(w2, track), JSON.stringify(samples));
    const mail = auth.outbox.get(who(w2.n));
    const verifier = w2.jar.get("ew-pkce-recovery");
    let res = await call(other, pathOf(mail.link));
    check(
      at(res, "/forgot-password?link=expired"),
      "A link opened in another browser is refused",
      res,
    );
    res = await call(w2, pathOf(mail.link));
    check(
      res.status === 307 &&
        at(res, "/reset-password") &&
        w2.jar.has("ew-recovery"),
      "The reset link opens the new password form",
      res,
    );
    res = await call(w2, "/reset-password");
    check(
      res.status === 200 && res.html.includes(who(w2.n)),
      "The new password form names the account",
      res,
    );
    forms.reset = await formFields(
      "/reset-password",
      "confirm",
      cookieHeader(w2.jar),
    );
    res = await call(
      w2,
      "/reset-password",
      choose("fixture-reset-a1", "fixture-reset-b2"),
    );
    check(
      res.html.includes("The two passwords do not match."),
      "Mismatched passwords are refused",
      res,
    );
    res = await call(w2, "/reset-password", choose(password(w2.n)));
    check(
      res.html.includes("Choose a password you have not used"),
      "The old password cannot be reused",
      res,
    );
    res = await call(w2, "/reset-password", choose("fixture-reset-w2"));
    check(
      res.status === 303 && at(res, "/") && w2.jar.has("ew-session"),
      "A new password signs the person in",
      res,
    );
    assert.ok(
      auth.stats.logouts.some(
        (x) => x.email === who(w2.n) && x.scope === "others",
      ),
      "Other sessions are signed out after a reset",
    );
    res = await call(other, pathOf(mail.link), undefined, {
      jar: false,
      headers: { cookie: "ew-pkce-recovery=" + verifier },
    });
    check(
      at(res, "/forgot-password?link=expired"),
      "A used reset link cannot be used again",
      res,
    );
    res = await call(other, "/", login(who(w2.n), password(w2.n)), {
      jar: false,
    });
    check(
      res.html.includes("Incorrect email or password."),
      "The old password stops working",
      res,
    );
    passwords.set(w2.n, "fixture-reset-w2");
    assert.ok(await signIn(other, track), "The new password works");

    // A reset email template with a token hash works on another device.
    assert.ok(await requestReset(w4, track));
    const { tokenHash } = auth.outbox.get(who(w4.n));
    res = await call(
      phone,
      "/auth/callback?token_hash=" + tokenHash + "&type=recovery",
    );
    check(
      at(res, "/reset-password") && phone.jar.has("ew-recovery"),
      "A token hash link opens the form on another device",
      res,
    );
    // Someone who opens another person's link sees whose account it is.
    res = await call(phone, "/reset-password");
    check(
      res.status === 200 && res.html.includes(who(w4.n)),
      "The form on another device names the account",
      res,
    );
    res = await call(phone, "/reset-password", choose("fixture-reset-w4"));
    check(at(res, "/") && phone.jar.has("ew-session"), "Token hash reset", res);

    for (const [path, target] of [
      ["/auth/callback?flow=google&error=access_denied", "/?auth=cancelled"],
      ["/auth/callback?flow=google&code=not-a-code", "/?auth=failed"],
      [
        "/auth/callback?token_hash=not-a-hash&type=recovery",
        "/forgot-password?link=expired",
      ],
    ]) {
      res = await call(stranger, path);
      check(res.status === 307 && at(res, target), path, res);
    }
    for (const [path, text] of [
      ["/reset-password", "Link expired"],
      ["/?auth=cancelled", "Google sign-in was cancelled."],
      ["/forgot-password?link=expired", "That reset link has expired"],
    ]) {
      res = await call(stranger, path);
      check(res.status === 200 && res.html.includes(text), path, res);
    }
    console.log("Warm-up and failure-path checks passed.");
  }

  // Everyone presses the same button at the same moment.
  const all = (run) =>
    people.map((p) => ({ person: p, run: (t) => run(p, t) }));
  await wave(
    "Create account",
    all((p, t) => signUp(p, t, "new-" + p.n + "@example.invalid")),
  );
  assert.ok(auth.stats.signups >= count);
  await wave("Sign in", all(signIn));
  const seen = auth.stats.forwardedAddresses;
  assert.ok(
    people.every((p) => seen.has(p.ip)),
    "Each visitor's address must reach Auth",
  );
  await wave(
    "Continue with Google",
    all((p, t) => google(p, t, p.n)),
  );
  await wave("Forgot password, open link, save", all(reset));
  const othersSignedOut = new Set(
    auth.stats.logouts.filter((x) => x.scope === "others").map((x) => x.email),
  );
  assert.ok(people.every((p) => othersSignedOut.has(who(p.n))));
  await wave("Open each tab", all(browse));
  await wave(
    "Mixed",
    all((p, t) => {
      const k = count + p.n;
      switch (p.n % 5) {
        case 0:
          return signIn(p, t);
        case 1:
          return signUp(p, t, "new-" + k + "@example.invalid");
        case 2:
          return google(p, t, k);
        case 3:
          return requestReset(p, t);
        default:
          return browse(p, t);
      }
    }),
  );

  // Fixed windows restart every 15 minutes and every hour. Keep a check
  // from straddling a restart, which would grant a fresh allowance.
  async function room(windowSeconds, needed) {
    const left = windowSeconds - ((Date.now() / 1000) % windowSeconds);
    if (left >= needed) return;
    console.log(`Waiting ${Math.ceil(left)} s for the next limit window.`);
    await wait(left * 1000 + 1500);
  }

  // Ten wrong passwords for each account at once, from ten addresses.
  await room(900, 90);
  const locked = Array.from({ length: count / 10 }, (_, i) => lockoutFirst + i);
  const checksBefore = new Map(
    locked.map((a) => [a, auth.stats.passwordChecks.get(who(a)) ?? 0]),
  );
  const replies = new Map(locked.map((a) => [a, { wrong: 0, paused: 0 }]));
  await wave(
    "Wrong password lockout",
    people.map((p, i) => {
      const a = locked[Math.floor(i / 10)];
      return {
        person: p,
        run: async (track) => {
          const res = await call(p, "/", login(who(a), "wrong-password-" + i), {
            jar: false,
          });
          const tally = replies.get(a);
          if (res.html.includes("Incorrect email or password.")) tally.wrong++;
          if (res.html.includes("Too many failed sign-in attempts"))
            tally.paused++;
          return track("attempt", res, 200, true);
        },
      };
    }),
  );
  const checked = (a) =>
    (auth.stats.passwordChecks.get(who(a)) ?? 0) - checksBefore.get(a);
  for (const a of locked) {
    assert.deepEqual(replies.get(a), { wrong: 5, paused: 5 }, "Account " + a);
    assert.equal(checked(a), 5, "Only five guesses may reach Auth");
  }
  await wave(
    "Right password while paused",
    locked.map((a, i) => ({
      person: people[i * 10],
      run: async (track) => {
        const res = await call(
          people[i * 10],
          "/",
          login(who(a), password(a)),
          {
            jar: false,
          },
        );
        return track(
          "attempt",
          res,
          200,
          res.html.includes("Too many failed sign-in attempts") &&
            checked(a) === 5,
        );
      },
    })),
  );

  // One address: 30 wrong passwords across 30 accounts, then even a right
  // password is refused. A forged forwarding header must not help.
  await room(3600, 180);
  await room(900, 60);
  {
    const spray = person(0, "127.20.0.1"),
      signups = person(0, "127.20.0.2"),
      resets = person(0, "127.20.0.3"),
      askers = [4, 5, 6, 7].map((k) => person(0, "127.20.0." + k));
    await ready([spray, signups, resets, ...askers]);
    for (let i = 0; i < 30; i++) {
      const res = await call(
        spray,
        "/",
        login(who(sprayFirst + i), "wrong-password-" + i),
        { jar: false, headers: { "x-forwarded-for": "203.0.113." + (i + 1) } },
      );
      check(
        res.html.includes("Incorrect email or password."),
        "Spray " + i,
        res,
      );
    }
    const last = sprayFirst + 30;
    let res = await call(spray, "/", login(who(last), password(last)), {
      jar: false,
      headers: { "x-forwarded-for": "203.0.113.200" },
    });
    check(
      res.html.includes("Too many failed sign-in attempts") &&
        !auth.stats.passwordChecks.has(who(last)),
      "The 31st attempt from one address is refused before Auth",
      res,
    );
    res = await call(askers[0], "/", login(who(last), password(last)), {
      jar: false,
    });
    check(at(res, "/"), "The same account signs in from another address", res);

    for (let i = 1; i <= 21; i++) {
      res = await call(
        signups,
        "/create-account",
        register("new-" + (5000000 + i) + "@example.invalid", "fixture-new-0"),
        { jar: false },
      );
      check(
        i <= 20
          ? res.html.includes("Check your email")
          : res.html.includes("Too many sign-up attempts"),
        "Sign-up " + i + " from one address",
        res,
      );
    }
    for (let i = 1; i <= 4; i++) {
      res = await call(
        askers[i - 1],
        "/forgot-password",
        forgot("nobody-1@example.invalid"),
        {
          jar: false,
        },
      );
      check(
        i <= 3
          ? res.html.includes(sent)
          : res.html.includes("Too many reset requests"),
        "Reset " + i + " for one email",
        res,
      );
    }
    for (let i = 1; i <= 11; i++) {
      res = await call(
        resets,
        "/forgot-password",
        forgot(`nobody-${i + 1}@example.invalid`),
        {
          jar: false,
        },
      );
      check(
        i <= 10
          ? res.html.includes(sent)
          : res.html.includes("Too many reset requests"),
        "Reset " + i + " from one address",
        res,
      );
    }
    console.log("Per-account and per-address limits held.");
  }

  // Response times for one person clicking through tabs on a quiet server.
  {
    const p = people[0];
    await ready([p]);
    const { track, samples } = recorder();
    assert.ok(await signIn(p, track), JSON.stringify(samples));
    const quiet = [];
    for (let i = 0; i < 40; i++) {
      const [path, label] = tabs[i % tabs.length];
      const res = await call(p, path);
      assert.ok(res.status === 200 && ownPage(res.html, p.n, label));
      quiet.push({ code: "ok", ms: res.ms });
    }
    const page = [];
    for (let i = 0; i < 10; i++) {
      const res = await send(p.session, "/");
      assert.equal(res.status, 200);
      page.push({ code: "ok", ms: res.ms });
    }
    console.log(
      JSON.stringify({
        quietTabs: summary(quiet),
        quietSignInPage: summary(page),
      }),
    );
  }

  console.log(
    JSON.stringify({
      people: count,
      processes: instances,
      authRefusals: auth.stats.limited,
      summary: reports.map((r) => ({
        wave: r.wave,
        finished: r.finished + " / " + r.people,
        seconds: r.elapsedMs / 1000,
        journeyP95s: r.journeyP95ms / 1000,
      })),
    }),
  );
  assert.equal(auth.stats.limited, 0, "Auth refused forwarded requests");
  alive();
  console.log("All auth burst checks passed; every app process is running.");
}
