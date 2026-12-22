// The CI/CD API through the proxy and two web processes, with the local
// database and the Auth stand-in. No worker runs, so the test finishes
// runs itself, as the worker would. Then it runs the GitHub workflow script
// with bash and curl against the same stack. Nothing leaves this computer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { address, withLocalStack } from "./local-stack.mjs";
import { API_RPM, RUN_ID, workflowScript } from "../src/lib/ci.ts";

// A token made the way the CI/CD page makes one.
async function token(sql, owner, name) {
  const value = "wbk_" + randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(value).digest("hex");
  await sql`insert into api_tokens(id, owner_id, name, token_hash, hint)
    values (${randomUUID()}, ${owner}, ${name}, ${hash}, ${value.slice(-4)})`;
  return value;
}

async function call(path, { auth, method = "GET", body, headers = {} } = {}) {
  const res = await fetch(address + path, {
    method,
    redirect: "manual",
    headers: {
      ...(auth ? { authorization: "Bearer " + auth } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body:
      body === undefined || typeof body === "string"
        ? body
        : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

// What the worker leaves behind: one result per row, the first `pass`
// rows passed, the last `errors` rows failed with a request error.
async function finish(sql, run, pass, errors = 0) {
  await sql`insert into results(id, run_id, case_id, output, passed, error, latency_ms, tokens_in, tokens_out)
    select ${run}::text || ':' || c.id, ${run}::text, c.id, 'answer',
      c.n <= ${pass}::int and c.n <= c.total - ${errors}::int,
      case when c.n > c.total - ${errors}::int then 'HTTP 500' end, 100, 5, 5
    from (select id, row_number() over (order by position) as n, count(*) over () as total
      from cases where dataset_id = (select dataset_id from runs where id = ${run}::text)) c`;
  await sql`update runs set status = 'completed' where id = ${run}`;
}

// A deleted or remade dataset or chatbot gets a new ID. The answer says how
// to fix the workflow file.
const datasetGone =
  /^Dataset not found\. If you deleted it or uploaded it again, copy a new workflow file from the CI\/CD page\.$/;
const connectionGone =
  /^Connection not found\. If you deleted it or made it again, copy a new workflow file from the CI\/CD page\.$/;
// GitHub shows these lines in the run's Annotations box.
const annotation = (text) =>
  new RegExp("^::error title=WorkBench::" + text, "m");

const bashPath =
  process.env.BASH_BIN ||
  ["C:/Program Files/Git/bin/bash.exe", "/usr/bin/bash", "/bin/bash"].find(
    existsSync,
  );

// Runs the workflow's script as GitHub would, checking every second
// instead of every 20 seconds.
function workflow(dir, vars) {
  const script = workflowScript.join("\n").replace("sleep 20", "sleep 1");
  writeFileSync(join(dir, "workbench.sh"), script + "\n");
  const child = spawn(bashPath, ["workbench.sh"], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      WORKBENCH_URL: address,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      ...vars,
    },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  return new Promise((resolve) =>
    child.on("exit", (code) => resolve({ code, output })),
  );
}

async function runLabelled(sql, label) {
  for (let i = 0; i < 100; i++) {
    const [row] =
      await sql`select id from runs where settings->>'label' = ${label}`;
    if (row) return row.id;
    await wait(100);
  }
  throw Error("The workflow didn't start a run");
}

await withLocalStack(
  4,
  async ({ sql, auth }) => {
    const bot = randomUUID();
    await sql`insert into connections(id, owner_id, name, format, url, settings, rpm, timeout_ms)
      values (${bot}, 'user-1', 'Support bot', 'openai',
        'https://chatbot.example/v1/chat/completions', ${'{"model":"m"}'}::text::jsonb, 30, 30000)`;
    const one = await token(sql, "user-1", "GitHub");
    const start = (body, headers) =>
      call("/api/v1/runs", { auth: one, method: "POST", body, headers });

    // Who may call.
    let res = await call("/api/v1/runs", { method: "POST", body: {} });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /^Bearer /);
    assert.match(res.json.error, /Authorization: Bearer/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    for (const bad of ["wbk_" + "x".repeat(43), "not-a-token", one + "x"]) {
      res = await call("/api/v1/runs/r-1", { auth: bad });
      assert.equal(res.status, 401, bad);
    }
    // A session cookie isn't a token.
    res = await call("/api/v1/runs", {
      method: "POST",
      body: {},
      headers: { cookie: "ew-session=fixture-1" },
    });
    assert.equal(res.status, 401);
    // No CORS: other sites' pages can't read replies.
    assert.equal(res.headers.get("access-control-allow-origin"), null);

    // Start a run, then retry it.
    const body = { dataset: "d-1", connection: bot, label: "abc1234" };
    res = await start(body, { "idempotency-key": "gh-1-1" });
    assert.equal(res.status, 201, res.text);
    const id = res.json.id;
    assert.match(id, RUN_ID);
    assert.equal(res.json.url, address + "/runs/" + id);
    assert.equal(res.json.replayed, false);
    assert.equal(res.headers.get("location"), "/api/v1/runs/" + id);
    res = await start(body, { "idempotency-key": "gh-1-1" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
      id,
      url: address + "/runs/" + id,
      replayed: true,
    });
    const [saved] =
      await sql`select status, prompt, grader, settings, owner_id from runs where id = ${id}`;
    assert.equal(saved.status, "chatbot:queued");
    assert.equal(saved.prompt, "{{input}}");
    assert.equal(saved.grader, "contains");
    assert.equal(saved.owner_id, "user-1");
    assert.equal(saved.settings.label, "abc1234");
    assert.equal(saved.settings.connection.id, bot);
    // Without a key every request is a new run.
    res = await start({ dataset: "d-1", connection: bot });
    assert.equal(res.status, 201);
    assert.notEqual(res.json.id, id);

    // Every mistake gets a reason.
    for (const [request, status, message] of [
      ["{", 400, /^Send a JSON object/],
      ["[]", 400, /^Send a JSON object/],
      ["null", 400, /^Send a JSON object/],
      [{ ...body, extra: 1 }, 400, /^Unknown field extra\./],
      [{ connection: bot }, 400, /^dataset must be/],
      [{ dataset: "d-1", connection: "nope" }, 400, /^connection must be/],
      [{ ...body, label: "x".repeat(41) }, 400, /^label must be/],
      [{ ...body, label: "bad\u202elabel" }, 400, /^label must be/],
      [{ ...body, prompt: "" }, 400, /^prompt must be/],
      [{ ...body, prompt: "Hi\u0000{{input}}" }, 400, /^prompt must be/],
      [{ ...body, prompt: "No placeholder" }, 400, /exactly one \{\{input\}\}/],
      [{ ...body, grader: "fuzzy" }, 400, /^grader must be/],
      [{ ...body, dataset: "d-2" }, 404, datasetGone],
      [{ ...body, dataset: "d-missing" }, 404, datasetGone],
      [{ ...body, connection: randomUUID() }, 404, connectionGone],
      [{ ...body, prompt: "x".repeat(17000) }, 413, /over 16 KB/],
    ]) {
      res = await start(request);
      assert.equal(res.status, status, JSON.stringify(request).slice(0, 80));
      assert.match(res.json.error, message);
    }
    res = await start(body, { "idempotency-key": "has space" });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /^Idempotency-Key/);
    // Nothing else was saved.
    const [{ count: started }] =
      await sql`select count(*)::int from runs where owner_id = 'user-1' and model like 'chatbot:%'`;
    assert.equal(started, 2);

    // Progress, then the check while the run waits.
    res = await call("/api/v1/runs/" + id, { auth: one });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
      id,
      label: "abc1234",
      status: "queued",
      dataset: "d-1",
      total: 20,
      done: 0,
      passed: 0,
      failed: 0,
      errors: 0,
      passRate: null,
      url: address + "/runs/" + id,
    });
    const check = (run, query = "") =>
      call(`/api/v1/runs/${run}/check${query}`, { auth: one });
    res = await check(id, "?min_pass_rate=80");
    assert.equal(res.status, 202);
    assert.equal(res.text, "Queued: 0 of 20 rows done.\n");
    assert.equal(res.headers.get("retry-after"), "20");
    assert.match(res.headers.get("content-type"), /^text\/plain/);
    for (const [query, status, text] of [
      [
        "?min_pass_rate=abc",
        400,
        "min_pass_rate must be a number from 0 to 100.\n",
      ],
      [
        "?min_pass_rate=101",
        400,
        "min_pass_rate must be a number from 0 to 100.\n",
      ],
      ["?baseline=r-1", 400, "baseline must be a run ID, like r-1a2b3c4d-….\n"],
      [
        `?baseline=${id}`,
        400,
        "Choose a baseline other than the run being checked.\n",
      ],
      [
        "?baseline=r-00000000-0000-4000-8000-000000000000",
        404,
        "Baseline run not found.\n",
      ],
    ]) {
      res = await check(id, query);
      assert.equal(res.status, status, query);
      assert.equal(res.text, text);
    }
    for (const missing of [
      "r-1",
      "r-d-2-1",
      "r-00000000-0000-4000-8000-000000000000",
    ]) {
      assert.equal(
        (await call("/api/v1/runs/" + missing, { auth: one })).status,
        404,
      );
      assert.equal((await check(missing)).status, 404);
    }

    // A baseline run, finished with every answer right.
    res = await start(
      { ...body, label: "v1" },
      { "idempotency-key": "gh-0-1" },
    );
    const before = res.json.id;
    res = await check(id, "?baseline=" + before);
    assert.equal(res.status, 400);
    assert.equal(
      res.text,
      "The baseline run isn't complete. Choose a completed run.\n",
    );
    await finish(sql, before, 20);

    // The run finishes: 17 of 20 right.
    await finish(sql, id, 17);
    res = await check(id, "?min_pass_rate=80");
    assert.equal(res.status, 200);
    assert.equal(
      res.text,
      `Passed: abc1234 on Private set [1]\nPass rate 85% (17 of 20 rows), minimum 80%.\n${address}/runs/${id}\n`,
    );
    res = await check(id, "?min_pass_rate=90");
    assert.equal(res.status, 422);
    assert.match(res.text, /is below the minimum of 90%\./);
    res = await check(id, "?min_pass_rate=85&baseline=" + before);
    assert.equal(res.status, 422);
    assert.equal(
      res.text,
      `Failed: abc1234 on Private set [1]\n3 answers that passed in v1 fail in this run.\nPass rate 85% (17 of 20 rows), minimum 85%.\n${address}/runs/${id}\n`,
    );
    res = await check(before, "?min_pass_rate=100");
    assert.equal(res.status, 200);
    res = await call("/api/v1/runs/" + id, { auth: one });
    assert.equal(res.json.status, "completed");
    assert.equal(res.json.done, 20);
    assert.equal(res.json.passed, 17);
    assert.equal(res.json.failed, 3);
    assert.equal(res.json.passRate, 85);

    // Read-only and paused accounts. Each server keeps an account's role
    // for a minute, so set the roles before the accounts' first requests.
    auth.find("user-2@example.invalid").workbench = { role: "viewer" };
    auth.find("user-3@example.invalid").workbench = { role: "disabled" };
    // Another account's token sees nothing of user 1.
    const two = await token(sql, "user-2", "Theirs");
    assert.equal((await call("/api/v1/runs/" + id, { auth: two })).status, 404);
    res = await call("/api/v1/runs", {
      auth: two,
      method: "POST",
      body: { dataset: "d-2", connection: randomUUID() },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, "This account cannot start runs.");
    const three = await token(sql, "user-3", "Paused");
    res = await call("/api/v1/runs/" + id, { auth: three });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, "This account is paused.");

    // A deleted token stops at once.
    const spare = await token(sql, "user-1", "Spare");
    assert.equal(
      (await call("/api/v1/runs/" + id, { auth: spare })).status,
      200,
    );
    await sql`delete from api_tokens where name = 'Spare'`;
    assert.equal(
      (await call("/api/v1/runs/" + id, { auth: spare })).status,
      401,
    );
    const [used] =
      await sql`select last_used_at is not null as used from api_tokens where name = 'GitHub'`;
    assert.equal(used.used, true);

    // At most API_RPM requests a minute per account, then a wait.
    const four = await token(sql, "user-4", "Busy");
    if (new Date().getSeconds() > 45)
      await wait((61 - new Date().getSeconds()) * 1000);
    const codes = [];
    let retry = null;
    for (let i = 0; i < API_RPM + 5; i++) {
      res = await call("/api/v1/runs/r-00000000-0000-4000-8000-000000000000", {
        auth: four,
      });
      codes.push(res.status);
      if (res.status === 429) retry = Number(res.headers.get("retry-after"));
    }
    assert.deepEqual(codes, [
      ...Array(API_RPM).fill(404),
      ...Array(5).fill(429),
    ]);
    assert.ok(retry >= 1 && retry <= 60, String(retry));
    console.log("API checks passed");

    if (!bashPath) {
      console.log("bash not found: the workflow script check was skipped");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "workbench-ci-"));
    try {
      const sha = "0123456789abcdef0123456789abcdef01234567";
      const base = {
        WORKBENCH_TOKEN: one,
        DATASET: "d-1",
        CONNECTION: bot,
        MIN_PASS_RATE: "80",
        BASELINE: "",
        LABEL: sha,
        GITHUB_RUN_ID: "101",
      };
      // A pull request whose chatbot passes.
      let running = workflow(dir, base);
      const first = await runLabelled(sql, "0123456");
      await wait(1500);
      await finish(sql, first, 18);
      let done = await running;
      assert.equal(done.code, 0, done.output);
      assert.match(done.output, new RegExp("Started run " + first));
      assert.match(done.output, /Queued: 0 of 20 rows done\./);
      assert.match(done.output, /Passed: 0123456 on Private set \[1\]/);
      assert.match(
        readFileSync(join(dir, "summary.md"), "utf8"),
        /Pass rate 90%/,
      );
      // A re-sent start with the same key finds the same finished run.
      done = await workflow(dir, base);
      assert.equal(done.code, 0, done.output);
      assert.match(done.output, new RegExp("Started run " + first));
      // One that falls below the minimum and breaks answers.
      running = workflow(dir, {
        ...base,
        MIN_PASS_RATE: "95",
        BASELINE: before,
        LABEL: "fedcba9876543210",
        GITHUB_RUN_ID: "102",
      });
      const second = await runLabelled(sql, "fedcba9");
      await finish(sql, second, 15, 1);
      done = await running;
      assert.equal(done.code, 1, done.output);
      assert.match(done.output, /Failed: fedcba9 on Private set \[1\]/);
      assert.match(done.output, /is below the minimum of 95%/);
      assert.match(
        done.output,
        /4 answers that passed in v1 fail in this run\./,
      );
      assert.match(
        done.output,
        /1 answer that passed in v1 got a request error/,
      );
      assert.match(
        done.output,
        annotation(
          "Failed: fedcba9 on Private set \\[1\\]%0APass rate 75%25 \\(15 of 20 rows\\) is below the minimum of 95%25\\.%0A",
        ),
      );
      assert.match(
        readFileSync(join(dir, "summary.md"), "utf8"),
        /Failed: fedcba9 on Private set \[1\]\nPass rate 75%/,
      );
      // A start that's refused stops at once with the reason.
      done = await workflow(dir, {
        ...base,
        CONNECTION: randomUUID(),
        GITHUB_RUN_ID: "103",
      });
      assert.equal(done.code, 1, done.output);
      assert.match(
        done.output,
        annotation(
          "Could not start the run \\(HTTP 404\\)\\. Connection not found\\. If you deleted it or made it again, copy a new workflow file from the CI/CD page\\.$",
        ),
      );
      assert.match(
        readFileSync(join(dir, "summary.md"), "utf8"),
        /Could not start the run \(HTTP 404\)\. Connection not found\./,
      );
      done = await workflow(dir, {
        ...base,
        WORKBENCH_TOKEN: "wbk_wrong",
        GITHUB_RUN_ID: "104",
      });
      assert.equal(done.code, 1, done.output);
      assert.match(
        done.output,
        annotation(
          "Could not start the run \\(HTTP 401\\)\\. This access token isn't valid\\. Make a new one on the CI/CD page\\.$",
        ),
      );
      // An address that answers with a web page, not WorkBench's API. The
      // log shows the start of the page, to help find the right address.
      done = await workflow(dir, {
        ...base,
        WORKBENCH_URL: address + "/not-workbench",
        GITHUB_RUN_ID: "105",
      });
      assert.equal(done.code, 1, done.output);
      assert.match(done.output, /<html|<!DOCTYPE/i);
      assert.match(
        done.output,
        annotation(
          "Could not start the run \\(HTTP 404\\)\\. Check that WORKBENCH_URL is the address shown on the CI/CD page\\.$",
        ),
      );
      // An address where nothing answers. The web page saved by the last
      // job is gone, so it can't be shown as this job's reason.
      done = await workflow(dir, {
        ...base,
        WORKBENCH_URL: "http://127.0.0.1:9",
        GITHUB_RUN_ID: "106",
      });
      assert.equal(done.code, 1, done.output);
      assert.doesNotMatch(done.output, /<html|<!DOCTYPE/i);
      assert.match(
        done.output,
        annotation(
          "Could not start the run \\(HTTP 000\\)\\. Check that WORKBENCH_URL is the address shown on the CI/CD page\\.$",
        ),
      );
      console.log("Workflow script checks passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { forwarding: true },
);

// Without the Supabase secret key, tokens can't be checked: the API says so.
await withLocalStack(1, async ({ sql }) => {
  const one = await token(sql, "user-1", "GitHub");
  const res = await call(
    "/api/v1/runs/r-00000000-0000-4000-8000-000000000000",
    {
      auth: one,
    },
  );
  assert.equal(res.status, 503);
  assert.match(res.json.error, /isn't set up for access tokens/);
  console.log("Missing secret key check passed");
});
