// Worker only. Opens the files of one review and runs its rule set in a thread
// of its own. A file that is made to be endless only ends this thread, and the
// model calls of other people go on beside it.
import { parentPort } from "node:worker_threads";
import { readContents, Unreadable } from "./file-reader";
import type { Slots } from "./retail-inventory";
import { ruleSet, slotsOf, type Found, type Frozen } from "./review";

export type ThreadJob = {
  task: Pick<Frozen, "spec" | "files">;
  // The contents by name, without a file that ended an earlier thread.
  data: Map<string, Uint8Array>;
  rules: boolean;
};
async function run({ task, data, rules }: ThreadJob) {
  // Each result leaves the thread at once, so it's safe if a later file ends it.
  const post = (found: Found[]) => parentPort!.postMessage(found);

  const opened: { [name: string]: Slots[string]["read"] } = {};
  for (const [name, bytes] of data)
    try {
      opened[name] = await readContents(name, Buffer.from(bytes));
      const reason = `It opens. ${opened[name].about}.`;
      post([{ rule: "F-01", place: name, conclusion: "pass", reason }]);
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      const none = {
        execution: "unsupported",
        conclusion: "untested",
      } as const;
      post([{ rule: "F-01", place: name, ...none, reason: e.message }]);
    }

  const set = ruleSet(task.spec.rules);
  if (rules && set) {
    const slots = slotsOf(task).map(({ slot, file }) => ({
      ...{ id: slot.id, name: file?.name ?? "" },
      read: opened[file?.name ?? ""],
    }));
    const closed = slots.find((s) => !s.read);
    // Too slow or too large this time isn't the same as unreadable for good.
    const execution = data.has(closed?.name ?? "") ? "unsupported" : "failed";
    post(
      closed
        ? set.rules.map((r) => ({
            ...{ rule: r.id, execution, conclusion: "untested" },
            reason: `It needs “${closed.name}”, which couldn’t be opened.`,
          }))
        : set.check(
            Object.fromEntries(slots.map(({ id, ...file }) => [id, file])),
            task.spec,
          ),
    );
  }
}
// One job, and then the thread ends. A mistake in here ends it early, which
// review-worker.ts notices.
parentPort!.once("message", run);
