// Test the actual account trigger and rendered form replays on loopback only.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { withLocalStack, address, fixturePassword } from "./local-stack.mjs";
import { formFields, field, end } from "./form-client.mjs";
import { accountsFull } from "../src/lib/db/accounts.ts";

await withLocalStack(
  2,
  async ({ sql }) => {
    const conn = drizzle(sql);
    const install = readFileSync("deploy/supabase-account-limit.sql", "utf8");
    // Only the two fields referenced by the trigger are needed.
    await sql.unsafe(`create schema auth;
    create table auth.users(id int primary key, deleted_at timestamptz);
    insert into auth.users(id) select generate_series(1,499)`);
    await sql.unsafe(install);
    assert.equal(await accountsFull(conn), false);
    const join = (id) => sql`insert into auth.users(id) values (${id})`;
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => join(i + 500)),
    );
    assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
    for (const a of attempts)
      if (a.status === "rejected") assert.equal(a.reason.code, "23514");
    assert.equal(await accountsFull(conn), true);
    await sql`update auth.users set deleted_at=now() where id=1`;
    await join(520);
    await assert.rejects(
      sql`update auth.users set deleted_at=null where id=1`,
      { code: "23514" },
    );
    await sql`delete from auth.users where id=1`;
    assert.equal(await accountsFull(conn), true);
    await sql`delete from auth.users where id=2`;
    assert.equal(await accountsFull(conn), false);
    await assert.rejects(
      sql.begin(async (tx) => {
        await tx`insert into auth.users(id) values(525)`;
        throw Error("rollback");
      }),
      /rollback/,
    );
    assert.equal(await accountsFull(conn), false);
    await join(526);
    assert.equal(await accountsFull(conn), true);
    const post = async (path, body, cookie = "ew-session=fixture-1") => {
      const response = await fetch(address + path, {
        method: "POST",
        headers: {
          cookie,
          origin: address,
          "content-type":
            "multipart/form-data; boundary=----WorkbenchLocalForm0001",
        },
        redirect: "manual",
        body,
      });
      return {
        status: response.status,
        location: response.headers.get("location"),
        text: await response.text(),
      };
    };
    const signUp = await formFields("/create-account", "email");
    const blocked = await post(
      "/create-account",
      signUp +
        field("email", "new-1@example.invalid") +
        field("password", "example-only-pass") +
        end,
      "",
    );
    assert.match(blocked.text, /Registration is full/);
    const login = await formFields("/", "email");
    const signed = await post(
      "/",
      login +
        field("email", "user-1@example.invalid") +
        field("password", fixturePassword(1)) +
        end,
      "",
    );
    assert.equal(signed.status, 303);
    const callback = await fetch(
      address + "/auth/callback?flow=google&error=server_error",
      { redirect: "manual" },
    );
    assert.ok(callback.headers.get("location")?.endsWith("/?auth=full"));
    // Raise by one in this temporary database and verify a reinstall keeps it.
    await sql`update usage_limits set used=501 where key='accounts:limit'`;
    await sql.unsafe(install);
    assert.equal(await accountsFull(conn), false);
    await join(527);
    await assert.rejects(join(528), { code: "23514" });
    assert.equal(await accountsFull(conn), true);
    console.log(
      "Account limit passed. One winner for the last spot, existing sign-in, deletion, rollback and a limit increase verified.",
    );
    const cookie = "ew-session=fixture-1";
    async function replay(path, selector, fields) {
      const make = async () =>
        (await formFields(path, selector, cookie)) + fields + end;
      const body = await make();
      const [first, second] = await Promise.all([
        post(path, body),
        post(path, body),
      ]);
      assert.equal(first.status, 303);
      assert.equal(second.status, 303);
      assert.ok(first.location);
      assert.equal(first.location, second.location);
      const later = await post(path, body);
      assert.equal(later.location, first.location);
      const intentional = await post(path, await make());
      assert.equal(intentional.status, 303);
      assert.notEqual(intentional.location, first.location);
    }
    await replay(
      "/runs/new?dataset=d-1",
      "prompt",
      field("datasetId", "d-1") +
        field("prompt", "{{input}}") +
        field("model", "openai/gpt-oss-20b") +
        field("credential", "workspace") +
        field("mode", "grouped") +
        field("grader", "exact"),
    );
    await replay(
      "/datasets/new",
      "file",
      field("name", "test") +
        field(
          "file",
          "input,expected\r\n" + "Example,Yes\r\n".repeat(501),
          true,
        ),
    );
    const [counts] =
      await sql`select sum(used) filter(where key like 'run:%')::int as runs,
    sum(used) filter(where key like 'cases:%')::int as cases,
    sum(used) filter(where key like 'upload:%')::int as uploads from usage_limits`;
    assert.deepEqual({ ...counts }, { runs: 2, cases: 40, uploads: 2 });
    console.log(
      "Concurrent and delayed replays returned the same URL and spent quota once. Fresh forms created distinct runs and uploads.",
    );
  },
  { allowQueue: true },
);
