// WorkBench capacity experiment. No production URLs, keys, or remote connections.
import assert from "node:assert/strict";
import { connect } from "node:http2";
import { once } from "node:events";
import { freemem } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { address, withLocalStack } from "./local-stack.mjs";
import { end, field, send, formFields, summary, busy } from "./form-client.mjs";
import { drizzle } from "drizzle-orm/postgres-js";
assert.equal(address, "http://127.0.0.1:3120");
process.env.DATABASE_URL = "";
process.env.GLOBAL_DAILY_CASE_LIMIT = "20000";
process.env.DAILY_RUN_LIMIT = "20";
const { admitRun, runInputs } = await import("../src/lib/db/store.ts");
const { decisionModel } = await import("../src/lib/eval.ts");
const { step } = await import("../src/lib/db/queue.ts");
const count = 500,
  n = 2001;
const cookie = (k) => "ew-session=fixture-" + k;
const record = (k, i) => "U" + k + " Is " + i + " even?";
const expect = (i) => (i % 2 === 0 ? "Yes" : "No");
const safe = async (apps, sql) => {
  assert.ok(apps.every((p) => p.exitCode === null));
  const health = await fetch(address + "/healthz", {
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(await health.text(), "ok");
  await sql`select 1`;
};
await withLocalStack(count, async ({ apps, sql }) => {
  const { runImporter } = await import("../src/lib/db/imports.ts");
  const ctrl = new AbortController();
  const importer = runImporter(drizzle(sql), ctrl.signal);
  try {
    const header = await formFields("/datasets/new", "file", cookie(1));
    const connections = Array.from({ length: 10 }, () => connect(address));
    const failures = [];
    for (const p of connections) p.on("error", (e) => failures.push(e.code));
    try {
      await Promise.all(connections.map((p) => once(p, "remoteSettings")));
      function formBody(marker, k) {
        const csv =
          "input,expected\r\n" +
          Array.from(
            { length: n },
            (_, i) => record(k, i) + "," + expect(i) + "\r\n",
          ).join("");
        return Buffer.from(
          header + field("name", marker + k) + field("file", csv, true) + end,
        );
      }
      async function wave(size) {
        const sockets = connections;
        const finished = [];
        const marker = "Wave" + size + "-";
        const bodies = Array.from({ length: size }, (_, i) =>
          formBody(marker, i + 1),
        );
        const t = performance.now();
        const inflight = bodies.map(async (body, idx) => {
          const k = idx + 1;
          const res = await send(
            sockets[idx % 10],
            "/datasets/new",
            cookie(k),
            body,
          );
          const path = res.meta.location;
          const id = path?.split("/").at(-1);
          const code =
            res.failure ??
            (busy(res)
              ? "busy"
              : res.status === 303 && /^d-[a-f0-9-]{36}$/.test(id)
                ? "ok"
                : "http" + res.status);
          finished.push({ code, ms: res.ms, id, k, path });
        });
        const releaseMs = Math.round(performance.now() - t);
        await Promise.all(inflight);
        const ok = finished.filter((f) => f.code === "ok");
        console.log(
          JSON.stringify({
            phase: "uploads",
            size,
            releaseMs,
            n,
            bodyBytes: bodies[size - 1].length,
            elapsedMs: Math.round(performance.now() - t),
            metrics: summary(finished),
            freeMiB: Math.round(freemem() / 1048576),
            transport: failures.length,
          }),
        );
        await sleep(1200);
        await safe(apps, sql);
        // Read immediately and again after indexing. A large import can outlive
        // the proxy's idle HTTP/2 connection, so open each read like a fresh visit.
        async function checkPreview() {
          for (const r of [ok[0], ok.at(-2), ok.at(-1)]) {
            const visit = (user) =>
              fetch(address + r.path + "?page=41", {
                headers: { cookie: cookie(user) },
                redirect: "error",
              });
            const owner = await visit(r.k);
            assert.equal(owner.status, 200);
            assert.ok((await owner.text()).includes(record(r.k, n - 1)));
            const other = await visit((r.k % count) + 1);
            assert.equal(other.status, 404);
            assert.ok(!(await other.text()).includes(record(r.k, n - 1)));
          }
        }
        assert.equal(ok.length, size);
        await checkPreview();
        const deadline = performance.now() + 180000;
        while (
          (
            await sql`select 1 from datasets where pending_cases is not null limit 1`
          ).length
        ) {
          assert.ok(
            performance.now() < deadline,
            "Import backlog did not drain",
          );
          await sleep(150);
        }
        console.log({
          size,
          fullyImportedMs: Math.round(performance.now() - t),
        });
        const totals =
          await sql`select d.id,d.name,d.owner_id,count(*)::int as rows,count(distinct c.position)::int as positions, bool_and(c.position between 0 and 2000 and c.input = 'U'||substring(d.owner_id from 6)||' Is '||c.position||' even?' and c.expected=case when c.position%2=0 then 'Yes' else 'No' end) as valid from datasets d join cases c on c.dataset_id=d.id where starts_with(d.name,${marker}) group by d.id`;
        const byId = new Map(totals.map((v) => [v.id, v]));
        const missing = ok.filter((v) => !byId.has(v.id)).length;
        const nodup = new Set(ok.map((v) => v.id)).size === ok.length;
        const allCorrect = totals.every(
          (d) => d.valid && d.rows === n && d.positions === n,
        );
        const allOwned = ok.every(
          (v) =>
            byId.get(v.id)?.owner_id === "user-" + v.k &&
            byId.get(v.id)?.name === marker + v.k,
        );
        console.log(
          JSON.stringify({
            phase: "dbAudit",
            count: totals.length,
            rows: totals.reduce((sum, x) => sum + x.rows, 0),
            missing,
            unique: nodup,
            allCorrect,
            allOwned,
          }),
        );
        assert.ok(allCorrect && allOwned && nodup && !missing);
        assert.equal(totals.length, size);
        await checkPreview();
        console.log(
          "Verified private last-page previews before and after import drain.",
        );
        return ok;
      }
      const warm = await wave(100);
      assert.equal(warm.length, 100);
      // Allow the warm-up allocations to be collected before the main wave.
      const reserve = (256 + count) * 1048576;
      for (let i = 0; i < 10 && freemem() < reserve; i++) await sleep(1000);
      if (freemem() < reserve) throw Error("Low memory after warmup");
      const items = await wave(count);
      assert.equal(items.length, count);
      console.log("Warm-up and full waves audited separately");
      const conn = drizzle(sql);
      const now = new Date().toISOString();
      const t = performance.now();
      const allowed = await Promise.all(
        items.map(async ({ k, id }) => {
          const owner = "user-" + k;
          const check = await runInputs(owner, id, conn, ["Yes", "No"]);
          assert.equal(check.total, n);
          assert.ok(!check.incompatible && !check.missing);
          const err = await admitRun(
            owner,
            {
              id: "exam-" + k,
              datasetId: id,
              model: decisionModel,
              createdAt: now,
              mode: "large",
              status: "running",
              grader: "exact",
              prompt: JSON.stringify({
                type: "noul",
                prompt: "{{input}}",
                context: "",
              }),
              results: [],
            },
            conn,
            { role: "member" },
          );
          if (err !== null) assert.match(err, /cases|left today/);
          return err === null;
        }),
      );
      const accepted = allowed.filter(Boolean).length;
      const [reservations] =
        await sql`select sum(used) filter(where key like 'run:%')::int as runs, sum(used) filter(where key like 'cases:%')::int as cases from usage_limits`;
      console.log(
        JSON.stringify({
          phase: "admission",
          submitted: items.length,
          accepted,
          limited: items.length - accepted,
          elapsedMs: Math.round(performance.now() - t),
          reservations,
        }),
      );
      assert.equal(accepted, Math.min(items.length, 9));
      assert.equal(reservations.runs, accepted);
      assert.equal(reservations.cases, accepted * n);
      process.env.GEMINI_API_KEY = "simulated-only";
      process.env.GEMINI_DECISION_CALLS_PER_MINUTE = "60000";
      let calls = 0;
      const saveFetch = globalThis.fetch;
      try {
        globalThis.fetch = async (url, init) => {
          assert.equal(
            String(url),
            "https://generativelanguage.googleapis.com/v1beta/decisions",
          );
          const body = JSON.parse(init.body);
          calls++;
          const answers = Object.fromEntries(
            Object.entries(body.questions).map(([id, q]) => {
              const i = Number(q.instructions.match(/Is (\d+) even\?/)[1]);
              return [id, { type: "noul", noul: i % 2 === 0 ? 0.99 : 0.01 }];
            }),
          );
          return Response.json({ answers });
        };
        let loops = 0;
        while (loops < accepted * 3) {
          assert.ok(await step(conn, undefined, 2));
          loops++;
        }
      } finally {
        globalThis.fetch = saveFetch;
      }
      const [out] =
        await sql`select count(*)::int as results, count(distinct r.id)::int as completed, bool_and(r.owner_id=d.owner_id and r.dataset_id=c.dataset_id and s.passed and s.output=c.expected and s.error is null) as correct from runs r join results s on s.run_id=r.id join cases c on c.id=s.case_id join datasets d on d.id=c.dataset_id where r.id like 'exam-%' and r.status='large:completed'`;
      console.log(JSON.stringify({ phase: "worker", calls, ...out }));
      assert.equal(out.completed, accepted);
      assert.equal(out.results, n * accepted);
      assert.equal(out.correct, true);
      await safe(apps, sql);
      console.log("Recovery verified");
    } finally {
      connections.forEach((p) => p.destroy());
    }
  } finally {
    ctrl.abort();
    await importer;
  }
});
