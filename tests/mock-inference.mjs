// Preload only in the disposable worker subprocess. Replace fetch before
// the worker imports provider code. No passthrough, even on unexpected URLs.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
assert.equal(new URL(process.env.DATABASE_URL).host, "127.0.0.1:55437");
assert.equal(process.env.GEMINI_API_KEY, "fixture-only");
globalThis.fetch = async (url, init) => {
  assert.equal(
    String(url),
    "https://generativelanguage.googleapis.com/v1beta/decisions",
  );
  const { questions } = JSON.parse(init.body);
  if (process.env.FIXTURE_CRASH === "1") process.exit(73);
  await wait(485);
  return Response.json({
    answers: Object.fromEntries(
      Object.entries(questions).map(([key, q]) => [
        key,
        q.type === "choice"
          ? { type: "choice", choice: "c0" }
          : {
              type: "noul",
              noul: Number(q.instructions.split(" ")[1]) % 2 ? 0.01 : 0.99,
            },
      ]),
    ),
  });
};
