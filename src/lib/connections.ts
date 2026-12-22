// Chatbot connections: the rules shared by the form, the server and the
// worker. No server-only imports, so client components can use it.
import type { ConnectionSettings } from "./db/schema";
import type { graders } from "./eval";

export const connectionFormats = ["openai", "json"] as const;
export type ConnectionFormat = (typeof connectionFormats)[number];
export const formatLabels: Record<ConnectionFormat, string> = {
  openai: "OpenAI-compatible chat",
  json: "Custom JSON",
};
export const MAX_CONNECTIONS = 20;
export const CHATBOT_RPM = 30;
export const MAX_CHATBOT_RPM = 600;
export const CHATBOT_TIMEOUT_SECONDS = 30;
export const MIN_TIMEOUT_SECONDS = 5;
export const MAX_TIMEOUT_SECONDS = 60;
// A longer reply is cut to this length before it is saved.
export const MAX_ANSWER_CHARS = 16_000;
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const defaultBody = '{"message": "{{message}}"}';
// Chatbots usually answer in full sentences, so a chatbot run starts with
// the grader that passes a reply containing a correct answer.
export const CHATBOT_GRADER: keyof typeof graders = "contains";
// A chatbot that asks to wait longer than this needs a person: its run
// stops, and new runs on the connection are refused until the time passes.
export const LONG_WAIT_SECONDS = 300;
// The highest price per million tokens a connection accepts, in dollars.
export const MAX_PRICE = 1000;
// A price as people type it: 0.05, .05 or 5, with up to 6 decimals. The
// browser checks it before sending and the server checks it again, so what
// is saved is what was typed. One dot divides the digits, so even a very
// long input is checked in linear time.
export const PRICE_PATTERN = String.raw`\s*(\d+(\.\d{0,6})?|\.\d{1,6})\s*`;
export const PRICE_RULE = `a number from 0 to ${MAX_PRICE} with up to 6 decimals, like 0.05`;
// Settings that only feed cost estimates. They never reach the chatbot.
export const priceSettings = ["priceIn", "priceOut"] as const;

// A rough, readable wait, such as "about 5 hours".
export function waitText(seconds: number) {
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 90) return s === 1 ? "1 second" : `${s} seconds`;
  if (s < 3300) return `about ${Math.round(s / 60)} minutes`;
  if (s <= 129_600) {
    const hours = Math.round(s / 3600);
    return `about ${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `about ${Math.round(s / 86_400)} days`;
}

// What a browser may see about a connection: never the key.
export type ConnectionView = {
  id: string;
  name: string;
  format: ConnectionFormat;
  url: string;
  settings: ConnectionSettings;
  hasKey: boolean;
  hint: string | null;
  rpm: number;
  timeoutMs: number;
  version: number;
  updatedAt: string;
};

// A chatbot in the run form.
export type ChatbotOption = {
  id: string;
  name: string;
  host: string;
  rpm: number;
};

// What a worker needs to send one message. Server only: has the key.
export type ChatbotTarget = {
  format: ConnectionFormat;
  url: string;
  settings: ConnectionSettings;
  key: string | null;
  timeoutMs: number;
};

export function connectionHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const printable = /^[\x21-\x7e]+$/;
const headerName = /^[A-Za-z0-9-]{1,64}$/;
// Headers that describe the request itself or change how it is sent.
const reservedHeaders = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "expect",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
]);
// reply, data.answer, choices[0].message.content or choices.0.message.content
const answerPath = /^[A-Za-z0-9_$-]+(\[\d+\])*(\.[A-Za-z0-9_$-]+(\[\d+\])*)*$/;

function hasMessage(value: unknown): boolean {
  if (typeof value === "string") return value.includes("{{message}}");
  if (value && typeof value === "object")
    return Object.values(value).some(hasMessage);
  return false;
}

// The first problem with a connection's settings, or null. The server
// checks the address separately, including what it resolves to.
export function settingsProblem(
  format: ConnectionFormat,
  s: ConnectionSettings,
): string | null {
  if (format === "openai") {
    if (!s.model)
      return "Enter the model name, for example llama-3.1-8b-instant.";
    if (s.model.length > 200 || !printable.test(s.model))
      return "Enter the model name without spaces, up to 200 characters.";
    if ((s.system?.length ?? 0) > 4000)
      return "Keep the instructions to 4,000 characters.";
    return null;
  }
  if (!s.body) return `Enter the request body, for example ${defaultBody}.`;
  if (s.body.length > 4000) return "Keep the request body to 4,000 characters.";
  let body: unknown;
  try {
    body = JSON.parse(s.body);
  } catch {
    return "The request body must be valid JSON. Put {{message}} inside quotes.";
  }
  if (!body || typeof body !== "object")
    return "The request body must be a JSON object, like " + defaultBody + ".";
  if (!hasMessage(body))
    return "Put {{message}} in the request body, inside quotes.";
  if (s.answer && (s.answer.length > 200 || !answerPath.test(s.answer)))
    return "Write the answer field like reply, data.answer or choices[0].message.content.";
  if (
    s.header &&
    (!headerName.test(s.header) || reservedHeaders.has(s.header.toLowerCase()))
  )
    return "Use a key header like Authorization or x-api-key.";
  return null;
}

export function keyProblem(key: string) {
  return key.length <= 4096 && printable.test(key)
    ? null
    : "Enter the key without spaces, up to 4,096 characters.";
}

// Only the fields the format uses are stored.
export function cleanSettings(
  format: ConnectionFormat,
  s: ConnectionSettings,
): ConnectionSettings {
  const keep = (value?: string) => value?.trim() || undefined;
  return format === "openai"
    ? { model: keep(s.model), system: keep(s.system) }
    : { body: keep(s.body), answer: keep(s.answer), header: keep(s.header) };
}

function fill(value: unknown, message: string): unknown {
  if (typeof value === "string")
    return value.replaceAll("{{message}}", () => message);
  if (Array.isArray(value)) return value.map((v) => fill(v, message));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, fill(v, message)]),
    );
  return value;
}

// Builds request bodies for one connection. The template is parsed once
// and the message is placed as a JSON value, so it can never change the
// structure of the body, whatever characters it contains.
export function chatbotRequest(target: Omit<ChatbotTarget, "url">) {
  const s = target.settings;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/plain;q=0.9, */*;q=0.1",
  };
  const header =
    target.format === "json" && s.header ? s.header : "Authorization";
  if (target.key)
    headers[header.toLowerCase()] = /^authorization$/i.test(header)
      ? "Bearer " + target.key
      : target.key;
  const template: unknown =
    target.format === "json" ? JSON.parse(s.body || defaultBody) : null;
  const body = (message: string) =>
    JSON.stringify(
      target.format === "openai"
        ? {
            model: s.model,
            messages: [
              ...(s.system ? [{ role: "system", content: s.system }] : []),
              { role: "user", content: message },
            ],
          }
        : fill(template, message),
    );
  return { headers, body };
}

function tokenCount(value: unknown) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2147483647
    ? value
    : 0;
}

function pick(data: unknown, path: string) {
  let value = data;
  for (const [, key, index] of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    const step = key ?? index ?? "";
    if (Array.isArray(value) && /^\d+$/.test(step)) value = value[Number(step)];
    else if (value && typeof value === "object" && Object.hasOwn(value, step))
      value = (value as Record<string, unknown>)[step];
    else return undefined;
  }
  return value;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const openaiAnswer = "choices[0].message.content";

// The answer in a successful reply, or null if there is none.
export function readReply(
  target: Pick<ChatbotTarget, "format" | "settings">,
  text: string,
): { answer: string; tokensIn: number; tokensOut: number } | null {
  if (target.format === "openai") {
    const data = parse(text) as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    const content = data?.choices?.[0]?.message?.content;
    // Some servers send content as a list of text parts.
    const answer =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (typeof part?.text === "string" ? part.text : ""))
              .join("")
          : null;
    if (answer === null) return null;
    return {
      answer,
      tokensIn: tokenCount(data.usage?.prompt_tokens),
      tokensOut: tokenCount(data.usage?.completion_tokens),
    };
  }
  const path = target.settings.answer;
  // No answer field: the chatbot replies with plain text.
  if (!path) return { answer: text, tokensIn: 0, tokensOut: 0 };
  const value = pick(parse(text), path);
  if (value === undefined || value === null) return null;
  return {
    answer: typeof value === "string" ? value : JSON.stringify(value),
    tokensIn: 0,
    tokensOut: 0,
  };
}
