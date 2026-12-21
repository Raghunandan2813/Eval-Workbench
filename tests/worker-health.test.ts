import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./database";
import {
  recordScan,
  workerHealth,
  workerScope,
} from "../src/lib/db/worker-health";
import { GET } from "../src/app/api/worker-health/route";

test("worker monitoring is private and disabled until configured", async () => {
  const check = (token: string) =>
    GET(
      new Request("http://localhost/api/worker-health", {
        headers: { authorization: "Bearer " + token },
      }),
    );
  const valid = "x".repeat(48);
  delete process.env.WORKER_MONITOR_TOKEN;
  assert.equal((await check(valid)).status, 404);
  process.env.WORKER_MONITOR_TOKEN = "short";
  assert.equal((await check("short")).status, 404);
  process.env.WORKER_MONITOR_TOKEN = valid;
  const denied = await check(valid.slice(1) + "z");
  assert.equal(denied.status, 404);
  assert.equal(await denied.text(), "");
  assert.match(denied.headers.get("cache-control")!, /no-store/);
  process.env.WORKER_SCOPE = "typo";
  assert.throws(workerScope);
  const unavailable = await check(valid);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { healthy: false });
  delete process.env.WORKER_MONITOR_TOKEN;
  delete process.env.WORKER_SCOPE;
  assert.equal(workerScope(), "all");
});

test("healthy scans, worker scope, old leases, due work and imports", async (t) => {
  const { pg, conn } = await fixture();
  t.after(() => pg.close());
  const check = () => workerHealth(conn, "all");
  assert.equal((await check()).healthy, false);
  await recordScan(conn, "personal");
  assert.equal((await check()).healthy, false);
  await recordScan(conn, "all");
  assert.ok((await check()).healthy);
  await pg.exec(
    "update usage_limits set used=used-301 where key='health:worker:all'",
  );
  assert.equal((await check()).healthy, false);
  await recordScan(conn, "all");
  await pg.exec(`
    insert into datasets(id,name) values('d','sample');
    insert into runs(id,dataset_id,model,grader,prompt,status,due,lease) values
      ('done','d','m','exact','p','completed', now()-interval '1 day',null),
      ('future','d','m','exact','p','retrying',now()+interval '1 hour',null),
      ('leased','d','m','exact','p','v2:running',now()+interval '1 minute','a');
  `);
  assert.ok((await check()).healthy);
  await pg.exec(
    "update runs set due=now()-interval '6 minutes' where id <> 'done'",
  );
  const blocked = await check();
  assert.equal(blocked.healthy, false);
  assert.equal(blocked.expiredLeases, 1);
  assert.equal(blocked.overdueRuns, 1);
  assert.ok((await workerHealth(conn, "personal")).healthy);
  await pg.exec(
    "update runs set provider_key_id='fixture',status='decision:large:queued' where id='future'",
  );
  assert.equal((await workerHealth(conn, "personal")).overdueRuns, 1);
  await pg.exec("update runs set status='large:completed',lease=null");
  await pg.exec(
    "update datasets set pending_cases='[]', created_at=now()-interval '6 minutes'",
  );
  assert.equal((await check()).overdueImports, 1);
  assert.equal((await check()).healthy, false);
  await pg.exec("update datasets set pending_cases=null");
  assert.ok((await check()).healthy);
});
