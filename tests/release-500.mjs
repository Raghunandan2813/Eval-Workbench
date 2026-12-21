// No target parameter. Every HTTP request goes to the disposable local stack.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:http2";
import { address, fixturePassword, withLocalStack } from "./local-stack.mjs";
import {
  end,
  field,
  formFields,
  hiddenFields,
  send,
  summary,
} from "./form-client.mjs";
import {
  startFixtureWorker,
  stopFixtureWorker,
  until,
} from "./local-worker.mjs";
import { decisionModel } from "../src/lib/eval.ts";

const count = process.argv.includes("--smoke") ? 10 : 500;
const width = process.argv.includes("--default-width") ? 2 : 10;
const monitorToken = randomBytes(32).toString("hex");
const health = async (token) => {
  const response = await fetch(address + "/api/worker-health", {
    redirect: "error",
    headers: { authorization: "Bearer " + token },
  });
  assert.match(response.headers.get("cache-control"), /no-store/);
  await response.text();
  return response.status;
};

await withLocalStack(
  count,
  async ({ url, sql, dispatch }) => {
    assert.equal(await health("invalid"), 404);
    assert.equal(await health(monitorToken), 503);
    const worker = startFixtureWorker(url, { width });
    const peers = Array.from({ length: Math.ceil(count / 100) }, () =>
      connect(address),
    );
    const errors = [];
    const stages = {};
    function record(stage, ms) {
      (stages[stage] ??= []).push({ code: "ok", ms });
    }
    try {
      for (const peer of peers)
        peer.on("error", (err) => errors.push(err.code));
      await Promise.all(peers.map((peer) => once(peer, "remoteSettings")));
      await until(async () => (await health(monitorToken)) === 200);
      const login = await formFields("/", "email");
      const upload = await formFields(
        "/datasets/new",
        "file",
        "ew-session=fixture-1",
      );
      const began = performance.now();
      const submitted = await Promise.allSettled(
        Array.from({ length: count }, async (_, i) => {
          const n = i + 1,
            peer = peers[i % peers.length];
          const signin = await send(
            peer,
            "/",
            null,
            login +
              field("email", "user-" + n + "@example.invalid") +
              field("password", fixturePassword(n)) +
              field("mode", "login") +
              end,
          );
          assert.equal(signin.status, 303, "sign-in");
          const cookie = signin.meta["set-cookie"]
            ?.find((s) => s.startsWith("ew-session="))
            ?.split(";")[0];
          assert.equal(cookie, "ew-session=fixture-" + n);
          record("signIn", signin.ms);
          const csv =
            "input,expected\r\n" +
            Array.from({ length: 20 }, (_, k) => {
              const value = 20 * n + k;
              return (
                "Is " + value + " even?," + (value % 2 ? "No" : "Yes") + "\r\n"
              );
            }).join("");
          const saved = await send(
            peer,
            "/datasets/new",
            cookie,
            upload +
              field("name", "Check " + n) +
              field("file", csv, true) +
              end,
          );
          assert.equal(saved.status, 303, "upload");
          assert.match(saved.meta.location, /^\/datasets\/d-[a-f0-9-]{36}$/);
          record("upload", saved.ms);
          const datasetId = saved.meta.location.split("/").pop();
          const create = "/runs/new?dataset=" + datasetId;
          const form = await send(peer, create, cookie);
          assert.equal(form.status, 200, "new run form");
          const fields = {
            datasetId,
            model: decisionModel,
            prompt: "{{input}}",
            credential: "workspace",
            grader: "exact",
            mode: "large",
            decisionType: "noul",
          };
          const response = await send(
            peer,
            create,
            cookie,
            hiddenFields(form.html, "prompt", create) +
              Object.entries(fields)
                .map(([key, val]) => field(key, val))
                .join("") +
              end,
          );
          assert.equal(response.status, 303, "submit evaluation");
          assert.match(response.meta.location, /^\/runs\/r-[a-f0-9-]{36}$/);
          record("submit", response.ms);
          return {
            id: response.meta.location.split("/").pop(),
            path: response.meta.location,
            cookie,
            n,
            peer,
          };
        }),
      );
      const rejected = submitted.filter((item) => item.status === "rejected");
      if (rejected.length)
        throw new Error(
          rejected.length +
            " journeys failed. First failure: " +
            rejected[0].reason.message,
        );
      const jobs = new Map(submitted.map(({ value }) => [value.id, value]));
      assert.equal(jobs.size, count);
      const reads = [];
      async function verify({ path, cookie, n, peer }) {
        const progress = await send(peer, "/api" + path + "/progress", cookie);
        assert.equal(progress.status, 200);
        assert.deepEqual(JSON.parse(progress.html), {
          count: 20,
          status: "completed",
        });
        const page = await send(peer, path, cookie);
        assert.equal(page.status, 200);
        assert.ok(page.html.includes("Is " + n * 20 + " even?"));
        assert.ok(page.html.includes("user-" + n + "@example.invalid"));
        record("throughResultPage", performance.now() - began);
      }
      // Observe completions in one query per poll, then read each user's own
      // progress and result page. Browser refresh polling is not emulated.
      await until(
        async () => {
          assert.equal(worker.exitCode, null);
          const states =
            await sql`select id,owner_id,status from runs where model=${decisionModel}`;
          for (const row of states) {
            const job = jobs.get(row.id);
            if (!job) continue;
            assert.equal(row.owner_id, "user-" + job.n);
            assert.notEqual(row.status, "large:failed");
            if (row.status !== "large:completed") continue;
            jobs.delete(row.id);
            reads.push(verify(job).catch((err) => errors.push(err.message)));
          }
          return !jobs.size;
        },
        120000 + Math.ceil(count / width) * 500,
      );
      await Promise.all(reads);
      assert.deepEqual(errors, []);
      const first = submitted[0].value;
      const other = submitted[1].value;
      assert.equal(
        (
          await send(
            first.peer,
            "/api" + first.path + "/progress",
            other.cookie,
          )
        ).status,
        404,
      );
      assert.equal(
        (await send(first.peer, first.path, other.cookie)).status,
        404,
      );
      const [audit] =
        await sql`select count(*)::int as total, count(distinct a.case_id)::int as unique_cases,
      count(distinct r.owner_id)::int as owners,
      count(*) filter(where a.error is not null or not a.passed
        or c.dataset_id<>r.dataset_id or d.owner_id<>r.owner_id)::int as bad
      from results a join runs r on a.run_id=r.id join cases c on c.id=a.case_id
      join datasets d on d.id=c.dataset_id where r.model=${decisionModel}`;
      assert.deepEqual(
        { ...audit },
        { total: 20 * count, unique_cases: 20 * count, owners: count, bad: 0 },
      );
      assert.ok(dispatch.every((n) => n > 0));
      assert.equal(await health(monitorToken), 200);
      for (const [stage, times] of Object.entries(stages)) {
        assert.equal(times.length, count);
        console.log(stage, summary(times));
      }
      console.log("Local release check passed", {
        ...audit,
        simulatedDelayMs: 485,
        workerSlots: width,
      });
    } finally {
      for (const peer of peers) peer.destroy();
      await stopFixtureWorker(worker);
    }
  },
  { allowQueue: true, forwarding: true, monitorToken },
);
