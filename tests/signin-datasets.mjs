// Local-only HTTP tests of the production Next.js sign-in and dataset forms.
// Never accepts a remote URL, credentials or a connection string.
import assert from "node:assert/strict";
import { connect } from "node:http2";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { address, fixturePassword, withLocalStack } from "./local-stack.mjs";

const count = process.argv.includes("--smoke")
  ? 20
  : process.argv.includes("--headroom")
    ? 10000
    : 1000;
const boundary = "----WorkbenchLocalForm0001";
const cellCount = 50;
const who = (n) => "user-" + n + "@example.invalid";
const cookie = (n) => "ew-session=fixture-" + n;
const datasetName = (tag, n) => tag + " [" + n + "]";

function field(name, value, file = false) {
  const suffix = file ? '; filename="data.csv"\r\nContent-Type: text/csv' : "";
  return (
    "--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="' +
    name +
    '"' +
    suffix +
    "\r\n\r\n" +
    value +
    "\r\n"
  );
}
const end = "--" + boundary + "--\r\n";

// Use the same public form fields a browser receives on the sign-in and upload pages.
async function formFields(path, selector, session) {
  const res = await fetch(address + path, {
    redirect: "error",
    headers: session ? { cookie: session } : {},
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  const form = text
    .match(/<form\b[\s\S]*?<\/form>/g)
    ?.find((form) => form.includes('name="' + selector + '"'));
  assert.ok(form, "Form missing on " + path);
  const hidden = form.match(/<input [^>]*type="hidden"[^>]*>/g) ?? [];
  assert.ok(hidden.length, "Missing form fields on " + path);
  return hidden
    .map((tag) => {
      const key = tag.match(/ name="([^"]+)"/)[1];
      const value = tag.match(/ value="([^"]*)"/)?.[1] ?? "";
      return field(
        key,
        value
          .replaceAll("&quot;", '"')
          .replaceAll("&#x27;", "'")
          .replaceAll("&amp;", "&"),
      );
    })
    .join("");
}

function send(session, path, sessionCookie, body) {
  const started = performance.now();
  return new Promise((resolve) => {
    const headers = { ":path": path };
    if (sessionCookie) headers.cookie = sessionCookie;
    if (body)
      Object.assign(headers, {
        ":method": "POST",
        origin: address,
        "content-type": "multipart/form-data; boundary=" + boundary,
        "content-length": Buffer.byteLength(body),
      });
    let meta = {},
      html = "";
    const done = (failure) =>
      resolve({
        status: meta[":status"],
        meta,
        html,
        failure,
        ms: performance.now() - started,
      });
    if (session.closed || session.destroyed) return done("transport");
    const req = session.request(headers);
    req.setEncoding("utf8");
    req.setTimeout(90000, () => {
      done("timeout");
      req.close();
    });
    req.on("response", (h) => (meta = h));
    req.on("data", (chunk) => (html += chunk));
    req.on("error", () => done("transport"));
    req.on("end", () => done());
    req.on("close", () => done("closed"));
    req.end(body);
  });
}

function busy({ status, meta, html, failure }) {
  return (
    !failure &&
    status === 503 &&
    meta["retry-after"] === "5" &&
    html.includes("Temporarily busy")
  );
}

function summary(records) {
  const counts = { ok: 0, busy: 0 };
  const times = [];
  for (const { code, ms } of records) {
    counts[code] = (counts[code] || 0) + 1;
    if (code === "ok") times.push(ms);
  }
  times.sort((a, b) => a - b);
  const pct = (p) =>
    times.length ? Math.round(times[Math.ceil(p * times.length) - 1]) : null;
  return {
    sent: records.length,
    ...counts,
    successP50ms: pct(0.5),
    successP95ms: pct(0.95),
    successMaxMs: pct(1),
  };
}

// Reconcile acknowledged IDs against committed records. A failed response
// can still be a committed write, so never replay a timed-out submission.
async function audit(sql, tag, accepted) {
  const rows = await sql`
   select d.id, d.owner_id, d.name, count(c.id)::int as cases,
     count(distinct c.position)::int as positions,
     bool_and(c.position between 0 and ${cellCount - 1}::int and
       c.input = d.name || ' row ' || c.position and
       c.expected = 'answer ' || c.position) as intact
   from datasets d left join cases c on c.dataset_id=d.id
   where starts_with(d.name,${tag + " ["})
   group by d.id`;
  const saved = new Set(rows.map((d) => d.id));
  const bad = rows.filter(
    (d) =>
      d.name !== datasetName(tag, Number(d.owner_id.slice(5))) ||
      d.cases !== cellCount ||
      d.positions !== cellCount ||
      !d.intact,
  ).length;
  const unknown = rows.filter((d) => !accepted.has(d.id)).length;
  const mismatch = rows.filter(
    (d) => accepted.has(d.id) && d.owner_id !== "user-" + accepted.get(d.id),
  ).length;
  return {
    datasets: rows.length,
    cases: rows.reduce((s, d) => s + d.cases, 0),
    missing: [...accepted.keys()].filter((id) => !saved.has(id)).length,
    unacknowledged: unknown,
    wrongOwner: mismatch,
    malformed: bad,
    duplicates: rows.length - new Set(rows.map((d) => d.owner_id)).size,
  };
}

await withLocalStack(count, async ({ a, b, dispatch, sql }) => {
  const loginForm = await formFields("/", "email");
  const uploadForm = await formFields("/datasets/new", "file", cookie(1));
  function signIn(n) {
    return (
      loginForm +
      field("email", who(n)) +
      field("password", fixturePassword(n)) +
      field("mode", "login") +
      end
    );
  }
  function upload(tag, n) {
    const label = datasetName(tag, n);
    const lines = Array.from(
      { length: cellCount },
      (_, j) => label + " row " + j + ",answer " + j + "\r\n",
    );
    return (
      uploadForm +
      field("name", label) +
      field("file", "input,expected\r\n" + lines.join(""), true) +
      end
    );
  }
  const peers = Array.from({ length: Math.ceil(count / 100) }, () =>
    connect(address),
  );
  const peerErrors = [];
  for (const peer of peers) peer.on("error", (e) => peerErrors.push(e.code));
  try {
    await Promise.all(peers.map((peer) => once(peer, "remoteSettings")));
    assert.ok(
      peers.every((peer) => peer.remoteSettings.maxConcurrentStreams >= 100),
    );
    let rejected = 0;
    async function wave(tag, size, mode) {
      const journey = mode === "journey";
      const mixed = mode === "mixed";
      const stats = {},
        accepted = new Map(),
        finished = [];
      let duplicateAcks = 0;
      const track = (stage, response, expected, valid) => {
        const { status, ms, failure } = response;
        const code =
          failure ??
          (busy(response)
            ? "busy"
            : status !== expected
              ? "HTTP-" + status
              : valid
                ? "ok"
                : "invalid");
        (stats[stage] ??= []).push({ code, ms });
        return code === "ok";
      };
      // Build the first set of forms before timing the simultaneous release.
      const plan = Array.from({ length: size }, (_, i) => {
        const n = i + 1;
        const login = journey || (mixed && i % 2 === 0);
        const read = !journey && i % (mixed ? 4 : 2) === 1;
        return {
          n,
          login,
          read,
          body: login ? signIn(n) : read ? null : upload(tag, n),
        };
      });
      async function user({ n, login, read, body }, idx) {
        // Interleave every operation type on each HTTP/2 connection.
        const peer = peers[Math.floor(idx / 100)];
        const started = performance.now();
        let session = cookie(n);
        if (login) {
          const response = await send(peer, "/", null, body);
          const header = response.meta["set-cookie"]?.find((x) =>
            x.startsWith("ew-session="),
          );
          const token = header?.split(";")[0];
          if (
            !track(
              "signIn",
              response,
              303,
              response.meta.location === "/" &&
                token === cookie(n) &&
                /; HttpOnly/i.test(header),
            )
          )
            return;
          session = token;
          if (!journey) return;
        }
        if (read) {
          const res = await send(peer, "/datasets/d-" + n, session);
          const markers = res.html.match(/Private set \[\d+\]/g) ?? [];
          track(
            "read",
            res,
            200,
            res.html.includes(who(n)) &&
              markers.length > 0 &&
              markers.every((text) => text === datasetName("Private set", n)) &&
              res.html.includes("Question 20"),
          );
          return;
        }
        const res = await send(
          peer,
          "/datasets/new",
          session,
          login ? upload(tag, n) : body,
        );
        const path = res.meta.location;
        if (
          !track("upload", res, 303, /^\/datasets\/d-[a-f0-9-]{36}$/.test(path))
        )
          return;
        const id = path.slice("/datasets/".length);
        if (accepted.has(id)) duplicateAcks++;
        accepted.set(id, n);
        if (!journey) return;
        const detail = await send(peer, path, session);
        const label = datasetName(tag, n);
        const markers = detail.html.match(/\[\d+\] row \d+/g) ?? [];
        const valid =
          detail.html.includes(who(n)) &&
          detail.html.includes(label) &&
          new Set(markers).size === cellCount &&
          markers.every((v) => v.startsWith("[" + n + "] row "));
        if (track("readBack", detail, 200, valid))
          finished.push({ code: "ok", ms: performance.now() - started });
      }
      dispatch.fill(0);
      const start = performance.now();
      const jobs = plan.map(user);
      const releaseMs = Math.round(performance.now() - start);
      await Promise.all(jobs);
      const ended = performance.now();
      const elapsedMs = Math.round(ended - start);
      const distribution = [...dispatch];
      const storage = await audit(sql, tag, accepted);
      const metrics = Object.fromEntries(
        Object.entries(stats).map(([name, list]) => [name, summary(list)]),
      );
      console.log(
        JSON.stringify({
          tag,
          size,
          releaseMs,
          elapsedMs,
          metrics,
          authCalls: distribution,
          ...(!journey
            ? {}
            : {
                completed: finished.length,
                completionP95ms: summary(finished).successP95ms,
              }),
          storage,
          duplicateAcks,
          sessionErrors: peerErrors.length,
        }),
      );
      assert.equal(peerErrors.length, 0);
      for (const list of Object.values(stats))
        assert.ok(
          list.every((v) => v.code === "ok" || v.code === "busy"),
          "Unexpected HTTP or response validation failure on " + tag,
        );
      assert.equal(
        storage.missing +
          storage.unacknowledged +
          storage.wrongOwner +
          storage.malformed +
          storage.duplicates +
          duplicateAcks,
        0,
      );
      assert.equal(storage.datasets, metrics.upload?.ok ?? 0);
      if (journey) {
        assert.equal(metrics.signIn.sent, size);
        assert.equal(metrics.upload?.sent ?? 0, metrics.signIn.ok);
        assert.equal(metrics.readBack?.sent ?? 0, metrics.upload?.ok ?? 0);
      } else {
        assert.equal(metrics.signIn?.sent ?? 0, mixed ? size / 2 : 0);
        assert.equal(metrics.read.sent, mixed ? size / 4 : size / 2);
        assert.equal(metrics.upload.sent, metrics.read.sent);
      }
      assert.equal(a.exitCode, null);
      assert.equal(b.exitCode, null);
      if (size === 1) {
        assert.equal(finished.length, 1);
        const [id] = accepted.keys();
        const other = await send(peers[0], "/datasets/" + id, cookie(2));
        assert.ifError(other.failure);
        assert.equal(other.status, 404);
        assert.ok(!other.html.includes(datasetName(tag, 1)));
      } else {
        assert.ok(distribution.every((n) => n > 0));
        assert.ok(metrics.upload?.ok > 0);
        if (journey) assert.ok(finished.length > 0);
        for (const stage of Object.values(metrics)) rejected += stage.busy;
      }
      return ended;
    }
    async function recover(tag, ended) {
      // Only repeat a read-only probe. Never replay a user's upload.
      let busyProbes = 0;
      for (;;) {
        const probe = await send(peers[0], "/healthz");
        if (!busy(probe)) {
          assert.ifError(probe.failure);
          assert.equal(probe.status, 200);
          assert.equal(probe.html, "ok");
          break;
        }
        assert.ok(++busyProbes <= 6, "Proxy still busy after 30 seconds");
        await wait(5000);
      }
      const healthyMs = Math.round(performance.now() - ended);
      await wave(tag, 1, "journey");
      console.log(
        JSON.stringify({
          tag,
          busyProbes,
          healthyMs,
          verifiedMs: Math.round(performance.now() - ended),
        }),
      );
    }
    await wave("Warmup", 1, "journey");
    await recover("RecoveryA", await wave("Journey", count, "journey"));
    await recover("RecoveryB", await wave("Mixed", count, "mixed"));
    await recover("RecoveryC", await wave("Datasets", count, "datasets"));
    console.log(
      "Post-load login, upload, private reads and isolation checks passed.",
    );
    if (count <= 1000)
      assert.equal(rejected, 0, "Busy responses at launch load");
  } finally {
    for (const peer of peers) peer.destroy();
  }
});
