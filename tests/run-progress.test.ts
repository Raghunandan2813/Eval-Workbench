import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { watchRun } from "../src/lib/run-progress";

function tab(
  t: TestContext,
  initial: Parameters<typeof watchRun>[1] = { status: "queued", count: 0 },
) {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: page,
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const labels: string[] = [];
  const refresh = t.mock.fn();
  const stop = watchRun("r-1", initial, (s) => labels.push(s), refresh);
  t.after(() => {
    stop();
    Reflect.deleteProperty(globalThis, "document");
  });
  return {
    labels,
    refresh,
    stop,
    show(visible: boolean) {
      page.visibilityState = visible ? "visible" : "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
    },
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test("the last grouped request can complete without waiting five more seconds", async (t) => {
  const view = tab(t, { status: "running", count: 1000, finalGroup: true });
  const get = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ status: "completed", count: 2000 }),
  );
  await view.tick(650);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(view.refresh.mock.callCount(), 1);
});

test("a retry still backs off when the remaining rows fit one group", async (t) => {
  const view = tab(t, { status: "retrying", count: 1000, finalGroup: true });
  const get = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ status: "retrying", count: 1000 }),
  );
  await view.tick(4999);
  assert.equal(get.mock.callCount(), 0);
  await view.tick(1);
  assert.equal(get.mock.callCount(), 1);
});

test("quick runs change the label locally and refresh results once", async (t) => {
  const view = tab(t);
  const responses = [
    { status: "running", count: 0 },
    { status: "completed", count: 10 },
  ];
  const get = t.mock.method(globalThis, "fetch", async () =>
    Response.json(responses.shift()),
  );
  await view.tick(650);
  assert.deepEqual(view.labels, ["running"]);
  assert.equal(view.refresh.mock.callCount(), 0);
  await view.tick(650);
  assert.equal(view.refresh.mock.callCount(), 1);
  view.stop();
  await view.tick(15000);
  assert.equal(get.mock.callCount(), 2);
});

test("hidden tabs pause, cancel stale requests and check immediately on return", async (t) => {
  const view = tab(t);
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const get = t.mock.method(
    globalThis,
    "fetch",
    async (_: unknown, options: RequestInit) => {
      if (signal) return Response.json({ status: "failed", count: 0 });
      signal = options.signal;
      return new Promise<Response>((r) => {
        resolve = r;
      });
    },
  );
  await view.tick(650);
  await view.tick(5000);
  assert.equal(get.mock.callCount(), 1);
  view.show(false);
  assert.equal(signal?.aborted, true);
  await view.tick(30000);
  assert.equal(get.mock.callCount(), 1);
  view.show(true);
  resolve(Response.json({ status: "running", count: 0 }));
  await view.tick(0);
  assert.deepEqual(view.labels, []);
  assert.equal(view.refresh.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 2);
});

test("slow queues back off and a network error cannot strand a tab", async (t) => {
  const view = tab(t);
  let count = 0;
  const get = t.mock.method(globalThis, "fetch", async () => {
    if (++count === 1) throw Error("offline");
    return Response.json(
      count < 6
        ? { status: "queued", count: 0 }
        : { status: "running", count: 20 },
    );
  });
  for (const delay of [650, 850, 1400, 2500, 4000, 9999])
    await view.tick(delay);
  assert.equal(get.mock.callCount(), 5);
  await view.tick(1);
  assert.equal(view.refresh.mock.callCount(), 1);
});
