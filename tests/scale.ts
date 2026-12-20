import assert from "node:assert/strict";
import { fixture } from "./database";
import { workspace } from "../src/lib/db/store";
async function main() {
  const { pg, conn } = await fixture();
  try {
    await pg.exec(`
 insert into datasets(id,owner_id,name) select 'd-'||n,'user-'||n,'Set '||n from generate_series(1,1000)n;
 insert into cases(id,dataset_id,input,position) select id||'-'||c,id,'Question '||c,c from datasets cross join generate_series(1,20)c;
 insert into runs(id,dataset_id,owner_id,model,grader,prompt,status) select 'r-'||id||'-'||i,id,owner_id,'mock','exact','{{input}}','completed' from datasets cross join generate_series(1,2)i;
 insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out) select r.id||c.id,r.id,c.id,'demo',true,100,10,5 from runs r join cases c on c.dataset_id=r.dataset_id;
 analyze;`);
    const times: number[] = [];
    for (let i = 1; i <= 1000; i++) {
      const start = performance.now();
      const view = await workspace("user-" + i, { section: "", page: 1 }, conn);
      times.push(performance.now() - start);
      assert.deepEqual(
        view.ds.map((d) => d.id),
        ["d-" + i, "support"],
      );
      assert.equal(view.runs.length, 5);
      for (const r of view.runs.slice(0, 2)) {
        assert.equal(r.datasetId, "d-" + i);
        assert.equal(r.totals?.completed, 20);
        assert.equal(r.totals?.passed, 20);
        assert.equal(r.results.length, 0);
      }
    }
    times.sort((a, b) => a - b);
    console.log(
      "Embedded Postgres, 1000 sequential owner views, 2000 runs, 40000 results. p95 ms",
      times[949].toFixed(2),
    );
  } finally {
    await pg.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
