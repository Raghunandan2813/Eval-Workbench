import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  beginGoogle,
  googleClient,
  googleCredentials,
} from "../src/lib/google-login";
import { configuredSite, publicSite } from "../src/lib/site";
import config from "../next.config";

const web = {
  id: "test-client",
  secret: "test-secret",
  callback: publicSite + "/auth/google/callback",
};

test("The old production address and apex point to www, while staging stays separate", async () => {
  const env = process.env;
  try {
    process.env = {
      ...env,
      GOOGLE_CLIENT_SECRET: web.secret,
      GOOGLE_CLIENT_ID: web.id,
    };
    for (const host of [
      "eval-workbench-seven.vercel.app",
      "evalworkbench.com",
      "www.evalworkbench.com",
    ]) {
      process.env.SITE_URL = "https://" + host + "/";
      assert.equal(configuredSite(), publicSite);
      assert.deepEqual(googleClient(), web);
    }
    process.env.SITE_URL = "https://staging.example.org/";
    assert.equal(configuredSite(), "https://staging.example.org");
    process.env.SITE_URL = "http://untrusted.invalid";
    assert.equal(googleClient(), null);
    process.env.SITE_URL = "";
    process.env.VERCEL_ENV = "production";
    assert.equal(configuredSite(), publicSite);
    delete process.env.GOOGLE_CLIENT_SECRET;
    assert.equal(googleClient(), null);
  } finally {
    process.env = env;
  }
  const redirects = await config.redirects();
  assert.ok(
    redirects.some((rule) =>
      new RegExp("^" + rule.has[0].value + "$").test(
        "eval-workbench-seven.vercel.app",
      ),
    ),
  );
  for (const rule of redirects) {
    assert.equal(rule.destination, publicSite + "/:path*");
    assert.doesNotMatch(
      "www.evalworkbench.com",
      new RegExp("^" + rule.has[0].value + "$"),
    );
  }
});

test("Google only gets the branded return URL. The server binds the code and ID token to this browser", async () => {
  const { cookie, url } = beginGoogle(web);
  const target = new URL(url);
  assert.equal(target.origin, "https://accounts.google.com");
  const p = target.searchParams;
  assert.equal(p.get("redirect_uri"), web.callback);
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.doesNotMatch(url, /test-secret|supabase|vercel/);
  const query = new URLSearchParams({
    state: p.get("state")!,
    code: "example-code",
  });
  let calls = 0;
  const request: typeof fetch = async (endpoint, init) => {
    calls++;
    assert.equal(endpoint, "https://oauth2.googleapis.com/token");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.method, "POST");
    const body = init?.body as URLSearchParams;
    assert.equal(body.get("redirect_uri"), web.callback);
    assert.equal(body.get("code"), "example-code");
    assert.equal(body.get("client_secret"), web.secret);
    const verifier = body.get("code_verifier")!;
    assert.ok(!url.includes(verifier));
    assert.equal(
      createHash("sha256").update(verifier).digest("base64url"),
      p.get("code_challenge"),
    );
    return Response.json({
      id_token: "example-id",
      access_token: "example-access",
    });
  };
  for (const invalid of [undefined, "malformed", beginGoogle(web).cookie])
    assert.equal(await googleCredentials(web, invalid, query, request), null);
  assert.equal(calls, 0);
  const credentials = await googleCredentials(web, cookie, query, request);
  assert.equal(calls, 1);
  assert.equal(credentials?.token, "example-id");
  assert.equal(credentials?.access_token, "example-access");
  assert.equal(
    createHash("sha256").update(credentials!.nonce).digest("hex"),
    p.get("nonce"),
  );
  assert.equal(
    await googleCredentials(web, cookie, query, async () => Response.json({})),
    null,
  );
  assert.equal(
    await googleCredentials(
      web,
      cookie,
      query,
      async () => new Response(null, { status: 400 }),
    ),
    null,
  );
  query.set("error", "access_denied");
  assert.equal(await googleCredentials(web, cookie, query, request), null);
  assert.equal(calls, 1);
});

test("Each email template uses its own purpose and keeps the one-time token out of the request URL", () => {
  for (const type of ["signup", "recovery"]) {
    const html = readFileSync("deploy/email/" + type + ".html", "utf8");
    assert.doesNotMatch(html, /supabase|vercel|ConfirmationURL/i);
    const logos = [...html.matchAll(/<img\b[^>]*src="([^"]+)"/gi)];
    assert.deepEqual(logos.map((match) => match[1]), [publicSite + "/icon.png"]);
    assert.match(html, />Eval Workbench<\/td>/);
    assert.doesNotMatch(html, /&#9745;/);
    assert.ok(
      html.includes(
        publicSite +
          "/auth/email?type=" +
          type +
          "#token_hash={{ .TokenHash }}",
      ),
    );
  }
});
