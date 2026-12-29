// Disposable loopback Postgres only. Never accepts a database URL.
import { execFileSync } from "node:child_process";
import {
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { randomBytes } from "node:crypto";
import postgres from "postgres";

export async function withPostgres(count, run) {
  const bin =
    process.env.PG_BIN ||
    resolve(
      ".local/tools/pg/node_modules/@embedded-postgres/windows-x64/native/bin",
    );
  const root = resolve(".local");
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, "burst-"));
  const data = join(work, "db");
  const password = randomBytes(24).toString("hex");
  const url = "postgres://fixture:" + password + "@127.0.0.1:55437/postgres";
  const call = (name, args, input) =>
    execFileSync(
      join(bin, name + (process.platform === "win32" ? ".exe" : "")),
      args,
      {
        stdio: name === "pg_ctl" ? "ignore" : "pipe",
        input,
        windowsHide: true,
        encoding: "utf8",
        timeout: 60000,
      },
    );
  let started = false;
  try {
    const pw = join(work, "password");
    writeFileSync(pw, password + "\n", { mode: 0o600 });
    call("initdb", [
      "-D",
      data,
      "-U",
      "fixture",
      "--locale=C",
      "-E",
      "UTF8",
      "--auth=scram-sha-256",
      "--pwfile=" + pw,
    ]);
    call("pg_ctl", [
      "-D",
      data,
      "-w",
      "-l",
      join(work, "server.log"),
      "-o",
      "-h 127.0.0.1 -p 55437 -c shared_buffers=32MB",
      "start",
    ]);
    started = true;
    const sql = postgres(url, { max: 3, connect_timeout: 5 });
    try {
      await sql.unsafe(readFileSync("drizzle/0000_even_mauler.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0001_provider_keys.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0002_dataset_imports.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0003_case_extras.sql", "utf8"));
      await sql.unsafe(
        readFileSync("drizzle/0004_chatbot_connections.sql", "utf8"),
      );
      await sql.unsafe(readFileSync("drizzle/0005_api_tokens.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0006_ai_tests.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0007_tasks.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0008_task_files.sql", "utf8"));
      await sql.unsafe(readFileSync("drizzle/0009_task_reviews.sql", "utf8"));
      await sql`insert into datasets(id,owner_id,name) select 'd-'||n,'user-'||n,'Private set ['||n||']' from generate_series(1,${count}::int)n`;
      await sql`insert into cases(id,dataset_id,input,expected,position) select id||'-'||c,id,'Question '||c,'demo',c from datasets cross join generate_series(1,20)c`;
      await sql`insert into runs(id,dataset_id,owner_id,model,grader,prompt,status) select 'r-'||id||'-'||i,id,owner_id,'mock','exact','{{input}}','completed' from datasets cross join generate_series(1,2)i`;
      await sql`insert into results(id,run_id,case_id,output,passed,latency_ms,tokens_in,tokens_out) select r.id||c.id,r.id,c.id,'demo',true,100,10,5 from runs r join cases c on c.dataset_id=r.dataset_id`;
      await sql`analyze`;
      console.log("Temporary Postgres ready for", count, "owners");
      await run(url, sql);
    } finally {
      await sql.end();
    }
  } finally {
    if (started) call("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
    if (work.startsWith(join(root, "burst-")))
      rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  }
}
