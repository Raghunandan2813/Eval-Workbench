import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { fixture } from "./database";
import {
  GUEST_COOKIE,
  guestAccess,
  guestExpiry,
  guestOwner,
  guestTimeLeft,
  isGuestOwner,
  newGuestToken,
} from "../src/lib/guest";
import {
  claimGuest,
  deleteExpiredGuests,
  guestDataset,
  sweepGuestsSometimes,
} from "../src/lib/db/guests";
import { guestGate, guestRules } from "../src/lib/attempts";
import { GUEST_HOURS, GUEST_MAX_ROWS, GUEST_RUNS } from "../src/lib/limits";
import { uploadedPrefix } from "../src/lib/eval";
import { gradeRows } from "../src/lib/graders";
import { csvRecords, parseTable } from "../src/lib/table";
import {
  dailyQuota,
  saveInstantRuns,
  storeTable,
  tableRows,
  workspace,
  type Database,
} from "../src/lib/db/store";

process.env.DAILY_RUN_LIMIT = "10";
process.env.DAILY_UPLOAD_LIMIT = "20";

const hour = 3_600_000;
const minute = 60_000;
// The middle of a UTC day, so a day's window ends in 14 hours.
const now = Date.UTC(2026, 11, 23, 10, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const sample = readFileSync("public/sample-outputs.csv", "utf8");

// A visitor's upload of the sample file, optionally graded, at `createdAt`.
async function upload(
  conn: Database,
  owner: string,
  createdAt: number,
  graded = true,
) {
  const id = "d-" + randomUUID();
  const { columns, rows } = parseTable("sample-outputs.csv", sample);
  const info = {
    id,
    name: "Free " + id.slice(2, 8),
    createdAt: iso(createdAt),
  };
  assert.equal(
    await storeTable(
      owner,
      info,
      { columns: columns!, rows },
      conn,
      guestAccess,
    ),
    true,
  );
  const runs: string[] = [];
  if (graded) {
    const table = (await tableRows(owner, id, conn))!;
    const passes = await gradeRows(table.rows, [0, 1], { grader: "exact" });
    const plan = [0, 1].map((column) => ({
      id: "r-" + randomUUID(),
      model: uploadedPrefix + table.columns.outputs[column],
      grader: "exact",
      prompt: "{}",
      column,
      passes: passes[column],
    }));
    assert.equal(
      await saveInstantRuns(
        owner,
        {
          datasetId: id,
          createdAt: iso(createdAt),
          total: table.rows.length,
          runs: plan,
        },
        conn,
        guestAccess,
      ),
      null,
    );
    runs.push(...plan.map((r) => r.id));
  }
  return { id, runs };
}
async function count(pg: PGlite, query: string, ...params: unknown[]) {
  return (await pg.query<{ n: number }>(query, params)).rows[0].n;
}
// Every row that belongs to a dataset: its cases, extra cells, runs and
// their results.
async function footprint(pg: PGlite, dataset: string) {
  return {
    cases: await count(
      pg,
      "select count(*)::int as n from cases where dataset_id = $1",
      dataset,
    ),
    extras: await count(
      pg,
      `select count(*)::int as n from case_extras e
        join cases c on c.id = e.case_id where c.dataset_id = $1`,
      dataset,
    ),
    runs: await count(
      pg,
      "select count(*)::int as n from runs where dataset_id = $1",
      dataset,
    ),
    results: await count(
      pg,
      `select count(*)::int as n from results r
        join runs x on x.id = r.run_id where x.dataset_id = $1`,
      dataset,
    ),
  };
}
const full = { cases: 5, extras: 5, runs: 2, results: 10 };
const empty = { cases: 0, extras: 0, runs: 0, results: 0 };
async function owners(pg: PGlite, table: "datasets" | "runs") {
  return (
    await pg.query<{ id: string; owner_id: string }>(
      `select id, owner_id from ${table} order by id`,
    )
  ).rows;
}

test("a guest token is random, and only a well-formed one names an owner", () => {
  const token = newGuestToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newGuestToken(), token);
  const owner = guestOwner(token)!;
  assert.match(owner, /^guest:[0-9a-f]{32}$/);
  // The same token always names the same owner, and the owner isn't the
  // token, so a copy of the database can't be turned back into a cookie.
  assert.equal(guestOwner(token), owner);
  assert.ok(!owner.includes(token.slice(0, 16)));
  assert.notEqual(guestOwner(newGuestToken()), owner);
  assert.ok(isGuestOwner(owner));
  assert.equal(GUEST_COOKIE, "ew-guest");
  for (const id of ["local", "user-1", "c0a8-uuid", "guest", "Guest:abc", ""])
    assert.equal(isGuestOwner(id), false, id);
  for (const bad of [
    undefined,
    "",
    token.slice(1),
    token + "A",
    token.slice(1) + "=",
    token.slice(1) + ".",
    token.slice(1) + "+",
    token.slice(1) + "/",
    " " + token.slice(1),
    token.slice(1) + "\n",
    "é".repeat(43),
    "guest:" + "a".repeat(37),
  ])
    assert.equal(guestOwner(bad), null, JSON.stringify(bad));
});

test("the time left counts down in whole hours, then minutes", () => {
  const created = iso(now);
  assert.equal(guestExpiry(created), now + GUEST_HOURS * hour);
  const left = (ms: number) =>
    guestTimeLeft(created, now + GUEST_HOURS * hour - ms);
  assert.equal(guestTimeLeft(created, now), "in 24 hours");
  assert.equal(left(24 * hour - minute), "in 23 hours");
  assert.equal(left(2 * hour), "in 2 hours");
  assert.equal(left(119 * minute), "in 1 hour");
  assert.equal(left(60 * minute), "in 1 hour");
  assert.equal(left(59 * minute + 30_000), "in 1 hour");
  assert.equal(left(59 * minute), "in 59 minutes");
  assert.equal(left(2 * minute), "in 2 minutes");
  assert.equal(left(minute), "in 1 minute");
  assert.equal(left(10_000), "in 1 minute");
  // A page never shows an expired dataset, but the text stays sensible.
  assert.equal(left(0), "in 1 minute");
  assert.equal(left(-hour), "in 1 minute");
});

test("a visitor sees only their own free dataset, until it expires", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const guest = guestOwner(newGuestToken())!;
  assert.equal(await guestDataset(guest, conn, now), null);
  assert.equal(await guestDataset(guest, null, now), null);

  const { id } = await upload(conn, guest, now, false);
  const found = await guestDataset(guest, conn, now + hour);
  assert.deepEqual(found, {
    id,
    name: "Free " + id.slice(2, 8),
    createdAt: iso(now),
  });
  // Up to the last millisecond, then never again. Reading writes nothing.
  const expiry = now + GUEST_HOURS * hour;
  assert.equal((await guestDataset(guest, conn, expiry - 1))?.id, id);
  assert.equal(await guestDataset(guest, conn, expiry), null);
  assert.equal(await count(pg, "select count(*)::int as n from datasets"), 1);

  // An account's datasets never count as a free try, even with a guest-like
  // name, and other visitors see nothing.
  await upload(conn, "user-1", now, false);
  assert.equal(await guestDataset("user-1", conn, now), null);
  assert.equal(
    await guestDataset(guestOwner(newGuestToken())!, conn, now),
    null,
  );
  // With two (simultaneous uploads either side of midnight UTC, each in
  // its own day's allowance), the newest is the one shown.
  const midnight = now + 14 * hour;
  assert.equal(
    await upload(conn, guest, midnight - 1, false).catch(() => 0),
    0,
  );
  const newer = await upload(conn, guest, midnight, false);
  assert.equal(
    (await guestDataset(guest, conn, midnight + hour))?.id,
    newer.id,
  );
});

test("signing in moves a fresh free dataset and its runs, once, and nothing else", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const guest = guestOwner(newGuestToken())!;
  const other = guestOwner(newGuestToken())!;
  const stale = await upload(conn, guest, now - 30 * hour);
  const fresh = await upload(conn, guest, now - hour);
  const theirs = await upload(conn, other, now - hour);
  const mine = await upload(conn, "user-1", now - hour, false);
  const counters = await pg.query(
    "select key, used from usage_limits order by key",
  );

  assert.deepEqual(await claimGuest(guest, "user-1", conn, now), {
    datasets: 1,
    runs: 2,
  });
  const datasets = Object.fromEntries(
    (await owners(pg, "datasets")).map((d) => [d.id, d.owner_id]),
  );
  assert.deepEqual(datasets, {
    [stale.id]: guest,
    [fresh.id]: "user-1",
    [theirs.id]: other,
    [mine.id]: "user-1",
  });
  const runs = Object.fromEntries(
    (await owners(pg, "runs")).map((r) => [r.id, r.owner_id]),
  );
  for (const id of fresh.runs) assert.equal(runs[id], "user-1");
  for (const id of stale.runs) assert.equal(runs[id], guest);
  for (const id of theirs.runs) assert.equal(runs[id], other);
  // Every row came along; the account's allowance wasn't used.
  assert.deepEqual(await footprint(pg, fresh.id), full);
  assert.deepEqual(
    (await pg.query("select key, used from usage_limits order by key")).rows,
    counters.rows,
  );
  // The account's pages show the moved dataset and its runs.
  const view = await workspace("user-1", { section: "", page: 1 }, conn);
  // (Every workspace also lists the shared samples.)
  const own = <T extends { id: string }>(list: T[], prefix: string) =>
    list
      .map((x) => x.id)
      .filter((id) => id.startsWith(prefix))
      .sort();
  assert.deepEqual(own(view.ds, "d-"), [fresh.id, mine.id].sort());
  assert.deepEqual(own(view.runs, "r-"), [...fresh.runs].sort());
  assert.equal(view.overview?.datasets, 2);
  assert.equal(view.overview?.runs, 2);
  const opened = await workspace(
    "user-1",
    { section: "runs", id: fresh.runs[0], page: 1 },
    conn,
  );
  assert.equal(
    opened.runs.find((r) => r.id === fresh.runs[0])?.results.length,
    5,
  );
  // The visitor's link no longer opens it.
  assert.equal(await guestDataset(guest, conn, now), null);
  assert.equal(
    (await workspace(guest, { section: "", page: 1 }, conn)).ds.some(
      (d) => d.id === fresh.id,
    ),
    false,
  );

  // A second sign-in, or with a stale cookie, moves nothing.
  assert.deepEqual(await claimGuest(guest, "user-2", conn, now), {
    datasets: 0,
    runs: 0,
  });
  // Only a guest's rows move, and only into an account.
  for (const [from, to] of [
    ["user-1", "user-2"],
    ["local", "user-2"],
    [other, guest],
    [other, other],
  ])
    assert.deepEqual(await claimGuest(from, to, conn, now), {
      datasets: 0,
      runs: 0,
    });
  assert.deepEqual(await claimGuest(other, "user-2", null, now), {
    datasets: 0,
    runs: 0,
  });
  assert.equal(datasets[theirs.id], other);
  assert.deepEqual(await footprint(pg, theirs.id), full);
});

test("old free datasets are deleted with every row, oldest first, and nothing else", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const guests = Array.from({ length: 4 }, () => guestOwner(newGuestToken())!);
  const oldest = await upload(conn, guests[0], now - 72 * hour);
  const older = await upload(conn, guests[1], now - 48 * hour);
  // Exactly as old as the free try keeps.
  const old = await upload(conn, guests[2], now - GUEST_HOURS * hour);
  const fresh = await upload(conn, guests[3], now - GUEST_HOURS * hour + 1);
  // The same visitor's new dataset keeps its runs when the old one goes.
  const again = await upload(conn, guests[0], now - hour);
  const account = await upload(conn, "user-1", now - 90 * hour);
  await pg.query(
    `insert into usage_limits (key, used) values
      ('cases:2026-12-20', 7), ('upload:user-1:2026-12-01', 1),
      ('run:user-1:2026-12-01', 2), ('auth:signin-client:1:abc', 1)`,
  );

  assert.equal(await deleteExpiredGuests(conn, { limit: 2, now }), 2);
  assert.deepEqual(await footprint(pg, oldest.id), empty);
  assert.deepEqual(await footprint(pg, older.id), empty);
  assert.deepEqual(await footprint(pg, old.id), full);
  assert.equal(await deleteExpiredGuests(conn, { limit: 2, now }), 1);
  assert.deepEqual(await footprint(pg, old.id), empty);
  assert.equal(await deleteExpiredGuests(conn, { now }), 0);

  const left = (await owners(pg, "datasets")).map((d) => d.id).sort();
  assert.deepEqual(left, [fresh.id, again.id, account.id].sort());
  for (const d of [fresh, again, account])
    assert.deepEqual(await footprint(pg, d.id), full);
  // The account's old dataset is never a free try.
  assert.equal((await guestDataset(guests[0], conn, now))?.id, again.id);

  // Guests' counters from earlier days go; today's and accounts' stay.
  const keys = (
    await pg.query<{ key: string }>("select key from usage_limits order by key")
  ).rows.map((r) => r.key);
  const today = iso(now).slice(0, 10);
  assert.deepEqual(
    keys.filter((k) => k.includes(":guest:")),
    [`run:${guests[0]}:${today}`, `upload:${guests[0]}:${today}`].sort(),
  );
  assert.deepEqual(
    keys.filter((k) => !k.includes(":guest:")),
    [
      "auth:signin-client:1:abc",
      "cases:2026-12-20",
      "run:user-1:2026-12-01",
      `run:user-1:${iso(now - 90 * hour).slice(0, 10)}`,
      "upload:user-1:2026-12-01",
      `upload:user-1:${iso(now - 90 * hour).slice(0, 10)}`,
    ].sort(),
  );
  assert.equal(await deleteExpiredGuests(null, { now }), 0);
});

test("the sweep runs at most every 10 minutes and never throws", async (t) => {
  const { pg, conn } = await fixture();
  const guest = guestOwner(newGuestToken())!;
  const first = await upload(conn, guest, now - 30 * hour);
  await sweepGuestsSometimes(conn, now);
  assert.deepEqual(await footprint(pg, first.id), empty);
  const second = await upload(conn, guest, now - 30 * hour);
  assert.equal(sweepGuestsSometimes(conn, now + 9 * minute), undefined);
  assert.deepEqual(await footprint(pg, second.id), full);
  await sweepGuestsSometimes(conn, now + 10 * minute);
  assert.deepEqual(await footprint(pg, second.id), empty);
  assert.equal(sweepGuestsSometimes(null, now + 60 * minute), undefined);
  // A failing database is skipped quietly; the visit that started it is
  // already answered.
  await pg.close();
  await assert.doesNotReject(async () => {
    await sweepGuestsSometimes(conn, now + 20 * minute);
  });
  t.after(() => {});
});

test("free tries are limited per network and per site, atomically", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => {
    delete process.env.GUEST_DAILY_LIMIT;
    return pg.close();
  });
  const rest = 14 * 60 * 60;
  const allowed = async (ip: string | null, at = now) => {
    const gate = await guestGate(ip, conn, at);
    assert.ok("release" in gate, "Expected the free try to be allowed");
    return gate;
  };
  const max = guestRules.guestClient.max;
  assert.equal(max, 5);
  for (let i = 0; i < max; i++) await allowed("203.0.113.7");
  assert.deepEqual(await guestGate("203.0.113.7", conn, now), {
    refused: "client",
    retryAfter: rest,
  });
  // The network's addresses share a limit: an IPv4-mapped address is the
  // same address, and IPv6 counts per /64.
  assert.equal(
    "refused" in (await guestGate("::ffff:203.0.113.7", conn, now)),
    true,
  );
  for (let i = 0; i < max; i++) await allowed(`2001:db8:1:2::${i + 1}`);
  assert.equal(
    "refused" in (await guestGate("2001:db8:1:2:ffff::9", conn, now)),
    true,
  );
  await allowed("2001:db8:1:3::1");
  await allowed(null);
  // A failed upload gives its try back, once.
  const gate = await allowed("198.51.100.4");
  for (let i = 0; i < max - 1; i++) await allowed("198.51.100.4");
  await gate.release();
  await allowed("198.51.100.4");
  assert.equal("refused" in (await guestGate("198.51.100.4", conn, now)), true);
  // A new UTC day starts over.
  await allowed("203.0.113.7", now + rest * 1000);
  // Counters keep a hash, never the address.
  const keys = (
    await pg.query<{ key: string; used: number }>(
      "select key, used from usage_limits where key like 'auth:guest-%'",
    )
  ).rows;
  assert.ok(keys.length > 0);
  for (const { key } of keys) {
    assert.match(key, /^auth:guest-(client|site):\d+:[A-Za-z0-9_-]{22}$/);
    assert.ok(!/203\.0|2001|198\.51/.test(key), key);
  }

  // Simultaneous tries from one network: exactly five get through.
  const burst = await Promise.all(
    Array.from({ length: 12 }, () => guestGate("192.0.2.50", conn, now)),
  );
  assert.equal(burst.filter((g) => "release" in g).length, max);

  // The site's limit: refusals report it first and change no counter.
  const today = (Math.floor(now / 1000 / 86_400) + 1) * 86_400;
  const site = () =>
    pg
      .query<{
        used: number;
      }>("select used from usage_limits where key like $1", [
        `auth:guest-site:${today}:%`,
      ])
      .then((r) => r.rows[0].used);
  const used = await site();
  process.env.GUEST_DAILY_LIMIT = String(used + 1);
  await allowed("192.0.2.60");
  // A refused try is counted nowhere (a new counter may stay at zero).
  const counted = async () =>
    (
      await pg.query(
        "select key, used from usage_limits where used > 0 order by key",
      )
    ).rows;
  const before = await counted();
  assert.deepEqual(await guestGate("192.0.2.61", conn, now), {
    refused: "site",
    retryAfter: rest,
  });
  // When both are full, the site's limit is the one to report.
  assert.equal(
    ((await guestGate("203.0.113.7", conn, now)) as { refused: string })
      .refused,
    "site",
  );
  assert.deepEqual(await counted(), before);
  assert.equal(await site(), used + 1);
  // A misconfigured limit fails loudly instead of letting everyone in.
  for (const bad of ["0", "-1", "1.5", "many"]) {
    process.env.GUEST_DAILY_LIMIT = bad;
    await assert.rejects(
      guestGate("192.0.2.70", conn, now),
      /GUEST_DAILY_LIMIT/,
    );
  }
  // Without a database (local mode) there's nothing to count.
  delete process.env.GUEST_DAILY_LIMIT;
  assert.ok("release" in (await guestGate("192.0.2.80", null, now)));
});

test("a visitor saves one dataset a day, even with simultaneous uploads", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const guest = guestOwner(newGuestToken())!;
  const { columns, rows } = parseTable("sample-outputs.csv", sample);
  const table = { columns: columns!, rows };
  const info = (id: string, at = now) => ({ id, name: id, createdAt: iso(at) });
  const results = await Promise.all(
    ["d-a", "d-b", "d-c", "d-d"].map((id) =>
      storeTable(guest, info(id), table, conn, guestAccess),
    ),
  );
  assert.equal(results.filter(Boolean).length, 1);
  const [saved] = (await owners(pg, "datasets")).map((d) => d.id);
  // The saved one replays; another is refused.
  assert.equal(
    await storeTable(guest, info(saved), table, conn, guestAccess),
    true,
  );
  assert.equal(
    await storeTable(guest, info("d-e"), table, conn, guestAccess),
    false,
  );
  assert.equal(await count(pg, "select count(*)::int as n from datasets"), 1);
  assert.equal(await count(pg, "select count(*)::int as n from cases"), 5);
});

test("a free dataset can be graded a few times a day, within its own allowance", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const guest = guestOwner(newGuestToken())!;
  const { id } = await upload(conn, guest, now);
  const quota = await dailyQuota(
    guest,
    guestAccess,
    conn,
    iso(now).slice(0, 10),
  );
  assert.equal(GUEST_RUNS, 10);
  assert.deepEqual(quota.runs, {
    limit: GUEST_RUNS,
    remaining: GUEST_RUNS - 2,
  });
  const table = (await tableRows(guest, id, conn))!;
  const passes = await gradeRows(table.rows, [0], { grader: "exact" });
  const grade = () =>
    saveInstantRuns(
      guest,
      {
        datasetId: id,
        createdAt: iso(now),
        total: 5,
        runs: [
          {
            id: "r-" + randomUUID(),
            model: uploadedPrefix + "output_v1",
            grader: "exact",
            prompt: "{}",
            column: 0,
            passes: passes[0],
          },
        ],
      },
      conn,
      guestAccess,
    );
  for (let i = 2; i < GUEST_RUNS; i++) assert.equal(await grade(), null);
  assert.equal(
    await grade(),
    "You have no runs left today. Your run allowance resets at midnight UTC.",
  );
  assert.equal(
    await count(pg, "select count(*)::int as n from runs"),
    GUEST_RUNS,
  );
  // Another visitor, or an account, can't grade it.
  assert.equal(await tableRows(guestOwner(newGuestToken())!, id, conn), null);
  assert.equal(await tableRows("user-1", id, conn), null);
});

test("the row count stops early and matches the upload's parser", () => {
  const csv = (n: number, end = "\n") =>
    [
      "question,expected,output",
      ...Array.from({ length: n }, (_, i) => `q${i},a,b`),
    ].join(end) + end;
  assert.equal(csvRecords(csv(3), 10), 4);
  assert.equal(csvRecords(csv(3), 2), 2);
  assert.equal(csvRecords("\uFEFF" + csv(3, "\r\n"), 10), 4);
  assert.equal(csvRecords('q,e,o\n"line one\nline two",a,b\n', 10), 2);
  assert.equal(csvRecords("q,e,o\n\n1,2,3\n   \n\n", 10), 2);
  assert.equal(csvRecords("", 10), 0);
  // The free try's limit: 200 rows pass, 201 don't.
  const over = (text: string) =>
    csvRecords(text, GUEST_MAX_ROWS + 2) > GUEST_MAX_ROWS + 1;
  assert.equal(over(csv(GUEST_MAX_ROWS)), false);
  assert.equal(over(csv(GUEST_MAX_ROWS + 1)), true);
  assert.equal(
    parseTable("x.csv", csv(GUEST_MAX_ROWS)).rows.length,
    GUEST_MAX_ROWS,
  );
  // A huge file is counted no further than the limit.
  const started = performance.now();
  assert.equal(over(csv(50_000)), true);
  assert.ok(performance.now() - started < 500);
});
