// Test only. Stands in for OpenAI and Anthropic: `fake` records each request,
// and `response` and `stream` are their replies, in their own formats.
export type Call = {
  url: string;
  init: RequestInit;
  headers: Headers;
  body: any;
};
// Stands in for fetch: records each request and answers with `reply`.
export function fake(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const send = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    // Anthropic's SDK asks for an empty one, to see how forms are sent.
    if (String(input).startsWith("data:")) return new Response("");
    const call = {
      url: String(input),
      init,
      headers: new Headers(init.headers),
      // A file goes out as a form, everything else as JSON.
      body:
        init.body instanceof FormData
          ? init.body
          : JSON.parse(String(init.body ?? "null")),
    };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { send, calls };
}

// A finished Anthropic reply, as the server-sent events it streams. A block
// of another type is sent whole.
export type Block =
  | { type: "text" | "thinking"; text: string }
  | { whole: object };
export function stream(
  stop: string,
  blocks: Block[],
  usage = { input: 21, output: 9, cached: 0 },
  container: string | null = null,
) {
  const events: object[] = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: usage.cached,
        },
      },
    },
  ];
  blocks.forEach((b, index) => {
    if ("whole" in b) {
      events.push(
        { type: "content_block_start", index, content_block: b.whole },
        { type: "content_block_stop", index },
      );
      return;
    }
    const text = b.type === "text";
    events.push(
      {
        type: "content_block_start",
        index,
        content_block: text
          ? { type: "text", text: "" }
          : { type: "thinking", thinking: "", signature: "" },
      },
      {
        type: "content_block_delta",
        index,
        delta: text
          ? { type: "text_delta", text: b.text }
          : { type: "thinking_delta", thinking: b.text },
      },
      { type: "content_block_stop", index },
    );
  });
  events.push(
    {
      type: "message_delta",
      delta: {
        stop_reason: stop,
        stop_sequence: null,
        container: container && { id: container, expires_at: "2027-01-01" },
      },
      usage: { output_tokens: usage.output },
    },
    { type: "message_stop" },
  );
  return sse(events);
}
export const sse = (events: object[]) =>
  new Response(
    events
      .map(
        (e) =>
          `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

// A finished OpenAI reply with commentary before its final answer.
export const response = (over: object = {}) =>
  Response.json({
    id: "resp_1",
    object: "response",
    created_at: 1,
    status: "completed",
    model: "gpt-6.2-sol",
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      {
        type: "message",
        id: "msg_0",
        role: "assistant",
        status: "completed",
        phase: "commentary",
        content: [
          {
            type: "output_text",
            text: "Let me work it out. ",
            annotations: [],
          },
        ],
      },
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text: "391", annotations: [] }],
      },
    ],
    incomplete_details: null,
    usage: {
      input_tokens: 2100,
      input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 0 },
      output_tokens: 300,
      output_tokens_details: { reasoning_tokens: 280 },
      total_tokens: 2400,
    },
    ...over,
  });
