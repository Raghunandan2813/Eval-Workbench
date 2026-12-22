import { setTimeout as wait } from "node:timers/promises";
import type { Dataset, Run } from "./db/schema";
import { evaluate, retryPlan } from "./runner";
import { evaluateRequests, requestSizes, requestCapacity } from "./grouped";
import { BATCH_SIZE, MAX_PARALLEL } from "./limits";
import { saveLocal } from "./db/store";

// The file-only demo has no worker. Share one scheduler in this process
// so two submissions cannot each consume the entire per-minute allowance.
let tail = Promise.resolve();
let availableAt = 0;
export function runLocal(
  run: Run,
  items: Dataset["cases"],
  rpm: number,
  concurrency: number,
  placeholders: string[] = [],
) {
  const width = Math.min(concurrency, MAX_PARALLEL, rpm);
  const capacity = requestCapacity(run.mode, width, run.model);
  // Requests read the placeholder names. The saved run record never has them.
  const source = placeholders.length ? { ...run, placeholders } : run;
  const execute = async () => {
    try {
      let lastSave = 0;
      // Each task contains only rows at the same retry depth. A large
      // failed request may need many smaller calls to cover all its rows.
      const tasks = [{ items, start: 0, attempt: 0 }];
      while (tasks.length) {
        const task = tasks[tasks.length - 1];
        const { start, attempt } = task;
        const pending = task.items.slice(start, start + capacity);
        const sizes = requestSizes(source, pending, width, attempt);
        task.start += sizes.reduce((n, k) => n + k, 0);
        if (task.start >= task.items.length) tasks.pop();
        await wait(Math.max(0, availableAt - Date.now()));
        availableAt = Date.now() + Math.ceil((60000 * sizes.length) / rpm);
        const answers = await evaluateRequests(
          source,
          pending,
          sizes,
          evaluate,
        );
        const plans = answers.map((row) => retryPlan(row, attempt));
        const stop = plans.some((p) => p.stop);
        const retry: typeof pending = [];
        answers.forEach(
          ({ retryAfterSeconds, stopRun, transient, ...result }, index) => {
            const plan = plans[index];
            availableAt = Math.max(
              availableAt,
              Date.now() + 1000 * Math.max(plan.delay, plan.cooldown),
            );
            if (plan.delay && !stop) retry.push(pending[index]);
            else run.results.push(result);
          },
        );
        if (retry.length)
          tasks.push({ items: retry, start: 0, attempt: attempt + 1 });
        run.status = stop
          ? "failed"
          : tasks.at(-1)?.attempt
            ? "retrying"
            : "running";
        if (
          run.status !== "running" ||
          run.results.length <= BATCH_SIZE ||
          Date.now() - lastSave >= 15000
        ) {
          saveLocal(run);
          lastSave = Date.now();
        }
        if (stop) return;
      }
      run.status = "completed";
    } catch {
      run.status = "failed";
    }
    saveLocal(run);
  };
  tail = tail.then(execute, execute);
  return tail;
}
