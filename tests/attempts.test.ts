import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./database";
import {
  authRules,
  clearSignInFailures,
  clientSubject,
  requestGate,
  signInGate,
  sweepExpired,
} from "../src/lib/attempts";

// A fixed moment in the middle of a 15-minute and a one-hour window.
const now = Date.UTC(2026, 11, 19, 10, 20, 0);
const minute = 60_000;

async function allowed(...args: Parameters<typeof signInGate>) {
  const gate = await signInGate(...args);
  assert.ok(gate.allowed, "Expected the attempt to be allowed");
  return gate;
}
async function refused(...args: Parameters<typeof signInGate>) {
  const gate = await signInGate(...args);
  assert.equal(gate.allowed, false, "Expected the attempt to be refused");
  return gate.retryAfter;
}

test("wrong passwords pause one account and refunds keep counts honest", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const ip = "203.0.113.7";
  const remaining: number[] = [];
  for (let i = 0; i < authRules.signInAccount.max; i++) {
    const gate = await allowed("a@example.com", ip, conn, now);
    remaining.push(gate.remaining);
    await gate.failed();
  }
  assert.deepEqual(remaining, [4, 3, 2, 1, 0]);
  assert.equal(await refused("a@example.com", ip, conn, now), 10 * 60);
  // The right password is refused too while the account is paused.
  await refused("a@example.com", "198.51.100.9", conn, now);
  // Other accounts on the same network are unaffected.
  await allowed("b@example.com", ip, conn, now);
  // The pause ends with the window.
  await allowed("a@example.com", ip, conn, now + 10 * minute);

  // A correct password clears earlier failures for that account.
  for (let i = 0; i < 3; i++)
    await (await allowed("c@example.com", ip, conn, now)).failed();
  await (await allowed("c@example.com", ip, conn, now)).succeeded();
  assert.equal((await allowed("c@example.com", ip, conn, now)).remaining, 4);

  // An attempt Supabase could not check does not count.
  await (await allowed("d@example.com", ip, conn, now)).released();
  assert.equal((await allowed("d@example.com", ip, conn, now)).remaining, 4);

  // A completed password reset lifts the pause immediately.
  for (let i = 0; i < 5; i++)
    await (await allowed("e@example.com", ip, conn, now)).failed();
  await refused("e@example.com", ip, conn, now);
  await clearSignInFailures("e@example.com", conn, now);
  await allowed("e@example.com", ip, conn, now);

  const keys = (await pg.query<{ key: string }>("select key from usage_limits"))
    .rows;
  assert.ok(keys.length > 0);
  assert.ok(keys.every(({ key }) => !key.includes("@") && !key.includes(ip)));
});

test("one network address cannot spray wrong passwords across accounts", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const ip = "192.0.2.44";
  for (let i = 0; i < authRules.signInClient.max; i++)
    await (await allowed(`user${i}@example.com`, ip, conn, now)).failed();
  await refused("fresh@example.com", ip, conn, now);
  // The refused attempt reserved nothing for the account.
  assert.equal(
    (await allowed("fresh@example.com", "192.0.2.45", conn, now)).remaining,
    4,
  );
  // Correct passwords do not add to an address's failures.
  for (let i = 0; i < authRules.signInClient.max + 5; i++)
    await (
      await allowed(`ok${i}@example.com`, "192.0.2.46", conn, now)
    ).succeeded();
  await allowed("last@example.com", "192.0.2.46", conn, now);
});

test("sign-up and reset requests are counted per email and per address", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const used = async (fragment: string) =>
    (
      await pg.query<{ used: number }>(
        "select coalesce(sum(used), 0)::int as used from usage_limits where key like $1",
        [`auth:${fragment}:%`],
      )
    ).rows[0].used;
  const gate = (
    kind: "signup" | "reset",
    email: string,
    ip: string,
    at = now,
  ) => requestGate(kind, email, ip, conn, at);

  for (let i = 0; i < authRules.signUpAccount.max; i++)
    assert.equal(await gate("signup", "new@example.com", "198.51.100.1"), null);
  assert.equal(
    await gate("signup", "new@example.com", "198.51.100.2"),
    40 * 60,
  );
  // The refused request did not raise the second address's counter.
  assert.equal(await used("signup-client"), 3);

  for (let i = 0; i < authRules.signUpClient.max - 3; i++)
    assert.equal(
      await gate("signup", `n${i}@example.com`, "198.51.100.1"),
      null,
    );
  assert.ok(
    ((await gate("signup", "late@example.com", "198.51.100.1")) ?? 0) > 0,
  );
  // The refused email can still sign up from another network.
  assert.equal(await gate("signup", "late@example.com", "198.51.100.3"), null);
  // A new window starts a new allowance.
  assert.equal(
    await gate("signup", "new@example.com", "198.51.100.1", now + 40 * minute),
    null,
  );

  for (let i = 0; i < authRules.resetAccount.max; i++)
    assert.equal(await gate("reset", "me@example.com", `203.0.113.${i}`), null);
  assert.ok(((await gate("reset", "me@example.com", "203.0.113.99")) ?? 0) > 0);
  for (let i = 0; i < authRules.resetClient.max; i++)
    assert.equal(
      await gate("reset", `r${i}@example.com`, "203.0.113.200"),
      null,
    );
  assert.ok(((await gate("reset", "x@example.com", "203.0.113.200")) ?? 0) > 0);
});

test("expired counters are removed and other usage rows are kept", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  await pg.exec(
    "insert into usage_limits values ('run:me:2026-12-19', 2), ('rpm:1', 4)",
  );
  await (
    await allowed("old@example.com", null, conn, now - 60 * minute)
  ).failed();
  await (await allowed("new@example.com", null, conn, now)).failed();
  await sweepExpired(conn, now);
  const keys = (
    await pg.query<{ key: string }>("select key from usage_limits order by key")
  ).rows.map((r) => r.key);
  assert.equal(
    keys.filter((k) => k.startsWith("auth:signin-account:")).length,
    1,
  );
  assert.equal(
    keys.filter((k) => k.startsWith("auth:signin-client:")).length,
    1,
  );
  assert.ok(keys.includes("run:me:2026-12-19") && keys.includes("rpm:1"));
});

test("visitors on IPv6 are grouped by their /64 network", () => {
  assert.equal(clientSubject("203.0.113.5"), "203.0.113.5");
  assert.equal(clientSubject("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(
    clientSubject("2001:db8:1:2:aaaa::1"),
    "2001:0db8:0001:0002::/64",
  );
  assert.equal(
    clientSubject("2001:db8:1:2::ffff"),
    clientSubject("2001:db8:1:2:9:9:9:9"),
  );
  assert.equal(clientSubject(null), "unknown");
});
