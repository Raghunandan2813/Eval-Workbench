import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { fixture } from "./database";
import type { Ask, Reply } from "../src/lib/ai-call";
import type { AiProvider } from "../src/lib/ai-models";
import {
  aiModels,
  judgeModel,
  MAX_TRIES,
  outcome,
  worstCaseUsd,
} from "../src/lib/ai-test";
import {
  createTest,
  decideTry,
  deleteTest,
  getTest,
  MAX_OPEN_TESTS,
  stampOf,
  startTry,
  stopTest,
  testList,
  testStamp,
} from "../src/lib/db/ai-tests";
import {
  claimTry,
  dropLost,
  runAiTests,
  runTry,
} from "../src/lib/db/ai-worker";
import { removeKey, keyOptions, saveKey } from "../src/lib/db/provider-keys";
import { aiQuestions, aiTries, usage } from "../src/lib/db/schema";
import {
  micros,
  monthSpendUsd,
  reserveSpend,
  spendKey,
} from "../src/lib/db/spend";
import type { Database } from "../src/lib/db/store";

process.env.PROVIDER_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
let pg: PGlite;
let conn: Database;
const keys = {
  anthropic: "sk-ant-api03-" + "a".repeat(40),
  openai: "sk-proj-" + "b".repeat(40),
};
// Both keys for "a", only OpenAI for "b", only Anthropic for "c".
before(async () => {
  ({ pg, conn } = await fixture());
  await saveKey(conn, "a", "openai", keys.openai, null);
  await saveKey(conn, "a", "anthropic", keys.anthropic, null);
  await saveKey(conn, "b", "openai", keys.openai, null);
  await saveKey(conn, "c", "anthropic", keys.anthropic, null);
});
after(() => pg.close());
beforeEach(async () => {
  delete process.env.AI_MONTHLY_USD;
  await pg.exec("truncate ai_questions, ai_tries, usage_limits");
});

type Call = Ask & { provider: AiProvider; key: string; model?: { id: string } };
const good = (answer: string, over: object = {}): Reply => ({
  ok: true,
  answer,
  whole: answer,
  codeRuns: 0,
  finish: "done",
  usage: { input: 100, cached: 0, cacheWrite: 0, output: 5000 },
  costUsd: 0.05,
  ms: 1200,
  ...over,
});
const bad = (error: string, costUsd: number | null = 0): Reply => ({
  ok: false,
  error,
  next: "retry",
  costUsd,
  ms: 900,
});
// Stands in for the companies: `sol` and `opus` answer the question, `haiku`
// compares. Each can be one reply or one per call.
type Said = Reply | Reply[];
function models(said: { sol?: Said; opus?: Said; haiku?: Said }) {
  const calls: Call[] = [];
  const next = (which: "sol" | "opus" | "haiku") => {
    const reply = said[which];
    const one = Array.isArray(reply) ? reply.shift() : reply;
    if (!one) throw Error("Unexpected call to " + which);
    return one;
  };
  const ask = async (provider: AiProvider, key: string, a: Ask) => {
    calls.push({ ...a, provider, key });
    return next(
      a.model?.id === judgeModel.id
        ? "haiku"
        : provider === "openai"
          ? "sol"
          : "opus",
    );
  };
  return { ask, calls };
}
type Asker = ReturnType<typeof models>["ask"];
const running = () => new AbortController().signal;
// What the worker does, one try after another, until none is in line.
async function drain(ask: Asker) {
  for (let job; (job = await claimTry(conn)); )
    if (job !== "over") await runTry(conn, job, running(), ask);
}
let n = 0;
async function add(
  owner = "a",
  input: { question: string; answer: string; runCode?: boolean } = {
    question: "What is 17 × 23?",
    answer: "391",
  },
) {
  const made = await createTest(conn, owner, "nonce-" + ++n, {
    runCode: true,
    ...input,
  });
  assert.ok("id" in made, JSON.stringify(made));
  return made.id;
}
const view = async (id: string, owner = "a") =>
  (await getTest(conn, owner, id))!;
const states = async (id: string, owner = "a") =>
  (await view(id, owner)).tries.map(
    (t) =>
      `${t.provider === "openai" ? "sol" : "opus"} ${t.verdict ?? t.status}`,
  );
const spent = async (owner = "a") =>
  Number((await monthSpendUsd(conn, owner)).toFixed(6));

test("a question goes to the cheaper model first, and is saved once", async () => {
  const input = { question: "What is 17 × 23?", answer: "391", runCode: true };
  const [one, two, three] = await Promise.all(
    [1, 2, 3].map(() => createTest(conn, "a", "same-form", input)),
  );
  assert.ok("id" in one);
  assert.deepEqual([two, three], [one, one], "a double click opens one test");
  assert.deepEqual(await states(one.id), ["sol queued", "opus waiting"]);
  // Another account can't see it, change it or read its progress.
  assert.equal(await getTest(conn, "b", one.id), null);
  assert.equal(await testStamp(conn, "b", one.id), null);
  assert.equal(await stopTest(conn, "b", one.id), false);
  assert.equal(await deleteTest(conn, "b", one.id), false);
  assert.deepEqual(await startTry(conn, "b", one.id, "openai"), {
    problem: "This question was deleted.",
  });
  // The same form sent by another account is another question.
  const other = await createTest(conn, "b", "same-form", input);
  assert.ok("id" in other && other.id !== one.id);
  assert.deepEqual(await states(other.id, "b"), ["sol queued"]);
  assert.deepEqual(await createTest(conn, "nobody", "x", input), {
    problem: "Save an OpenAI or Anthropic API key first.",
  });
});

test("solved by the first model: the dearer one never runs", async () => {
  const id = await add();
  const { ask, calls } = models({ sol: good("17 × 23 = 391.\nAnswer: 391") });
  await drain(ask);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.key, keys.openai);
  assert.equal(call.effort, "high");
  assert.equal(call.maxTokens, 64_000);
  assert.equal(call.timeoutMs, 20 * 60_000);
  const test = await view(id);
  assert.equal(outcome(test.tries).label, "Solved by GPT-6.2 Sol");
  const [only] = test.tries;
  assert.equal(test.tries.length, 1);
  assert.equal(only.checkedBy, "code");
  assert.equal(only.final, "391");
  assert.equal(only.reply, "17 × 23 = 391.\nAnswer: 391");
  assert.deepEqual(
    [only.tokensIn, only.tokensOut, only.cost, only.costKnown, only.latency],
    [100, 5000, 50_000, true, 1200],
  );
  // What was set aside is given back, except the real cost.
  assert.equal(await spent(), 0.05);
});

test("AI runs code only where the expert allows it", async () => {
  const input = { question: "What is 17 × 23?", answer: "391" };
  const whole = "Ran this code:\nprint(17 * 23)\n\nAnswer: 391";
  for (const runCode of [true, false]) {
    const id = await add("a", { ...input, runCode });
    const said = good("Answer: 391", { whole, codeRuns: runCode ? 1 : 0 });
    const { ask, calls } = models({ sol: [said, said] });
    await drain(ask);
    // Another try follows the question's setting too.
    assert.equal(await startTry(conn, "a", id, "openai"), null);
    await drain(ask);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.codeRuns, runCode ? 20 : 0);
      assert.match(
        call.question,
        runCode ? /can run Python/ : /can't run code/,
      );
    }
    const kept = await view(id);
    assert.equal(kept.runCode, runCode);
    assert.equal(kept.tries[0].codeRuns, runCode ? 1 : 0);
    assert.equal(kept.tries[0].reply, whole, "the code it ran is kept");
    assert.equal(kept.tries[0].final, "391");
    const [row] = (await testList(conn, "a", 1)).tests;
    assert.equal(row.runCode, runCode);
    await deleteTest(conn, "a", id);
  }
});

test("a reply without an answer never counts as stumped", async () => {
  const result = async (id: string, owner: string) =>
    outcome((await view(id, owner)).tries).state;
  // It says so itself, so nothing is compared and there's nothing to decide.
  const said = await add("b");
  await drain(models({ sol: good("Answer: unknown") }).ask);
  let [first] = (await view(said, "b")).tries;
  assert.equal(first.verdict, "none");
  assert.match(first.note!, /couldn’t find the answer/);
  assert.equal(await result(said, "b"), "unknown");
  assert.equal(await decideTry(conn, "b", first.id, "wrong"), false);
  // In its own words: Claude Haiku notices, and the next model runs.
  const vague = await add();
  const { ask, calls } = models({
    sol: good("Answer: I did not run the program to get the number."),
    haiku: good("NONE", { costUsd: 0.0002 }),
    opus: good("Answer: 391"),
  });
  await drain(ask);
  assert.match(calls[1].question, /NONE: it gives no final answer/);
  assert.deepEqual(await states(vague), ["sol none", "opus solved"]);
  [first] = (await view(vague)).tries;
  assert.equal(first.checkedBy, "judge");
  assert.equal(first.cost, 50_200);
  // Without Haiku the expert says so, and can still change it.
  const own = await add("b");
  await drain(models({ sol: good("Answer: run the program above") }).ask);
  [first] = (await view(own, "b")).tries;
  assert.equal(first.verdict, "check");
  assert.equal(await decideTry(conn, "b", first.id, "none"), true);
  assert.equal(await result(own, "b"), "unknown");
  assert.equal(await decideTry(conn, "b", first.id, "wrong"), true);
  assert.equal(await result(own, "b"), "stumped");
});

test("the expert's answer is never sent to the model being tested", async () => {
  await add("a", { question: "Name the constant.", answer: "SECRET-ANSWER" });
  const { ask, calls } = models({
    sol: good("Answer: something else"),
    opus: good("Answer: another thing"),
    haiku: good("DIFFERENT", { costUsd: 0.0001 }),
  });
  await drain(ask);
  assert.equal(calls.length, 4);
  for (const call of calls)
    assert.equal(
      call.question.includes("SECRET-ANSWER"),
      call.model?.id === judgeModel.id,
      "only the comparison sees it",
    );
});

test("wrong, then the second model: stumped both, each paid for once", async () => {
  const id = await add();
  const { ask, calls } = models({
    sol: good("Answer: 390"),
    opus: good("Answer: 401", { costUsd: 0.2 }),
  });
  await drain(ask);
  assert.deepEqual(
    calls.map((c) => c.provider),
    ["openai", "anthropic"],
  );
  assert.deepEqual(await states(id), ["sol wrong", "opus wrong"]);
  assert.equal(outcome((await view(id)).tries).label, "Stumped both");
  assert.equal(await spent(), 0.25);
});

test("cut off, refused or empty: no answer, so the next model runs", async () => {
  const cases: [object, RegExp][] = [
    [{ finish: "cut_off" }, /reached its limit/],
    [{ finish: "refused" }, /declined/],
    [{ answer: "  \n" }, /empty/],
  ];
  for (const [over, note] of cases) {
    const id = await add();
    // Even a right answer doesn't count once the reply was cut off.
    const { ask } = models({
      sol: good("Answer: 391", over),
      opus: good("Answer: 391"),
    });
    await drain(ask);
    assert.deepEqual(await states(id), ["sol none", "opus solved"]);
    assert.match((await view(id)).tries[0].note!, note);
  }
});

test("words and formulas: Claude Haiku compares, and only on a clear reply", async () => {
  const formula = { question: "Sum of 1..n?", answer: "n(n+1)/2" };
  const cases: [Reply, string, string | null][] = [
    [good("SAME", { costUsd: 0.0002 }), "sol solved", "judge"],
    [good("**Same**.", { costUsd: 0.0002 }), "sol solved", "judge"],
    [good("UNSURE", { costUsd: 0.0002 }), "sol check", null],
    [good("SAME or DIFFERENT", { costUsd: 0.0002 }), "sol check", null],
    [bad("Anthropic rate limit reached (HTTP 429)."), "sol check", null],
  ];
  for (const [haiku, state, checkedBy] of cases) {
    const id = await add("a", formula);
    const { ask, calls } = models({
      sol: good("It telescopes.\nAnswer: (n^2+n)/2"),
      haiku,
    });
    await drain(ask);
    const [first] = (await view(id)).tries;
    assert.equal((await states(id))[0], state, JSON.stringify(haiku));
    assert.equal(first.checkedBy, checkedBy);
    assert.equal(first.cost, haiku.ok ? 50_200 : 50_000);
    const [, compare] = calls;
    assert.equal(compare.key, keys.anthropic);
    assert.ok(compare.question.includes("(n^2+n)/2"));
    assert.ok(compare.question.includes("n(n+1)/2"));
    // "check" waits for the expert: the second model isn't started.
    if (state === "sol check") {
      assert.deepEqual(await states(id), ["sol check", "opus waiting"]);
      assert.ok(first.note);
    }
    await deleteTest(conn, "a", id);
  }
  // Without an Anthropic key the expert compares.
  const id = await add("b", formula);
  const { ask, calls } = models({ sol: good("Answer: (n^2+n)/2") });
  await drain(ask);
  assert.equal(calls.length, 1);
  assert.deepEqual(await states(id, "b"), ["sol check"]);
  // With only an Anthropic key, Opus is the first and only model.
  const own = await add("c", formula);
  const other = models({ opus: good("Answer: n(n+1)/2") });
  await drain(other.ask);
  assert.deepEqual(await states(own, "c"), ["opus solved"]);
});

test("a failed call says why, and an unknown bill stays counted", async () => {
  const id = await add();
  const { ask } = models({
    sol: bad("Your OpenAI account has no credit left (HTTP 429)."),
  });
  await drain(ask);
  let test = await view(id);
  assert.deepEqual(await states(id), ["sol failed", "opus waiting"]);
  assert.match(test.tries[0].note!, /no credit left/);
  assert.equal(outcome(test.tries).state, "unknown");
  assert.equal(await spent(), 0, "nothing was used");
  // The person can carry on with either model.
  assert.equal(await startTry(conn, "a", id, "openai"), null);
  await drain(models({ sol: bad("OpenAI stopped partway.", null) }).ask);
  test = await view(id);
  const most = worstCaseUsd("openai", "What is 17 × 23?", true);
  const failed = test.tries.find((t) => !t.costKnown)!;
  assert.equal(failed.cost, micros(most));
  assert.equal(await spent(), micros(most) / 1e6, "the most it could cost");
});

test("a removed key stops the try before any call", async () => {
  await saveKey(conn, "d", "openai", keys.openai, null);
  const id = await add("d");
  const { personal } = await keyOptions(conn, "d");
  await removeKey(conn, "d", "openai", personal.openai!.id);
  const { ask, calls } = models({});
  await drain(ask);
  assert.equal(calls.length, 0);
  assert.match((await view(id, "d")).tries[0].note!, /no longer saved/);
  assert.equal(await spent("d"), 0);
});

test("the monthly limit is checked before every call", async () => {
  process.env.AI_MONTHLY_USD = "1";
  const id = await add();
  // One more try fits when the page asks, but not when the worker does.
  await conn.insert(usage).values({ key: spendKey("a"), used: 400_000 });
  const { ask, calls } = models({});
  await drain(ask);
  assert.equal(calls.length, 0, "no call goes out");
  const [refused] = (await view(id)).tries;
  assert.equal(refused.status, "failed");
  assert.match(refused.note!, /pass your \$1 limit/);
  assert.equal(refused.cost, 0);
  assert.equal(await spent(), 0.4);
  // The page says so straight away.
  const more = await createTest(conn, "a", "over", {
    question: "Another?",
    answer: "1",
    runCode: true,
  });
  assert.ok("problem" in more && /pass your \$1 limit/.test(more.problem));
  const again = await startTry(conn, "a", id, "openai");
  assert.match(again!.problem, /pass your \$1 limit/);
  // Another account has its own limit, and a new month starts at zero.
  await add("b");
  assert.notEqual(
    spendKey("a", new Date("2027-01-01T00:00:00Z")),
    spendKey("a", new Date("2026-12-31T23:59:59Z")),
  );
});

test("two workers can't both take the last dollar", async () => {
  process.env.AI_MONTHLY_USD = "1";
  const key = spendKey("a");
  const taken = await Promise.all(
    [1, 2, 3, 4].map(() => reserveSpend(conn, key, 400_000)),
  );
  assert.equal(taken.filter(Boolean).length, 2);
  assert.equal(await spent(), 0.8);
  // The first amount of a month is checked too.
  assert.equal(await reserveSpend(conn, spendKey("z"), 1_000_001), false);
  assert.equal(await spent("z"), 0);
  assert.equal(await reserveSpend(conn, spendKey("z"), 1_000_000), true);
});

// A call that only ends when it's stopped.
const endless = () => {
  let stopped = 0;
  const ask = (_: AiProvider, __: string, a: Ask) =>
    new Promise<Reply>((resolve) =>
      a.signal!.addEventListener("abort", () => {
        stopped++;
        resolve(bad("Stopped before an answer arrived.", null));
      }),
    );
  return { ask, stopped: () => stopped };
};
test("Stop and Delete cancel a call that is under way", async () => {
  for (const how of [stopTest, deleteTest]) {
    const id = await add();
    const job = await claimTry(conn);
    assert.ok(job && job !== "over");
    assert.deepEqual(await states(id), ["sol running", "opus waiting"]);
    const call = endless();
    const work = runTry(conn, job, running(), call.ask, 20);
    assert.equal(await how(conn, "a", id), true);
    await work;
    assert.equal(call.stopped(), 1);
    if (how === stopTest) {
      const [first] = (await view(id)).tries;
      assert.equal(first.status, "failed");
      assert.equal(first.note, "You stopped it.");
      assert.equal(first.costKnown, false);
      // What it used isn't known, so the most it could cost stays counted.
      assert.equal(await spent(), first.cost / 1e6);
      assert.equal(await stopTest(conn, "a", id), false, "nothing to stop");
    } else assert.equal(await getTest(conn, "a", id), null);
    await conn.delete(aiQuestions).where(eq(aiQuestions.id, id));
  }
  // A try stopped while still in line never runs and costs nothing.
  const id = await add();
  await stopTest(conn, "a", id);
  await drain(models({}).ask);
  assert.equal((await view(id)).tries[0].cost, 0);
});

test("a worker that disappears is noticed, and a late reply still counts", async () => {
  const id = await add();
  const job = await claimTry(conn);
  assert.ok(job && job !== "over");
  await dropLost(conn);
  assert.deepEqual(await states(id), ["sol running", "opus waiting"]);
  await pg.exec(
    "update ai_tries set due = now() - interval '1 second' where status = 'running'",
  );
  await dropLost(conn);
  let [first] = (await view(id)).tries;
  assert.equal(first.status, "failed");
  assert.match(first.note!, /worker stopped/);
  assert.equal(first.costKnown, false);
  // It was only cut off from the database, and its paid reply arrives.
  await runTry(conn, job, running(), models({ sol: good("Answer: 391") }).ask);
  [first] = (await view(id)).tries;
  assert.equal(first.verdict, "solved");
  assert.equal(await spent(), 0.05);
  // Never counted twice.
  await runTry(conn, job, running(), models({ sol: good("Answer: 1") }).ask);
  assert.deepEqual(await states(id), ["sol solved"]);
  assert.equal(await spent(), 0.05);
});

test("the expert's word is final", async () => {
  const id = await add("a", {
    question: "Capital of France?",
    answer: "Paris",
  });
  await drain(
    models({ sol: good("Answer: Lutetia"), haiku: good("UNSURE") }).ask,
  );
  const [first] = (await view(id)).tries;
  assert.equal(await decideTry(conn, "b", first.id, "solved"), false);
  assert.equal(await decideTry(conn, "a", first.id, "wrong"), true);
  // Wrong, so the second model gets its turn.
  assert.deepEqual(await states(id), ["sol wrong", "opus queued"]);
  assert.equal((await view(id)).tries[0].checkedBy, "you");
  await drain(models({ opus: good("Answer: Paris") }).ask);
  const second = (await view(id)).tries[1];
  assert.equal(second.verdict, "solved");
  assert.equal(await decideTry(conn, "a", second.id, "wrong"), true);
  assert.equal(outcome((await view(id)).tries).label, "Stumped both");
  // A try without an answer has nothing to decide.
  const cut = await add();
  await drain(
    models({
      sol: good("", { finish: "cut_off" }),
      opus: good("Answer: 391"),
    }).ask,
  );
  const [none] = (await view(cut)).tries;
  assert.equal(await decideTry(conn, "a", none.id, "solved"), false);
});

test("trying again: one at a time per model, and not forever", async () => {
  const id = await add();
  assert.equal(await startTry(conn, "a", id, "openai"), null);
  assert.deepEqual(await states(id), ["sol queued", "opus waiting"]);
  assert.equal(await startTry(conn, "a", id, "anthropic"), null);
  assert.deepEqual(await states(id), ["sol queued", "opus queued"]);
  await drain(
    models({ sol: good("Answer: 391"), opus: good("Answer: 391") }).ask,
  );
  await Promise.all([1, 2, 3].map(() => startTry(conn, "a", id, "openai")));
  assert.equal((await view(id)).tries.length, 3, "a double click adds one");
  assert.match(
    (await startTry(conn, "b", await add("b"), "anthropic"))!.problem,
    /Save an Anthropic key/,
  );
  await stopTest(conn, "a", id);
  for (let i = 2; i < MAX_TRIES; i++) {
    assert.equal(await startTry(conn, "a", id, "openai"), null, String(i));
    await stopTest(conn, "a", id);
  }
  assert.match(
    (await startTry(conn, "a", id, "openai"))!.problem,
    /GPT-6.2 Sol has tried this question 10 times/,
  );
});

test("only a few questions at once, and three tries per account", async () => {
  for (let i = 0; i < MAX_OPEN_TESTS; i++) await add();
  const more = await createTest(conn, "a", "one-more", {
    question: "?",
    answer: "1",
    runCode: false,
  });
  assert.ok("problem" in more && /being tested/.test(more.problem));
  await add("b");
  const owners: string[] = [];
  for (let job; (job = await claimTry(conn)); )
    owners.push(job === "over" ? job : job.owner);
  assert.deepEqual(
    owners,
    ["a", "a", "a", "b"],
    "one account can't fill the worker",
  );
});

test("the list, the page and the progress check agree", async () => {
  const first = await add();
  await drain(models({ sol: good("Answer: 391") }).ask);
  await pg.exec(
    "update ai_questions set created_at = now() - interval '1 hour'",
  );
  const long = "Long. ".repeat(200);
  const second = await add("a", { question: long, answer: "2" });
  const list = await testList(conn, "a", 1);
  assert.deepEqual(
    list.tests.map((t) => t.id),
    [second, first],
    "newest first",
  );
  assert.equal(list.more, false);
  assert.equal(list.tests[0].question.length, 300, "the list stays small");
  assert.equal((await view(second)).question, long);
  assert.deepEqual(
    list.tests[0].tries.map((t) => t.provider),
    ["openai", "anthropic"],
    "in the order they run",
  );
  assert.equal(outcome(list.tests[1].tries).label, "Solved by GPT-6.2 Sol");
  assert.equal(list.tests[1].tries[0].cost, 50_000);
  assert.equal((await testList(conn, "b", 1)).tests.length, 0);
  assert.ok(Date.parse(list.tests[0].createdAt) > Date.now() - 60_000);
  for (const id of [first, second]) {
    const { tries } = await view(id);
    assert.equal(await testStamp(conn, "a", id), stampOf(tries));
  }
  const before = await testStamp(conn, "a", second);
  const job = await claimTry(conn);
  assert.notEqual(await testStamp(conn, "a", second), before);
  assert.ok(job && job !== "over");
  await deleteTest(conn, "a", second);
  assert.equal(await testStamp(conn, "a", second), null);
  assert.equal((await conn.select().from(aiTries)).length, 1, "tries go too");
});

test("a huge or odd reply is kept by its end, where the answer is", async () => {
  const id = await add();
  const text = "\0" + "work ".repeat(30_000) + "\nAnswer: 391";
  await drain(models({ sol: good(text) }).ask);
  const [first] = (await view(id)).tries;
  assert.equal(first.reply!.length, 100_000);
  assert.ok(first.reply!.endsWith("Answer: 391"));
  assert.equal(first.verdict, "solved");
});

test("the loop works through the queue and ends when told to", async () => {
  const ids = [await add("a"), await add("a"), await add("b")];
  const { ask, calls } = models({
    sol: [good("Answer: 1"), good("Answer: 1"), good("Answer: 1")],
    opus: [good("Answer: 1"), good("Answer: 1")],
  });
  const stop = new AbortController();
  const loop = runAiTests(conn, { signal: stop.signal, ask, pollMs: 10 });
  for (let i = 0; i < 300 && calls.length < 5; i++)
    await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  stop.abort();
  await loop;
  assert.equal(calls.length, 5, "each try once");
  for (const [i, id] of ids.entries())
    assert.equal(
      outcome((await view(id, i === 2 ? "b" : "a")).tries).state,
      "stumped",
    );
  assert.equal(await spent("a"), 0.2);
});

test("a stopping worker cancels its calls and says so", async () => {
  const id = await add();
  const stop = new AbortController();
  const call = endless();
  const loop = runAiTests(conn, {
    signal: stop.signal,
    ask: call.ask,
    pollMs: 10,
  });
  for (let i = 0; i < 200; i++) {
    if ((await states(id))[0] === "sol running") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  stop.abort();
  await loop;
  assert.equal(call.stopped(), 1);
  const [first] = (await view(id)).tries;
  assert.equal(first.status, "failed");
  assert.match(first.note!, /worker stopped during this try/);
  assert.equal(first.costKnown, false);
});

test("without its tables, the loop waits and leaves the worker alone", async () => {
  const empty = new PGlite();
  after(() => empty.close());
  const lines: string[] = [];
  const stop = new AbortController();
  const loop = runAiTests(drizzle(empty) as unknown as Database, {
    signal: stop.signal,
    log: (line) => lines.push(line),
    pollMs: 10,
  });
  for (let i = 0; i < 200 && !lines.length; i++)
    await new Promise((r) => setTimeout(r, 50));
  stop.abort();
  await loop;
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Test against AI: cannot read its queue.*30 seconds/);
});

test("prices of the models tested are the ones shown", () => {
  assert.deepEqual(Object.keys(aiModels).sort(), ["anthropic", "openai"]);
  assert.equal(micros(0.05), 50_000);
  assert.equal(micros(0.0000001), 1, "never rounded down to free");
});
