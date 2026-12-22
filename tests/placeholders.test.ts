import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixture } from "./database";
import { demo, samples } from "../src/lib/demo";
import { decisionModel, geminiModel, stats } from "../src/lib/eval";
import { parseTable } from "../src/lib/table";
import {
  compilePrompt,
  datasetPlaceholders,
  placeholderList,
  placeholderNames,
  promptProblem,
} from "../src/lib/prompt";
import { resultGrader, type Decision } from "../src/lib/decisions";
import { requestSizes } from "../src/lib/grouped";
import { QuestionCache } from "../src/lib/db/question-cache";
import {
  admitRun,
  insertDataset,
  storeTable,
  workspace,
} from "../src/lib/db/store";
import { claim, processJob, step } from "../src/lib/db/queue";

process.env.GEMINI_API_KEY = "workspace-placeholder";
process.env.GEMINI_CALLS_PER_MINUTE = "60";
process.env.GEMINI_DECISION_CALLS_PER_MINUTE = "60";
process.env.DAILY_RUN_LIMIT = "20";

// Two inputs, two answer columns and one uploaded output column. Row 3's
// question contains placeholder text and $ patterns; row 4's only answer
// is in the second answer column.
const csv = [
  "question,context,expected,expected_2,output_v1",
  "What is the capital?,France,Paris,City of Light,Paris",
  "Largest planet?,Solar system,Jupiter,,Saturn",
  '"Price of $1 and {{context}}?",Money,One dollar,1 dollar,One dollar',
  "Speed of light?,Physics,,299792458 m/s,fast",
].join("\n");
// The model's answer to each question: rows 1, 3 and 4 are correct, two of
// them only because any correct answer counts.
const replies: Record<string, string> = {
  "What is the capital?": "city of light",
  "Largest planet?": "Saturn",
  "Price of $1 and {{context}}?": "1 dollar",
  "Speed of light?": "299792458 m/s",
};
// Text that must never reach a model: answers and uploaded outputs.
const secrets = ["Paris", "City of Light", "Jupiter", "dollar", "299792458"];

const base = {
  ...samples[0],
  datasetId: "d-multi",
  model: geminiModel,
  results: [],
};
function gemini(text: string) {
  return Response.json({
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
  });
}
async function multiDataset(t: TestContext) {
  const f = await fixture();
  t.after(() => f.pg.close());
  const table = parseTable("multi.csv", csv);
  assert.deepEqual(table.columns, {
    inputs: ["question", "context"],
    answers: ["expected", "expected_2"],
    outputs: ["output_v1"],
  });
  const info = { id: "d-multi", name: "Multi", createdAt: "2026-12-22" };
  assert.equal(
    await storeTable(
      "a",
      info,
      { columns: table.columns!, rows: table.rows },
      f.conn,
    ),
    true,
  );
  return f;
}
async function passes(
  conn: Awaited<ReturnType<typeof fixture>>["conn"],
  id: string,
) {
  const view = await workspace("a", { section: "runs", page: 1, id }, conn);
  const run = view.runs.find((r) => r.id === id)!;
  return { run, passed: stats(run).passed };
}

test("placeholder names are lowercase, unique and never a second {{input}}", () => {
  assert.deepEqual(placeholderNames(["question", "context"]), [
    "question",
    "context",
  ]);
  assert.deepEqual(placeholderNames(["Input", "Context"]), [
    "input",
    "context",
  ]);
  assert.deepEqual(
    placeholderNames(["Expected Answer 2", "  Prompt (EN) ", "a-b", "a_b"]),
    ["expected_answer_2", "prompt_en", "a_b", "a_b_2"],
  );
  assert.deepEqual(
    placeholderNames(["Café au lait", "naïve", "İstanbul", "ＦＵＬＬ"]),
    ["cafe_au_lait", "naive", "istanbul", "full"],
  );
  assert.deepEqual(placeholderNames(["質問", "文脈", "?!"]), [
    "input",
    "input_2",
    "input_3",
  ]);
  assert.deepEqual(placeholderNames(["Question", "question!", "QUESTION?"]), [
    "question",
    "question_2",
    "question_3",
  ]);
  // {{input}} always means the first column.
  assert.deepEqual(placeholderNames(["ticket", "Input!"]), [
    "ticket",
    "input_2",
  ]);
  assert.deepEqual(placeholderNames(["a", "日本", "input_2"]), [
    "a",
    "input_2",
    "input_2_2",
  ]);
  assert.deepEqual(placeholderNames(["__proto__", "constructor"]), [
    "proto",
    "constructor",
  ]);
  assert.deepEqual(placeholderNames([]), []);
  assert.deepEqual(datasetPlaceholders(null), []);
  assert.deepEqual(datasetPlaceholders({ inputs: ["Ticket"] }), ["ticket"]);
  // Any set of column names gives distinct, usable and stable names.
  const alphabet = [
    "a",
    "Z",
    "9",
    "_",
    "-",
    " ",
    "é",
    "ß",
    "界",
    "😀",
    "{",
    "}",
    "input",
    "\u0301",
  ];
  let seed = 7;
  const random = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let n = 0; n < 500; n++) {
    const columns = Array.from({ length: 1 + Math.floor(random() * 20) }, () =>
      Array.from(
        { length: Math.floor(random() * 6) },
        () => alphabet[Math.floor(random() * alphabet.length)],
      ).join(""),
    );
    const names = placeholderNames(columns);
    assert.equal(names.length, columns.length);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.every((name) => /^[a-z0-9_]+$/.test(name)));
    assert.ok(!names.slice(1).includes("input"));
    assert.deepEqual(placeholderNames(columns), names);
    // Every name is accepted as that column's placeholder.
    for (const name of names)
      assert.equal(promptProblem("{{" + name + "}}", names), null);
  }
});

test("prompt checks keep the {{input}} rule without column names and say how to fix a prompt with them", () => {
  const legacy = "Include exactly one {{input}} in your prompt.";
  assert.equal(promptProblem("Answer {{input}}", []), null);
  assert.equal(promptProblem("no placeholder", []), legacy);
  assert.equal(promptProblem("{{input}} and {{input}}", []), legacy);
  // Other braces were plain text before V1.3, and still are.
  assert.equal(
    promptProblem('{{question}} {{input}} {"a": {"b": 1}}', []),
    null,
  );
  const names = ["question", "context"];
  assert.equal(promptProblem("Q: {{question}}\nC: {{context}}", names), null);
  assert.equal(promptProblem("{{input}} with {{context}}", names), null);
  assert.equal(promptProblem("Only {{context}}", names), null);
  assert.equal(promptProblem('JSON {"a": {"b": {{question}}}}', names), null);
  const none =
    "Include at least one of {{question}} or {{context}} in your prompt.";
  assert.equal(promptProblem("No row values", names), none);
  assert.equal(promptProblem("{{ question }} {{Question}} {{}}", names), none);
  assert.equal(
    promptProblem("{{question}} {{contxt}}", names),
    "This dataset has no {{contxt}} column. Use {{question}} or {{context}}.",
  );
  assert.equal(
    promptProblem("{{question}} {{question}}", names),
    "Use {{question}} only once in your prompt.",
  );
  assert.equal(
    promptProblem("{{input}} {{question}}", names),
    "{{input}} and {{question}} are the same column. Use one of them.",
  );
  assert.equal(
    promptProblem("x", ["ticket"]),
    "Include {{ticket}} in your prompt.",
  );
  assert.equal(promptProblem("{{input}}", ["ticket"]), null);
  assert.equal(placeholderList(["a", "b", "c"]), "{{a}}, {{b}} and {{c}}");
  assert.equal(placeholderList(["a", "b"], "or"), "{{a}} or {{b}}");
  assert.equal(placeholderList(["a"]), "{{a}}");
  assert.equal(placeholderList([]), "");
});

test("rendering inserts each cell once, keeps cell text literal and matches the old {{input}} replacement", () => {
  const names = ["question", "context"];
  const row = {
    input: "Price of $1 and {{context}}?",
    extra: { inputs: ["$& Money $1"] },
  };
  const t = compilePrompt(
    "Q: {{question}}\nC: {{context}}\nKeep {{other}} {{ question }}",
    names,
  );
  assert.equal(
    t.render(row),
    "Q: Price of $1 and {{context}}?\nC: $& Money $1\nKeep {{other}} {{ question }}",
  );
  assert.equal(t.named, true);
  assert.deepEqual(t.fields(row), {
    question: row.input,
    context: "$& Money $1",
  });
  // A row without the other cells fills them with nothing.
  assert.equal(
    compilePrompt("{{context}}|{{input}}", names).render({ input: "x" }),
    "|x",
  );
  // A template with only {{input}} keeps the request format from before.
  const single = compilePrompt("A {{input}} B", names);
  assert.equal(single.named, false);
  assert.deepEqual(single.fields(row), { input: row.input });
  for (const template of [
    "{{input}}",
    "{{{input}}}",
    "{{{{input}}}}",
    "a{{input}}b{{input}}",
    "{{inputx}} {{input",
    "$& {{input}} $1",
    "",
  ]) {
    const old = template.replaceAll("{{input}}", () => row.input);
    assert.equal(compilePrompt(template).render(row), old);
    assert.equal(compilePrompt(template, names).render(row), old);
    assert.equal(compilePrompt(template, []).render(row), old);
  }
});

test("model runs accept any correct answer and keep the rules for one answer", () => {
  const prompt = "{{input}}";
  const exact = resultGrader({ model: geminiModel, prompt, grader: "exact" });
  const multi = {
    expected: "Paris",
    extra: { answers: ["Paris", null, "City of Light"] },
  };
  assert.equal(exact(" city of light ", multi), true);
  assert.equal(exact("paris", multi), true);
  assert.equal(exact("Lyon", multi), false);
  assert.equal(exact("Paris", { expected: "Paris" }), true);
  assert.equal(exact("Paris", { expected: null }), false);
  assert.equal(exact("", { expected: "  " }), false);
  assert.equal(
    exact("1 dollar", {
      expected: "1 dollar",
      extra: { answers: [null, "1 dollar"] },
    }),
    true,
  );
  const contains = resultGrader({
    model: geminiModel,
    prompt,
    grader: "contains",
  });
  assert.equal(contains("It is the City of Light.", multi), true);
  assert.equal(contains("It is Lyon.", multi), false);
  const json = resultGrader({
    model: geminiModel,
    prompt,
    grader: "json_valid",
  });
  assert.equal(json('{"a":1}', { expected: null }), true);
  assert.equal(json("[1]", multi), true);
  assert.equal(json("nope", multi), false);
  const choice: Decision = {
    type: "choice",
    prompt: "{{input}}",
    context: "",
    labels: ["Billing", "Shipping"],
  };
  const decision = resultGrader({
    model: decisionModel,
    prompt: JSON.stringify(choice),
    grader: "exact",
  });
  assert.equal(
    decision("Shipping", {
      expected: "Billing",
      extra: { answers: ["Billing", "Shipping"] },
    }),
    true,
  );
  assert.equal(decision("Shipping", { expected: "Billing" }), false);
});

test("the question cache counts the extra cells of a row", () => {
  const source = {
    id: "run",
    owner: "A",
    datasetId: "d",
    status: "large:queued",
  };
  const item = {
    id: "c0",
    datasetId: "d",
    input: "x",
    expected: "y",
    position: 0,
  };
  const plain = new QuestionCache(2000);
  plain.remember(source, [item], true);
  assert.equal(plain.read(source, "1", 1)?.length, 1);
  const wide = new QuestionCache(2000);
  const extra = { inputs: ["c".repeat(400)], answers: ["a", null] };
  wide.remember(source, [{ ...item, extra }], true);
  assert.equal(wide.read(source, "1", 1), undefined);
});

test("independent runs fill {{question}} and {{context}}, never send answers or outputs, and accept any correct answer", async (t) => {
  const { conn } = await multiDataset(t);
  const run = {
    ...base,
    id: "r-fields",
    prompt: "Answer briefly.\nQ: {{question}}\nC: {{context}}",
    mode: "independent" as const,
  };
  assert.equal(await admitRun("a", run, conn), null);
  const prompts: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const text: string = JSON.parse(String(init?.body)).contents[0].parts[0]
      .text;
    prompts.push(text);
    return gemini(replies[text.split("\n")[1].slice(3)]);
  });
  const job = await claim(conn, 4);
  assert.ok(job);
  assert.deepEqual(job.run.placeholders, ["question", "context"]);
  assert.equal(job.work.length, 4);
  // Only the other inputs and the answers are loaded, never the outputs.
  assert.deepEqual(job.work[3].item.extra, {
    inputs: ["Physics"],
    answers: [null, "299792458 m/s"],
  });
  assert.equal(job.work[3].item.expected, "299792458 m/s");
  assert.ok(
    job.work.every(({ item }) => item.extra && !("outputs" in item.extra)),
  );
  assert.ok(await processJob(conn, job));
  assert.deepEqual(prompts.sort(), [
    "Answer briefly.\nQ: Largest planet?\nC: Solar system",
    "Answer briefly.\nQ: Price of $1 and {{context}}?\nC: Money",
    "Answer briefly.\nQ: Speed of light?\nC: Physics",
    "Answer briefly.\nQ: What is the capital?\nC: France",
  ]);
  assert.ok(
    prompts.every(
      (p) => secrets.every((s) => !p.includes(s)) && !p.includes("fast"),
    ),
  );
  const { run: saved, passed } = await passes(conn, run.id);
  assert.equal(saved.status, "completed");
  assert.equal(passed, 3);
  assert.equal(saved.results.find((r) => r.output === "Saturn")?.passed, false);
});

test("grouped runs send each row's named fields and grade any correct answer", async (t) => {
  const { conn } = await multiDataset(t);
  const run = {
    ...base,
    id: "r-grouped-fields",
    prompt: "Q: {{question}} C: {{context}}",
    mode: "grouped" as const,
  };
  assert.equal(await admitRun("a", run, conn), null);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const text: string = JSON.parse(String(init?.body)).contents[0].parts[0]
      .text;
    sent.push(text);
    const items: { id: number; fields: { question: string } }[] = JSON.parse(
      text.slice(text.indexOf("\n") + 1),
    ).items;
    const answers = items.map(({ id, fields }) => ({
      id,
      answer: replies[fields.question],
    }));
    return gemini(JSON.stringify({ answers: answers.reverse() }));
  });
  assert.ok(await step(conn, undefined, 2));
  assert.equal(sent.length, 1);
  const [instruction, data] = [
    sent[0].slice(0, sent[0].indexOf("\n")),
    JSON.parse(sent[0].slice(sent[0].indexOf("\n") + 1)),
  ];
  assert.match(
    instruction,
    /each \{\{name\}\} replaced by the item's field of that name/,
  );
  assert.equal(data.template, run.prompt);
  assert.deepEqual(data.items, [
    { id: 0, fields: { question: "What is the capital?", context: "France" } },
    { id: 1, fields: { question: "Largest planet?", context: "Solar system" } },
    {
      id: 2,
      fields: { question: "Price of $1 and {{context}}?", context: "Money" },
    },
    { id: 3, fields: { question: "Speed of light?", context: "Physics" } },
  ]);
  assert.ok(
    secrets.every((s) => !sent[0].includes(s)) && !sent[0].includes("fast"),
  );
  const { run: saved, passed } = await passes(conn, run.id);
  assert.equal(saved.status, "completed");
  assert.equal(passed, 3);
});

test("a grouped prompt with only {{input}} keeps the previous request format on a multi-column dataset", async (t) => {
  const { conn } = await multiDataset(t);
  const run = {
    ...base,
    id: "r-grouped-input",
    prompt: "Short answer. {{input}}",
    mode: "grouped" as const,
  };
  assert.equal(await admitRun("a", run, conn), null);
  let sent = "";
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body)).contents[0].parts[0].text;
    const items: { id: number; input: string }[] = JSON.parse(
      sent.slice(sent.indexOf("\n") + 1),
    ).items;
    return gemini(
      JSON.stringify({
        answers: items.map(({ id, input }) => ({ id, answer: replies[input] })),
      }),
    );
  });
  assert.ok(await step(conn, undefined, 2));
  assert.match(sent, /with its input substituted for \{\{input\}\}/);
  assert.deepEqual(JSON.parse(sent.slice(sent.indexOf("\n") + 1)).items, [
    { id: 0, input: "What is the capital?" },
    { id: 1, input: "Largest planet?" },
    { id: 2, input: "Price of $1 and {{context}}?" },
    { id: 3, input: "Speed of light?" },
  ]);
  assert.ok(!sent.includes("France") && !sent.includes("Physics"));
  assert.equal((await passes(conn, run.id)).passed, 3);
});

test("Decision 2 questions use named columns and any listed correct answer", async (t) => {
  const { conn } = await multiDataset(t);
  const choice: Decision = {
    type: "choice",
    prompt: "Which answer fits {{question}} about {{context}}?",
    context: "",
    labels: ["Paris", "Jupiter", "One dollar", "1 dollar", "299792458 m/s"],
  };
  const run = {
    ...base,
    id: "r-decision-fields",
    model: decisionModel,
    prompt: JSON.stringify(choice),
    grader: "exact",
    mode: "large" as const,
  };
  assert.equal(await admitRun("a", run, conn), null);
  let body: { questions: Record<string, { instructions: string }> } | undefined;
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init?: RequestInit) => {
      assert.ok(String(url).endsWith("/decisions"));
      body = JSON.parse(String(init?.body));
      // Row 2 picks "1 dollar", its second correct answer. Row 4 is wrong.
      const picks = ["c0", "c1", "c3", "c0"];
      return Response.json({
        answers: Object.fromEntries(
          picks.map((c, i) => ["q" + i, { type: "choice", choice: c }]),
        ),
        usage: { total_input_tokens: 40 },
      });
    },
  );
  assert.ok(await step(conn, undefined, 2));
  assert.deepEqual(
    Object.values(body!.questions).map((q) => q.instructions),
    [
      "Which answer fits What is the capital? about France?",
      "Which answer fits Largest planet? about Solar system?",
      "Which answer fits Price of $1 and {{context}}? about Money?",
      "Which answer fits Speed of light? about Physics?",
    ],
  );
  const { run: saved, passed } = await passes(conn, run.id);
  assert.equal(saved.status, "completed");
  assert.equal(passed, 3);
});

test("submitted prompts are checked against the dataset before any allowance is used", async (t) => {
  const { conn, pg } = await multiDataset(t);
  const legacy = {
    ...demo,
    id: "d-legacy",
    cases: demo.cases.slice(0, 2).map((c) => ({
      ...c,
      id: "d-legacy:" + c.position,
      datasetId: "d-legacy",
    })),
  };
  assert.ok(await insertDataset("a", legacy, conn));
  const submit = (id: string, prompt: string, datasetId = "d-multi") =>
    admitRun(
      "a",
      { ...base, id, datasetId, prompt, mode: "independent" },
      conn,
    );
  assert.equal(
    await submit("r-1", "Answer {{contxt}}"),
    "This dataset has no {{contxt}} column. Use {{question}} or {{context}}.",
  );
  assert.equal(
    await submit("r-2", "Answer this."),
    "Include at least one of {{question}} or {{context}} in your prompt.",
  );
  assert.equal(
    await submit("r-3", "{{input}} {{question}}"),
    "{{input}} and {{question}} are the same column. Use one of them.",
  );
  const decision: Decision = {
    type: "noul",
    prompt: "{{context}} or {{context}}?",
    context: "",
  };
  assert.equal(
    await admitRun(
      "a",
      {
        ...base,
        id: "r-4",
        model: decisionModel,
        prompt: JSON.stringify(decision),
        mode: "large",
      },
      conn,
    ),
    "Use {{context}} only once in your prompt.",
  );
  const single = "Include exactly one {{input}} in your prompt.";
  assert.equal(await submit("r-5", "Answer {{question}}", "d-legacy"), single);
  assert.equal(await submit("r-6", "{{input}} {{input}}", "d-legacy"), single);
  assert.equal(await submit("r-7", "No placeholder", "support"), single);
  const count = async (sql: string) =>
    (await pg.query<{ n: number }>(sql)).rows[0].n;
  assert.equal(await count("select count(*)::int as n from runs"), 0);
  assert.equal(
    await count(
      "select count(*)::int as n from usage_limits where key not like 'upload:%'",
    ),
    0,
  );
  // Valid prompts on each kind of dataset are admitted.
  assert.equal(await submit("r-8", "{{context}}: {{question}}"), null);
  assert.equal(await submit("r-9", "Answer {{input}}"), null);
  assert.equal(
    await submit("r-10", "Answer {{input}} {{question}}", "d-legacy"),
    null,
  );
  assert.equal(await submit("r-11", "Label: {{input}}", "support"), null);
  assert.equal(await count("select count(*)::int as n from runs"), 4);
});

test("runs on single-input datasets claim exactly as before", async (t) => {
  const { conn } = await multiDataset(t);
  assert.ok(
    await insertDataset(
      "a",
      {
        ...demo,
        id: "d-plain",
        cases: demo.cases.map((c) => ({
          ...c,
          id: "p" + c.position,
          datasetId: "d-plain",
        })),
      },
      conn,
    ),
  );
  const run = {
    ...base,
    id: "r-plain",
    datasetId: "d-plain",
    prompt: "Label: {{input}}",
    mode: "grouped" as const,
  };
  assert.equal(await admitRun("a", run, conn), null);
  const job = await claim(conn, 2);
  assert.ok(job);
  assert.equal("placeholders" in job.run, false);
  assert.ok(job.work.every(({ item }) => !("extra" in item)));
  // The request is sized from the input text alone, as before.
  assert.deepEqual(
    job.sizes,
    requestSizes(
      run,
      job.work.map((w) => w.item),
      2,
    ),
  );
});
