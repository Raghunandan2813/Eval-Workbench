// Test only, loaded into a worker. Answers as OpenAI and Anthropic would and
// refuses any other address, so a test can never reach or pay a real one.
// A question says what each model answers, how long it thinks and which
// program it runs if it may: "… [sol: 5] [opus: 6] [wait: 3] [ran: 1 + 1]".
// Each paid call is one line in MOCK_AI_LOG.
import { appendFileSync } from "node:fs";

const names = {
  "gpt-6-luna": "luna",
  "gpt-6.2-sol": "sol",
  "claude-haiku-5-5": "haiku",
  "claude-opus-5-6": "opus",
};
// Test against AI asks for a line that starts with "Answer:". A dataset row
// asks for the answer alone. A grading of a task sends the rubric, and an
// attempt at a task asks for the finished work.
const tested = (text) => text.includes('"Answer:"');
const graded = (text) => text.includes("<rubric>");
const attempted = (text) => text.includes("the finished work itself");

const said = (question, name) =>
  new RegExp(`\\[${name}: ([^\\]]*)\\]`).exec(question)?.[1];
const pause = (question) => 1000 * Number(said(question, "wait") ?? 1);
// Grades by the words in quotes: `Says "$20"` is met if the answer has them.
const grade = (text) => {
  const lines = between(text, "rubric")
    .split("\n")
    .map((row, i) => {
      const words = /"([^"]+)"/.exec(row)?.[1];
      const met = between(text, "answer").includes(words);
      const reason = `It ${met ? "says" : "doesn’t say"} ${words}.`;
      return { line: i + 1, reason, met };
    });
  return JSON.stringify({ lines });
};
const reply = (question, name) => {
  if (graded(question)) return grade(question);
  // A group of rows comes as JSON after the instructions, and goes back so.
  const group = /^\{"template":.*/m.exec(question);
  if (group) {
    const answers = JSON.parse(group[0]).items.map(({ id, input }) => ({
      id,
      answer: reply(input, name),
    }));
    return JSON.stringify({ answers });
  }
  return (
    (tested(question) ? "Working it out.\nAnswer: " : "") +
    (said(question, name) ?? "no idea")
  );
};
const tokens = (question) => (tested(question) ? 10_000 : 300);
const paid = (model, question) =>
  appendFileSync(
    process.env.MOCK_AI_LOG,
    JSON.stringify({
      model,
      question: graded(question)
        ? between(question, "task")
        : question
            .split("\n")
            .at(tested(question) || attempted(question) ? 0 : -1),
    }) + "\n",
  );
const between = (text, tag) =>
  new RegExp(`<${tag}>\\n([^]*?)\\n</${tag}>`).exec(text)?.[1] ?? "";
// Compares like the small Claude model: "Paris, the capital" is "Paris".
function compare(text) {
  const given = between(text, "given_answer");
  if (given === "no idea") return "UNSURE";
  return given.startsWith(between(text, "correct_answer"))
    ? "SAME"
    : "DIFFERENT";
}

const running = new Map();
let made = 0;
const response = (id, status, text, code, output_tokens = 10_000) =>
  Response.json({
    id,
    object: "response",
    status,
    incomplete_details: null,
    output: text
      ? [
          ...(code
            ? [
                {
                  type: "code_interpreter_call",
                  id: "ci",
                  container_id: "cntr",
                  status: "completed",
                  code,
                  outputs: [{ type: "logs", logs: "It works." }],
                },
              ]
            : []),
          {
            type: "message",
            id: "m",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }],
          },
        ]
      : [],
    usage: text ? { input_tokens: 100, output_tokens } : null,
  });
async function openai(path, method, body, signal) {
  if (method === "GET") {
    const job = running.get(path.split("/")[3]);
    return Date.now() < job.ready
      ? response(job.id, "in_progress")
      : job.text
        ? response(job.id, "completed", job.text, job.code)
        : response(job.id, "failed");
  }
  if (path.endsWith("/cancel")) return response("cancelled", "cancelled");
  const name = names[body.model];
  paid(name, body.input);
  const id = "resp_" + ++made;
  const text =
    said(body.input, name) === "fail" ? null : reply(body.input, name);
  if (!body.background) {
    await new Promise((done, stopped) => {
      setTimeout(done, pause(body.input));
      signal?.addEventListener("abort", () => stopped(signal.reason));
    });
    return response(id, "completed", text, null, tokens(body.input));
  }
  const code = body.tools && said(body.input, "ran");
  running.set(id, { id, text, code, ready: Date.now() + pause(body.input) });
  return response(id, "queued");
}
function anthropic(body, signal) {
  const text = body.messages[0].content;
  const name = names[body.model];
  const judge = text.includes("<correct_answer>");
  if (!judge) paid(name, text);
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "text_delta",
        text: judge ? compare(text) : reply(text, name),
      },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: judge ? 100 : tokens(text) },
    },
    { type: "message_stop" },
  ];
  const stream = new ReadableStream({
    async start(controller) {
      await new Promise((done) => {
        const timer = setTimeout(done, judge ? 100 : pause(text));
        signal?.addEventListener("abort", () => (clearTimeout(timer), done()));
      });
      if (signal?.aborted) return controller.error(signal.reason);
      for (const e of events)
        controller.enqueue(
          new TextEncoder().encode(
            `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`,
          ),
        );
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  });
}
globalThis.fetch = async (input, init = {}) => {
  const { host, pathname } = new URL(String(input));
  const body = init.body ? JSON.parse(init.body) : null;
  if (host === "api.openai.com")
    return openai(pathname, init.method.toUpperCase(), body, init.signal);
  if (host === "api.anthropic.com") return anthropic(body, init.signal);
  throw Error("A test tried to reach " + host);
};
