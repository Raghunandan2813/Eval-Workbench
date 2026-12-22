import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenEmail } from "../src/lib/auth";

// Token parts as Supabase writes them: base64url JSON, joined by dots.
const encoded = (text: string) => Buffer.from(text).toString("base64url");
const part = (value: unknown) => encoded(JSON.stringify(value));
const token = (claims: unknown) =>
  part({ alg: "HS256", typ: "JWT" }) + "." + part(claims) + ".signature";

test("the reset form names the account in the session's access token", () => {
  assert.equal(
    tokenEmail(token({ sub: "u-1", email: "person@example.com", exp: 1 })),
    "person@example.com",
  );
});

test("an unreadable token or email names no account", () => {
  const header = part({ alg: "HS256" });
  for (const value of [
    "",
    "fixture-7",
    "a.b.c",
    header + "..signature",
    header + ".%%%.signature",
    header + "." + encoded("not json") + ".signature",
    header + "." + encoded('{"__proto__":{"email":"a@example.com"}}') + ".s",
    token(null),
    token("person@example.com"),
    token(["person@example.com"]),
    token({}),
    token({ email: 42 }),
    token({ email: "" }),
    token({ email: "not an email" }),
    token({ email: "person@example.com\n<script>" }),
    token({ email: "a".repeat(250) + "@example.com" }),
  ])
    assert.equal(tokenEmail(value), null, value.slice(0, 60));
});
