// Server and background worker only. Sends one JSON request to an address
// that a person entered, without ever reaching a private network.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const MAX_REPLY_BYTES = 1024 * 1024;

// Special-purpose IPv4 ranges from the IANA registry: this network,
// private, shared (carrier NAT), loopback, link-local (cloud metadata),
// protocol, documentation, 6to4 relay, benchmarking, multicast, reserved.
const privateV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  privateV4.addSubnet(address, prefix, "ipv4");
// IPv6: only global unicast. Loopback, link-local, unique local, mapped
// IPv4, NAT64 and multicast are all outside 2000::/3. Inside it, skip
// protocol assignments (including Teredo), documentation and 6to4, which
// can carry a private IPv4 address.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  specialV6.addSubnet(address, prefix, "ipv6");

export function isPublicAddress(address: string) {
  try {
    const family = isIP(address);
    if (family === 4) return !privateV4.check(address, "ipv4");
    if (family === 6)
      return (
        globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6")
      );
  } catch {
    // An address the checker can't parse is never public.
  }
  return false;
}

// The host without the brackets of an IPv6 address.
const bareHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

// A quick check when a connection is saved. Every request also checks the
// resolved addresses, so a name that later points inward is still refused.
export function addressProblem(value: string): string | null {
  if (value.length > 2048) return "Use an address up to 2,048 characters.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter the full address, starting with https://.";
  }
  if (url.protocol !== "https:")
    return "Use an address that starts with https://.";
  if (url.username || url.password)
    return "Remove the user name and password from the address. Put the key in the Key field.";
  const host = bareHost(url).toLowerCase().replace(/\.$/, "");
  const literal = isIP(host) !== 0;
  if (
    literal
      ? !isPublicAddress(host)
      : host === "localhost" ||
        host.endsWith(".localhost") ||
        !host.includes(".")
  )
    return "Use a public address. WorkBench runs online, so it can't reach this computer or a private network.";
  return null;
}

export type FailureKind =
  | "blocked"
  | "dns"
  | "dns_temporary"
  | "timeout"
  | "tls"
  | "too_large"
  | "unreadable"
  | "network";

// Carries only a category. Error text from a server or the network never
// leaves this module, so it can't reach the database or a browser.
export class HttpFailure extends Error {
  constructor(readonly kind: FailureKind) {
    super(kind);
  }
}

export type HttpReply = {
  status: number;
  retryAfter: string | null;
  // Read for successful replies only. Error replies are never read.
  body: string;
};

export type HttpClient = {
  protocol: "https:" | "http:";
  request: typeof https.request;
  allow: (address: string) => boolean;
  resolve: typeof dnsLookup;
  agent?: https.Agent | false;
};

// Reuse connections between rows. A socket is only ever opened to an
// address that passed the check below, so reusing it is safe. Idle
// sockets close after 15 seconds, before a server or a paused worker can
// leave them stale. Busy requests keep their own deadline.
const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  timeout: 15_000,
});
const publicClient: HttpClient = {
  protocol: "https:",
  request: https.request,
  allow: isPublicAddress,
  resolve: dnsLookup,
  agent,
};

// Refuse a name if any of its addresses is private, so a DNS answer that
// mixes public and private addresses can't slip through.
export function guardedLookup(
  allow: (address: string) => boolean,
  resolve: typeof dnsLookup = dnsLookup,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(
      hostname,
      { family: options.family, hints: options.hints, all: true },
      (error, found) => {
        if (error) return callback(error, "");
        const addresses = found as LookupAddress[];
        if (!addresses.length || addresses.some((a) => !allow(a.address)))
          return callback(new HttpFailure("blocked"), "");
        // Node asks for every address when it tries both IP versions.
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    );
  };
}

const certificate =
  /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH|^ERR_TLS|^ERR_SSL|^EPROTO$/;
function classify(error: unknown) {
  if (error instanceof HttpFailure) return error;
  const code = String((error as NodeJS.ErrnoException)?.code ?? "");
  if (code === "ENOTFOUND" || code === "ENODATA") return new HttpFailure("dns");
  if (code === "EAI_AGAIN") return new HttpFailure("dns_temporary");
  if (certificate.test(code)) return new HttpFailure("tls");
  return new HttpFailure("network");
}

function decoded(response: IncomingMessage): Readable | null {
  const encoding = String(response.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (!encoding || encoding === "identity") return response;
  const inflate =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : null;
  return inflate && response.pipe(inflate);
}

// One POST with a total deadline that covers DNS, connecting, TLS and
// the whole reply. Redirects are returned, never followed, so a key is
// only ever sent to the address it was saved with.
export function post(
  address: string,
  headers: Record<string, string>,
  body: string,
  {
    timeoutMs,
    maxBytes = MAX_REPLY_BYTES,
    client = publicClient,
  }: { timeoutMs: number; maxBytes?: number; client?: HttpClient },
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return reject(new HttpFailure("blocked"));
    }
    const host = bareHost(url);
    // A literal address skips DNS, so check it here.
    if (
      url.protocol !== client.protocol ||
      url.username ||
      url.password ||
      (isIP(host) !== 0 && !client.allow(host))
    )
      return reject(new HttpFailure("blocked"));
    const payload = Buffer.from(body, "utf8");
    let settled = false;
    let stream: Readable | null = null;
    const settle = (error: HttpFailure | null, reply?: HttpReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        stream?.destroy();
        request.destroy();
        reject(error);
      } else resolve(reply!);
    };
    const timer = setTimeout(
      () => settle(new HttpFailure("timeout")),
      timeoutMs,
    );
    let request: ReturnType<typeof https.request>;
    try {
      request = client.request(
        url,
        {
          method: "POST",
          agent: client.agent,
          lookup: guardedLookup(client.allow, client.resolve),
          headers: {
            ...headers,
            "content-length": String(payload.length),
            "accept-encoding": "gzip, deflate, br",
            "user-agent": "WorkBench-Evaluator/1.0",
          },
        },
        (response) => {
          const status = response.statusCode ?? 0;
          const raw = response.headers["retry-after"];
          const retryAfter = (Array.isArray(raw) ? raw[0] : raw) ?? null;
          if (status < 200 || status >= 300) {
            // Error replies are never read or stored.
            response.destroy();
            return settle(null, { status, retryAfter, body: "" });
          }
          if (Number(response.headers["content-length"]) > maxBytes)
            return settle(new HttpFailure("too_large"));
          response.on("error", (error) => settle(classify(error)));
          // The connection closed before the whole reply arrived.
          response.on("close", () => {
            if (!response.complete) settle(new HttpFailure("network"));
          });
          const body = decoded(response);
          if (!body) return settle(new HttpFailure("unreadable"));
          if (body !== response) {
            stream = body;
            body.on("error", () => settle(new HttpFailure("unreadable")));
          }
          const chunks: Buffer[] = [];
          let size = 0;
          body.on("data", (chunk: Buffer) => {
            size += chunk.length;
            // Also stops a small compressed reply that expands hugely.
            if (size > maxBytes) settle(new HttpFailure("too_large"));
            else chunks.push(chunk);
          });
          body.on("end", () =>
            settle(null, {
              status,
              retryAfter,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
    } catch {
      clearTimeout(timer);
      settled = true;
      return reject(new HttpFailure("network"));
    }
    request.on("error", (error) => settle(classify(error)));
    request.end(payload);
  });
}
