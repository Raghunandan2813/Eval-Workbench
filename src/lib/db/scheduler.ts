import postgres from "postgres";
import { setTimeout as wait } from "node:timers/promises";
import { MAX_PARALLEL } from "../limits";
import type { evaluate } from "../runner";
import type { Database } from "./store";
import {
  claim,
  processJob,
  readyRuns,
  type Candidate,
  type WorkerScope,
} from "./queue";
import { runChannel } from "./queue-status";
import { recordScan } from "./worker-health";
import { createQuestionCache } from "./question-cache";

// One waiter per process, even with many active calls. Keep a signal that
// arrives between the queue read and sleep, and coalesce bursts of signals.
export function workerWake() {
  let pending = false;
  let resume: (() => void) | undefined;
  function wake() {
    if (resume) resume();
    else pending = true;
  }
  function sleep(ms?: number) {
    if (pending) {
      pending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer =
        ms === undefined ? undefined : setTimeout(() => resume?.(), ms);
      resume = () => {
        clearTimeout(timer);
        resume = undefined;
        resolve();
      };
    });
  }
  return { wake, sleep };
}

// Do not print URLs, keys, query parameters or error messages: drizzle puts
// the query and its values in the message. A bare code such as ECONNREFUSED,
// ENETUNREACH or 28P01 is safe and enough to diagnose a new host.
export function codeOf(error: unknown) {
  const { code, cause } = Object(error);
  const value = typeof code === "string" ? code : Object(cause).code;
  return typeof value === "string" && /^[A-Z0-9_]{2,40}$/.test(value)
    ? ` (${value})`
    : "";
}

// LISTEN needs its own persistent session. A missing or unavailable
// listener must never prevent the normal queue scan or retry schedule.
function listen(
  url: string | undefined,
  wake: () => void,
  log: (line: string) => void,
) {
  if (!url) return;
  try {
    if (new URL(url).port === "6543") {
      log(
        "Instant wake-up is off: WORKER_LISTEN_URL must use port 5432, not 6543.",
      );
      return;
    }
    const client = postgres(url, {
      max: 1,
      connect_timeout: 5,
      prepare: false,
    });
    // The polling fallback is also active during reconnects.
    void client.listen(runChannel, wake, wake).then(
      () => log("Instant wake-up is on."),
      (error) =>
        log(
          `Instant wake-up is off${codeOf(error)}. Checking for new runs every second instead.`,
        ),
    );
    return client;
  } catch {
    log("Instant wake-up is off: WORKER_LISTEN_URL is not a valid address.");
  }
}

type Options = {
  width: number;
  signal: AbortSignal;
  listenUrl?: string;
  // Other work in this process that the same signal wakes up.
  onWake?: () => void;
  scope?: WorkerScope;
  infer?: typeof evaluate;
  // Status lines for the host's log, only when something changes.
  log?: (line: string) => void;
};

export async function runWorker(
  conn: Database,
  { width, signal, listenUrl, onWake, scope, infer, log: print }: Options,
) {
  if (!Number.isInteger(width) || width < 1 || width > MAX_PARALLEL)
    throw Error("Invalid worker concurrency");
  if (signal.aborted) return;
  const log = (line: string) => {
    if (!signal.aborted) print?.(line);
  };
  // Unknown until the first queue scan, then whether the last one worked.
  let reachable: boolean | undefined;
  const { wake, sleep } = workerWake();
  const signaled = () => {
    wake();
    onWake?.();
  };
  const listener = listen(listenUrl, signaled, log);
  signal.addEventListener("abort", wake);
  const active = new Map<string, Promise<void>>();
  const cache = createQuestionCache();
  let occupied = 0;
  let activeUntil = 0;
  let nextPulse = 0;
  let pulse: Promise<void> | undefined;

  async function dispatch(target: Candidate, slots: number) {
    try {
      const job = await claim(conn, slots, target, scope, cache);
      if (!job) {
        // Another replica claimed this run or spent the last minute slot.
        await wait(50 + Math.random() * 100);
        return;
      }
      // A large request or a partial batch often needs fewer calls than
      // its allocation. Let other owners use the spare capacity right away.
      if (job.sizes.length < slots) {
        occupied -= slots - job.sizes.length;
        slots = job.sizes.length;
        wake();
      }
      await processJob(conn, job, infer, cache);
    } catch {
      // A failed lease can be recovered. Leave other batches running.
      await wait(1000);
    } finally {
      occupied -= slots;
      active.delete(target.owner);
      activeUntil = Date.now() + 20000;
      wake();
    }
  }

  try {
    while (!signal.aborted) {
      const free = width - occupied;
      if (!free) {
        await sleep();
        continue;
      }
      let plan: Candidate[];
      try {
        plan = await readyRuns(conn, free, [...active.keys()], scope);
      } catch (error) {
        if (reachable !== false)
          log(
            `Cannot read the run queue${codeOf(error)}. Retrying every 5 seconds.`,
          );
        reachable = false;
        // A database outage must not create a hot retry loop.
        await wait(5000, undefined, { signal }).catch(() => {});
        continue;
      }
      if (signal.aborted) break;
      if (!reachable)
        log(
          reachable === false
            ? "Connected to the database again."
            : "Connected to the database. Waiting for runs.",
        );
      reachable = true;
      // Only signal readiness after a successful queue scan. A slow or
      // failed health write must never hold up claims or create a backlog.
      if (!pulse && performance.now() >= nextPulse) {
        cache?.expire();
        nextPulse = performance.now() + 30_000;
        pulse = recordScan(conn, scope ?? "all")
          .catch(() => {})
          .finally(() => {
            pulse = undefined;
          });
      }
      if (!plan.length) {
        await sleep(
          active.size || Date.now() < activeUntil
            ? 250 + Math.random() * 200
            : 650 + Math.random() * 250,
        );
        continue;
      }
      // One batch per owner per process. Reserve all call slots before
      // starting asynchronous claims, including those awaiting a DB connection.
      for (const [i, target] of plan.entries()) {
        const slots =
          Math.floor(free / plan.length) + Number(i < free % plan.length);
        occupied += slots;
        active.set(target.owner, dispatch(target, slots));
      }
    }
  } finally {
    signal.removeEventListener("abort", wake);
    await Promise.allSettled(active.values());
    await pulse;
    await listener?.end({ timeout: 1 });
  }
}
