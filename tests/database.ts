import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import type { Database } from "../src/lib/db/store";
// Without `reviews`, the database is as it was before Review task.
export async function fixture(reviews = true) {
  const pg = new PGlite();
  await pg.exec(readFileSync("drizzle/0000_even_mauler.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0001_provider_keys.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0002_dataset_imports.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0003_case_extras.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0004_chatbot_connections.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0005_api_tokens.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0006_ai_tests.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0007_tasks.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0008_task_files.sql", "utf8"));
  if (reviews)
    await pg.exec(readFileSync("drizzle/0009_task_reviews.sql", "utf8"));
  // Drizzle exposes driver-specific clients, but these tests only use shared PG methods.
  const conn = drizzle(pg) as unknown as Database;
  return { pg, conn };
}
