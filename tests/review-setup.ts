// What the tests of Review task share: a made-up task and a database of its own.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./database";
import { claimReview, runReview } from "../src/lib/db/review-worker";
import { getReview } from "../src/lib/db/reviews";
import { saveTask } from "../src/lib/db/tasks";
import { stateOf, type Spec } from "../src/lib/review";
import type { TaskText } from "../src/lib/task";
import { directions, pack, roles, small, type PackFile } from "./retail-pack";

export const text: TaskText = {
  title: "Stock handoff",
  sector: "Retail Trade",
  prompt: "Compare the two counts and write handoff.xlsx for the next shift.",
  golden: "See the workbook.",
  rubric:
    "+5 Has one row for each record.\n+3 Says what stays open.\n-4 Turns a missing receipt into 0.",
};
export const spec: Spec = {
  deliverable: "An Excel workbook, handoff.xlsx, with one row for each record",
  rules: "retail-inventory",
  ...{ roles, directions, repair: false },
  proof: ["RI-02", "RI-06", "RI-04"],
};
// Without a rule set.
export const plainSpec: Spec = {
  ...{ deliverable: "A short note", rules: "", roles: {}, directions: [] },
  ...{ repair: false, proof: [] },
};
export const live = new AbortController().signal;
export const stored = (files: PackFile[]) =>
  files.map((f) => ({ size: f.data.length, tokens: 1, ...f }));
export type Saved = { id: string; changedAt: string };

export async function setup() {
  const { pg, conn } = await fixture();
  const normal = await pack(small);
  // One changed cell in the golden workbook.
  const wrong = await pack(small, {
    change: (rows) => rows.map((r, i) => (i === 3 ? { ...r, closing: 13 } : r)),
  });
  const save = async (
    owner: string,
    from: Saved,
    over: Partial<TaskText>,
    files: PackFile[],
  ): Promise<Saved> => {
    const saved = await saveTask(
      conn,
      owner,
      { id: from.id, seen: from.changedAt, nonce: randomUUID() },
      { ...text, ...over },
      false,
      stored(files),
    );
    assert.ok("id" in saved, JSON.stringify(saved));
    return saved;
  };
  return {
    ...{ pg, conn, normal, wrong },
    golden: (files: PackFile[]) => files.filter((f) => f.golden),
    newTask: (owner: string, files = normal, over: Partial<TaskText> = {}) =>
      save(owner, { id: "", changedAt: "" }, over, files),
    edit: (
      owner: string,
      task: Saved,
      over: Partial<TaskText>,
      files: PackFile[] = [],
    ) => save(owner, task, over, files),
    // Everything in line, one after the other.
    async work(maxMs?: number) {
      const done = [];
      for (let claim; (claim = await claimReview(conn)); )
        done.push(await runReview(conn, claim, live, maxMs));
      return done;
    },
    async count(from: string) {
      const { rows } = await pg.query(`select count(*)::int as n from ${from}`);
      return (rows[0] as { n: number }).n;
    },
    async report(owner: string, id: string, number?: number) {
      const view = (await getReview(conn, owner, id, number))!;
      const all = view.findings;
      return {
        ...view,
        of: (state: string) =>
          all
            .filter((f) => stateOf(f) === state)
            .map((f) => f.id + (f.place && ":" + f.place)),
        rule: (rule: string) => all.find((f) => f.id === rule)!,
      };
    },
  };
}
