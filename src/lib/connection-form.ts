// Server only: reads and checks the connection form.
import { z } from "zod";
import { addressProblem } from "./chatbot-http";
import {
  cleanSettings,
  connectionFormats,
  keyProblem,
  settingsProblem,
  priceSettings,
  MAX_CHATBOT_RPM,
  MAX_PRICE,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  PRICE_PATTERN,
  PRICE_RULE,
} from "./connections";
import type { ConnectionInput } from "./db/connections";

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};
// Control characters can't be stored in JSON or shown safely in a name.
const control = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;
// The same rule as the price boxes: no signs, exponents or commas.
const decimal = new RegExp(`^(?:${PRICE_PATTERN})$`);
// Blank gives undefined: no price. Null means the price can't be used.
function readPrice(form: FormData, name: string) {
  const value = text(form, name).trim();
  if (!value) return undefined;
  const price = Number(value);
  return decimal.test(value) && price <= MAX_PRICE ? price : null;
}

// One spelling per address, so a key stays bound to it. A fragment is
// never sent, so it is dropped.
function normalAddress(value: string) {
  const url = new URL(value);
  url.hash = "";
  return url.href;
}

type Parsed =
  | { problem: string }
  | { problem?: never; id: string; version: number; input: ConnectionInput };

export function parseConnectionForm(form: FormData): Parsed {
  const fields = z
    .object({
      id: z.union([z.literal(""), z.uuid()]),
      version: z.coerce.number().int().min(0).max(2147483647),
      name: z.string().trim().min(1).max(60),
      format: z.enum(connectionFormats),
      url: z.string().trim().min(1).max(2048),
      rpm: z.coerce.number().int().min(1).max(MAX_CHATBOT_RPM),
      timeout: z.coerce
        .number()
        .int()
        .min(MIN_TIMEOUT_SECONDS)
        .max(MAX_TIMEOUT_SECONDS),
    })
    .safeParse({
      id: text(form, "id"),
      version: text(form, "version") || "0",
      name: text(form, "name"),
      format: text(form, "format"),
      url: text(form, "url"),
      rpm: text(form, "rpm"),
      timeout: text(form, "timeout"),
    });
  if (!fields.success)
    return {
      problem: `Enter a name up to 60 characters and an address. Use 1–${MAX_CHATBOT_RPM} messages per minute and a timeout of ${MIN_TIMEOUT_SECONDS}–${MAX_TIMEOUT_SECONDS} seconds.`,
    };
  const { id, version, name, format, url, rpm, timeout } = fields.data;
  const settings = cleanSettings(format, {
    model: text(form, "model"),
    system: text(form, "system"),
    body: text(form, "body"),
    answer: text(form, "answer"),
    header: text(form, "header"),
  });
  const typed = text(form, "key").trim();
  const remove = text(form, "removeKey") === "on";
  if (
    control.test(name) ||
    Object.values(settings).some(
      (value) => typeof value === "string" && value.includes("\0"),
    )
  )
    return { problem: "Remove control characters from the form." };
  const invalid =
    addressProblem(url) ??
    settingsProblem(format, settings) ??
    (typed ? keyProblem(typed) : null);
  if (invalid) return { problem: invalid };
  // Only OpenAI-compatible replies report tokens, so only they have prices.
  if (format === "openai")
    for (const field of priceSettings) {
      const price = readPrice(form, field);
      if (price === null)
        return {
          problem: `Enter each price in dollars per million tokens: ${PRICE_RULE}.`,
        };
      if (price !== undefined) settings[field] = price;
    }
  return {
    id,
    version,
    input: {
      name,
      format,
      url: normalAddress(url),
      settings,
      rpm,
      timeoutMs: timeout * 1000,
      key: typed || (remove ? null : undefined),
    },
  };
}
