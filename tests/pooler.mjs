// Supabase's transaction pooler (port 6543, Supavisor before 2.10) gives the
// server connection to another client once a query is answered, so the
// answer to a query sent behind it on the same connection never arrives.
// This stand-in does the same in front of the disposable local Postgres and
// checks the app's own client settings against it. No hosted database.
import assert from "node:assert/strict";
import net from "node:net";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql as query } from "drizzle-orm";
import { withPostgres } from "./local-pg.mjs";
import { dailyQuota, poolOptions, workspace } from "../src/lib/db/store.ts";
import { keyOptions } from "../src/lib/db/provider-keys.ts";
import { connectionList } from "../src/lib/db/connections.ts";

// Forwards bytes both ways. After the startup, every Sync or simple Query
// the client sends is owed one ReadyForQuery. When one arrives with the
// connection idle (outside a transaction) while the client has already
// sent more (another query, or the Parse and Describe that start one),
// the pooler has released the connection: the rest of the answers are
// dropped. The local database answers within a millisecond, so answers are
// held back a little, as a hosted database's are; otherwise reads sent
// together rarely overlap here even though they do on a server.
const ANSWER_MS = 20;
function standIn(target) {
  const stats = { pipelined: 0, silent: false };
  const server = net.createServer((client) => {
    const upstream = net.connect(target, "127.0.0.1");
    let started = false;
    let ready = false;
    let owed = 0; // Syncs and Queries not yet answered
    let unsynced = 0; // messages sent after the last of them
    let released = false;
    let fromClient = Buffer.alloc(0);
    let fromServer = Buffer.alloc(0);
    client.on("data", (chunk) => {
      upstream.write(chunk);
      fromClient = Buffer.concat([fromClient, chunk]);
      for (;;) {
        const head = started ? 5 : 8;
        if (fromClient.length < head) return;
        const length = started
          ? fromClient.readInt32BE(1) + 1
          : fromClient.readInt32BE(0);
        if (fromClient.length < length) return;
        const type = started ? String.fromCharCode(fromClient[0]) : "";
        if (ready && (type === "S" || type === "Q")) {
          owed++;
          unsynced = 0;
        } else if (ready && type !== "X") unsynced++; // X: Terminate
        started = true;
        fromClient = fromClient.subarray(length);
      }
    });
    // Timers with the same delay run in order, so bytes stay in order.
    upstream.on("data", (chunk) => setTimeout(answer, ANSWER_MS, chunk));
    const answer = (chunk) => {
      if (client.destroyed) return;
      fromServer = Buffer.concat([fromServer, chunk]);
      for (;;) {
        if (fromServer.length < 5) return;
        const length = fromServer.readInt32BE(1) + 1;
        if (fromServer.length < length) return;
        const message = fromServer.subarray(0, length);
        fromServer = fromServer.subarray(length);
        if (released || (ready && stats.silent)) continue;
        client.write(message);
        if (message[0] !== 0x5a) continue; // Z: ReadyForQuery
        if (!ready) {
          ready = true;
          continue;
        }
        owed--;
        if ((owed > 0 || unsynced > 0) && message[5] === 0x49) {
          released = true; // I: idle, so the pooler takes it back
          stats.pipelined++;
        }
      }
    };
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        stats,
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      }),
    ),
  );
}

// Resolves "answered", "failed: <code>" or "hung", and never rejects.
function settle(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(
      () => "answered",
      (error) => "failed: " + (error.code ?? error.message),
    ),
    new Promise((resolve) => (timer = setTimeout(resolve, ms, "hung"))),
  ]).finally(() => clearTimeout(timer));
}

const owner = "user-1";
// The New run page's four reads, with the arguments the page passes.
function newRunPage(conn) {
  return Promise.all([
    workspace(
      owner,
      { section: "runs", id: "new", page: 1, dataset: "d-1" },
      conn,
    ),
    dailyQuota(owner, undefined, conn),
    keyOptions(conn, owner),
    connectionList(conn, owner),
  ]);
}

await withPostgres(1, async (url) => {
  const pooler = await standIn(Number(new URL(url).port));
  const through = new URL(url);
  through.port = String(pooler.port);
  const open = (options) => {
    const client = postgres(through.href, options);
    return { client, conn: drizzle(client) };
  };
  // Every connection busy, so the next query must queue or be pipelined.
  const busy = (client) =>
    Promise.all([1, 2, 3].map(() => client`select pg_sleep(0.05)`));

  try {
    // 1. The stand-in reproduces the hang with the library's default.
    let { client, conn } = open({
      ...poolOptions,
      max_pipeline: 100,
      query_timeout: 0,
    });
    await busy(client);
    assert.equal(await settle(newRunPage(conn), 3000), "hung");
    assert.ok(pooler.stats.pipelined > 0);
    await client.end({ timeout: 1 });
    console.log("ok - default settings hang behind the stand-in pooler");

    // 2. The app's settings: never pipelined, every read answers.
    pooler.stats.pipelined = 0;
    ({ client, conn } = open(poolOptions));
    await busy(client);
    for (let i = 0; i < 25; i++) {
      const [view, quota, keys, chatbots] = await newRunPage(conn);
      assert.equal(view.ds[0]?.id, "d-1");
      assert.equal(typeof quota.runs.remaining, "number");
      assert.deepEqual(keys.personal, {});
      assert.deepEqual(chatbots, []);
    }
    // Ten people opening the page at once share three connections, while
    // a transaction (which keeps its connection) runs alongside.
    const transaction = conn.transaction(async (tx) => {
      await tx.execute(query`select pg_advisory_xact_lock(1)`);
      await Promise.all([1, 2].map(() => tx.execute(query`select 1`)));
    });
    const pages = Array.from({ length: 10 }, () => newRunPage(conn));
    assert.equal(
      await settle(Promise.all([transaction, ...pages]), 10000),
      "answered",
    );
    assert.equal(pooler.stats.pipelined, 0);
    await client.end({ timeout: 1 });
    console.log("ok - app settings answer: 25 page loads, then 10 at once");

    // 3. A database that goes silent: the query fails instead of hanging,
    //    and the next one gets a new connection. Only the timeout is
    //    shortened here, to keep the test quick.
    ({ client, conn } = open({ ...poolOptions, query_timeout: 1 }));
    await client`select 1`;
    pooler.stats.silent = true;
    const started = Date.now();
    assert.equal(
      await settle(client`select 1`, 15000),
      "failed: QUERY_TIMEOUT",
    );
    const waited = Date.now() - started;
    assert.ok(waited < 1000 + 5000 + 2000, waited + " ms");
    pooler.stats.silent = false;
    const [{ two }] = await client`select 2 as two`;
    assert.equal(two, 2);
    await client.end({ timeout: 1 });
    console.log(
      "ok - a silent database fails after",
      waited,
      "ms, then recovers",
    );
  } finally {
    await pooler.close();
  }
});
