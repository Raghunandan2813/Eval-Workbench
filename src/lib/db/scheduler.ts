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
function workerWake() {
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

// LISTEN needs its own persistent session. A missing or unavailable
// listener must never prevent the normal queue scan or retry schedule.
function listen(url: string | undefined, wake: () => void) {
  if (!url) return;
  try {
    if (new URL(url).port === "6543") return;
    const client = postgres(url, {
      max: 1,
      connect_timeout: 5,
      prepare: false,
    });
    void client.listen(runChannel, wake, wake).catch(() => {
      // The polling fallback is also active during reconnects.
    });
    return client;
  } catch {
    // Do not print URLs, keys, query parameters or connection errors.
  }
}

type Options = {
  width: number;
  signal: AbortSignal;
  listenUrl?: string;
  scope?: WorkerScope;
  infer?: typeof evaluate;
};

export async function runWorker(
  conn: Database,
  { width, signal, listenUrl, scope, infer }: Options,
) {
  if (!Number.isInteger(width) || width < 1 || width > MAX_PARALLEL)
    throw Error("Invalid worker concurrency");
  if (signal.aborted) return;
  const { wake, sleep } = workerWake();
  const listener = listen(listenUrl, wake);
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
      } catch {
        // A database outage must not create a hot retry loop.
        await wait(5000, undefined, { signal }).catch(() => {});
        continue;
      }
      if (signal.aborted) break;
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
