// Loopback stand-in for the Supabase Auth endpoints the app calls. It accepts
// only reserved synthetic addresses and never contacts Supabase, Google or an
// email service. Password checks are plain comparisons, not hashing.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export const fixturePassword = (n) => "fixture-only-" + n;
const encode = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export function createAuthFixture(total, { providerLimits = false } = {}) {
  const secret = randomBytes(32);
  const byEmail = new Map(),
    byKey = new Map(),
    codes = new Map(),
    hashes = new Map(),
    buckets = new Map();
  // The latest reset email for each address: the PKCE link and the token hash.
  const outbox = new Map();
  const confirmations = new Map();
  const signupFailures = new Map();
  const stats = {
    passwordChecks: new Map(),
    logouts: [],
    signups: 0,
    resets: 0,
    exchanges: 0,
    verifications: 0,
    passwordUpdates: 0,
    limited: 0,
    adminReads: 0,
    forwardedAddresses: new Set(),
  };

  function remember(account) {
    byEmail.set(account.email, account);
    byKey.set(account.key, account);
    return account;
  }
  // Pre-provisioned confirmed accounts user-1 … user-total.
  function seeded(key) {
    if (!/^[1-9]\d*$/.test(key ?? "") || Number(key) > total) return undefined;
    return (
      byKey.get(key) ??
      remember({
        key,
        id: "user-" + key,
        email: "user-" + key + "@example.invalid",
        password: fixturePassword(Number(key)),
        confirmed: true,
        provider: "email",
      })
    );
  }
  const find = (email) =>
    byEmail.get(email) ??
    seeded(/^user-([1-9]\d*)@example\.invalid$/.exec(email ?? "")?.[1]);
  function byId(id) {
    const n = /^user-([1-9]\d*)$/.exec(id)?.[1];
    if (n) return seeded(n);
    for (const account of byKey.values()) if (account.id === id) return account;
  }

  function user(account) {
    return {
      id: account.id,
      aud: "authenticated",
      role: "authenticated",
      email: account.email,
      email_confirmed_at: account.confirmed ? "2026-01-01T00:00:00Z" : null,
      ...(account.bannedUntil ? { banned_until: account.bannedUntil } : {}),
      // A test sets account.workbench to change the account's access.
      app_metadata:
        account.workbench === undefined
          ? { provider: account.provider }
          : { provider: account.provider, workbench: account.workbench },
      user_metadata: {},
      identities: [],
      created_at: "2026-01-01T00:00:00Z",
    };
  }
  // Password sign-ins keep the opaque fixture-N tokens of the older tests.
  // Other flows get signed JWT-shaped tokens, which the client decodes.
  function session(account, opaque = false) {
    const now = Math.floor(Date.now() / 1000);
    let access_token = "fixture-" + account.key;
    if (!opaque) {
      const unsigned =
        encode({ alg: "HS256", typ: "JWT" }) +
        "." +
        encode({
          sub: account.id,
          email: account.email,
          aud: "authenticated",
          role: "authenticated",
          iat: now,
          exp: now + 3600,
          session_id: randomUUID(),
          fixture: account.key,
        });
      access_token =
        unsigned +
        "." +
        createHmac("sha256", secret).update(unsigned).digest("base64url");
    }
    return {
      access_token,
      refresh_token: "refresh-" + randomUUID(),
      token_type: "bearer",
      expires_in: 3600,
      expires_at: now + 3600,
      user: user(account),
    };
  }
  function bearer(header) {
    const token = /^Bearer (\S+)$/.exec(header ?? "")?.[1];
    if (!token) return undefined;
    const opaque = /^fixture-(\S+)$/.exec(token)?.[1];
    if (opaque) return byKey.get(opaque) ?? seeded(opaque);
    const [head, body, signature] = token.split(".");
    const expected = createHmac("sha256", secret)
      .update(head + "." + body)
      .digest("base64url");
    if (signature !== expected) return undefined;
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    if (claims.exp * 1000 < Date.now()) return undefined;
    return byKey.get(claims.fixture) ?? seeded(claims.fixture);
  }

  // Supabase-style token buckets per IP address: capacity and refill per
  // second. Supabase only uses a forwarded address with a secret API key.
  const rates = {
    token: [30, 150 / 300],
    email: [30, 30 / 300],
    verify: [30, 30 / 300],
  };
  function limited(req, name) {
    if (!providerLimits) return false;
    const forwarded = String(req.headers.apikey ?? "").startsWith("sb_secret_")
      ? req.headers["sb-forwarded-for"]
      : undefined;
    if (forwarded) stats.forwardedAddresses.add(forwarded);
    const id = name + " " + (forwarded || "server " + req.socket.remoteAddress);
    const [capacity, rate] = rates[name];
    const now = performance.now() / 1000;
    const bucket = buckets.get(id) ?? { tokens: capacity, at: now };
    bucket.tokens = Math.min(
      capacity,
      bucket.tokens + (now - bucket.at) * rate,
    );
    bucket.at = now;
    buckets.set(id, bucket);
    if (bucket.tokens < 1) {
      stats.limited++;
      return true;
    }
    bucket.tokens -= 1;
    return false;
  }
  function withCode(target, flow) {
    const code = randomUUID();
    codes.set(code, flow);
    const url = new URL(target);
    url.searchParams.set("code", code);
    return url.href;
  }
  function confirmLink(account, input, url) {
    const link = withCode(url.searchParams.get("redirect_to"), {
      challenge: input.code_challenge,
      method: input.code_challenge_method?.toLowerCase() ?? "s256",
      email: account.email,
      signupKey: account.key,
    });
    confirmations.set(account.email, link);
  }
  // Only synthetic, newly registered accounts can be removed by this test.
  function removeRegistration(email) {
    const account = byEmail.get(email);
    if (!account?.key.startsWith("new-"))
      throw Error("Unknown test registration");
    byKey.delete(account.key);
    byEmail.delete(email);
    confirmations.delete(email);
  }
  async function body(req) {
    let text = "";
    for await (const chunk of req) text += chunk;
    try {
      return JSON.parse(text || "{}");
    } catch {
      return {};
    }
  }

  async function handle(req, res, served = () => {}) {
    const url = new URL(req.url, "http://fixture");
    const reply = (status, data) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };
    const fail = (status, code, msg) =>
      reply(status, { code: status, error_code: code, msg });
    const tooMany = () =>
      fail(429, "over_request_rate_limit", "Request rate limit reached");
    // The admin read of one account, which needs the secret key.
    const adminUser = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && adminUser) {
      const key = String(req.headers.apikey ?? "");
      if (
        !key.startsWith("sb_secret_") ||
        req.headers.authorization !== "Bearer " + key
      )
        return fail(401, "no_authorization", "A secret key is required");
      const account = byId(decodeURIComponent(adminUser[1]));
      if (!account) return fail(404, "user_not_found", "User not found");
      stats.adminReads++;
      return reply(200, user(account));
    }
    switch (req.method + " " + url.pathname) {
      case "GET /auth/v1/settings":
        return reply(200, {
          external: { email: true, google: true },
          disable_signup: false,
          mailer_autoconfirm: false,
        });
      case "POST /auth/v1/token": {
        if (limited(req, "token")) return tooMany();
        const input = await body(req);
        const grant = url.searchParams.get("grant_type");
        if (grant === "password") {
          const email = String(input.email);
          stats.passwordChecks.set(
            email,
            (stats.passwordChecks.get(email) ?? 0) + 1,
          );
          const account = find(email);
          if (!account || account.password !== input.password)
            return fail(
              400,
              "invalid_credentials",
              "Invalid login credentials",
            );
          if (!account.confirmed)
            return fail(400, "email_not_confirmed", "Email not confirmed");
          served();
          return reply(200, session(account, true));
        }
        if (grant === "pkce") {
          const flow = codes.get(input.auth_code);
          codes.delete(input.auth_code);
          if (!flow)
            return fail(
              404,
              "flow_state_not_found",
              "No valid flow state found",
            );
          const verifier = String(input.code_verifier);
          const proof =
            flow.method === "plain"
              ? verifier
              : createHash("sha256").update(verifier).digest("base64url");
          if (proof !== flow.challenge)
            return fail(
              400,
              "bad_code_verifier",
              "Code verifier does not match",
            );
          if (flow.signupKey) {
            const account = byKey.get(flow.signupKey);
            if (!account) return fail(404, "user_not_found", "Removed account");
            account.confirmed = true;
          }
          stats.exchanges++;
          served();
          return reply(200, session(find(flow.email)));
        }
        return fail(400, "validation_failed", "Unsupported grant type");
      }
      case "POST /auth/v1/signup": {
        if (limited(req, "email")) return tooMany();
        const input = await body(req);
        const failure = signupFailures.get(input.email);
        if (failure) return fail(...failure);
        const n = /^new-([1-9]\d*)@example\.invalid$/.exec(
          input.email ?? "",
        )?.[1];
        if (!n)
          return fail(400, "email_address_invalid", "Email address is invalid");
        let account = byEmail.get(input.email);
        if (!account) {
          stats.signups++;
          const id = "new-" + randomUUID();
          account = remember({
            key: id,
            id,
            email: input.email,
            password: input.password,
            confirmed: false,
            provider: "email",
          });
        }
        if (!account.confirmed) confirmLink(account, input, url);
        // Supabase can obscure the existence of a confirmed account.
        return reply(200, {
          ...user(account),
          confirmation_sent_at: new Date().toISOString(),
        });
      }
      case "POST /auth/v1/resend": {
        if (limited(req, "email")) return tooMany();
        const input = await body(req);
        if (input.type !== "signup")
          return fail(400, "validation_failed", "Wrong type");
        const account = byEmail.get(input.email);
        if (account && !account.confirmed) confirmLink(account, input, url);
        return reply(200, {});
      }
      case "POST /auth/v1/recover": {
        if (limited(req, "email")) return tooMany();
        const input = await body(req);
        const account = find(input.email);
        if (account) {
          const tokenHash = randomBytes(16).toString("hex");
          hashes.set(tokenHash, account.email);
          const link = withCode(url.searchParams.get("redirect_to"), {
            challenge: input.code_challenge,
            method: String(input.code_challenge_method ?? "s256").toLowerCase(),
            email: account.email,
          });
          outbox.set(account.email, { link, tokenHash });
          stats.resets++;
        }
        return reply(200, {});
      }
      case "GET /auth/v1/authorize": {
        // Stands in for Supabase and the Google consent screen together. The
        // test names the Google account in a header, like a person choosing one.
        const n = String(req.headers["x-fixture-google"] ?? "");
        if (
          url.searchParams.get("provider") !== "google" ||
          !/^[1-9]\d*$/.test(n)
        )
          return fail(400, "validation_failed", "Unsupported provider");
        const email = "google-" + n + "@example.invalid";
        if (!byEmail.has(email))
          remember({
            key: "google-" + n,
            id: "google-" + n,
            email,
            password: null,
            confirmed: true,
            provider: "google",
          });
        const location = withCode(url.searchParams.get("redirect_to"), {
          challenge: url.searchParams.get("code_challenge"),
          method: (
            url.searchParams.get("code_challenge_method") ?? "s256"
          ).toLowerCase(),
          email,
        });
        res.writeHead(302, { location });
        return res.end();
      }
      case "POST /auth/v1/verify": {
        if (limited(req, "verify")) return tooMany();
        const input = await body(req);
        const email =
          input.type === "recovery" ? hashes.get(input.token_hash) : undefined;
        hashes.delete(input.token_hash);
        if (!email)
          return fail(
            403,
            "otp_expired",
            "Email link is invalid or has expired",
          );
        stats.verifications++;
        return reply(200, session(find(email)));
      }
      case "GET /auth/v1/user": {
        const account = bearer(req.headers.authorization);
        if (!account) return fail(403, "bad_jwt", "Invalid JWT");
        served();
        return reply(200, user(account));
      }
      case "PUT /auth/v1/user": {
        if (limited(req, "email")) return tooMany();
        const account = bearer(req.headers.authorization);
        if (!account) return fail(403, "bad_jwt", "Invalid JWT");
        const input = await body(req);
        if (input.password === account.password)
          return fail(
            422,
            "same_password",
            "New password should be different.",
          );
        account.password = input.password;
        stats.passwordUpdates++;
        return reply(200, user(account));
      }
      case "POST /auth/v1/logout": {
        const account = bearer(req.headers.authorization);
        if (!account) return fail(403, "bad_jwt", "Invalid JWT");
        stats.logouts.push({
          email: account.email,
          scope: url.searchParams.get("scope"),
        });
        res.writeHead(204);
        return res.end();
      }
    }
    fail(404, "not_found", "Not found");
  }
  return {
    handle,
    outbox,
    stats,
    find,
    confirmations,
    removeRegistration,
    signupFailures,
  };
}
