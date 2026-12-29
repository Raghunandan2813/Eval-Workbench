import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canAccept,
  cleanSpec,
  conclude,
  kept,
  plan,
  readDirections,
  specProblem,
  stateOf,
  type Finding,
  type Frozen,
} from "../src/lib/review";
import { roles } from "./retail-pack";
import { plainSpec, spec, text } from "./review-setup";

const frozen = (over: Partial<Frozen> = {}): Frozen => {
  const files = Object.entries(roles).map(([name, slot]) => ({
    ...{
      name,
      golden: slot === "golden",
      size: 10,
      tokens: 1,
      hash: "h" + slot,
    },
  }));
  return { ...text, spec, files, ...over };
};
const instantly = (over: Partial<Frozen> = {}) => {
  const all = plan(frozen(over)).filter((c) => c.result);
  return (id: string) => all.find((c) => c.id === id)!.result!;
};

test("every check is planned before the first one runs, also those that can't run yet", () => {
  const all = plan(frozen());
  const ids = all.map((c) => c.id + c.place);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(all.filter((c) => c.id === "F-01").length, 7);
  assert.equal(all.filter((c) => c.id.startsWith("RI-")).length, 12);
  assert.ok(all.every((c) => c.version >= 1 && c.title && c.severity));
  // Nothing about the files is claimed before the worker has opened them.
  assert.ok(all.every((c) => !/^(F-01|RI-)/.test(c.id) || !c.result));
  for (const id of ["Q-01", "P-01", "S-01", "E-01", "U-01", "D-01"]) {
    const { result } = all.find((c) => c.id === id)!;
    assert.equal(result!.execution, "unsupported");
    assert.equal(result!.conclusion, "untested");
  }
  // A picture has no reader, and says so at once.
  const files = [
    { name: "a.png", golden: false, size: 1, tokens: 1, hash: "h" },
  ];
  const [picture] = plan(frozen({ files, spec: plainSpec })).filter(
    (c) => c.id === "F-01",
  );
  assert.match(picture.result!.reason, /can’t open PNG files/);
  // No rule set is ever used that nobody chose.
  assert.ok(
    !plan(frozen({ spec: plainSpec })).some((c) => c.id.startsWith("RI-")),
  );
});

test("the texts are checked without an AI", () => {
  const good = instantly();
  for (const id of ["T-01", "T-02", "T-03", "T-04", "R-01", "R-02", "F-02"])
    assert.equal(good(id).conclusion, "pass", id);
  const cases: [string, string, Partial<Frozen>, string][] = [
    ["T-01", "fail", { golden: "", files: [] }, "Write your golden answer"],
    ["T-02", "fail", { spec: { ...spec, deliverable: "" } }, "Nobody can tell"],
    ["T-03", "review", { golden: "Total: [insert total]" }, "unfinished"],
    [
      "T-04",
      "review",
      { prompt: "Use old-list.csv and deliveries.xml." },
      "names files",
    ],
    // The other file with this ending isn't the one that is asked for.
    [
      "T-04",
      "review",
      { prompt: "Read “opening count.csv”, not early count.csv." },
      "names files",
    ],
    [
      "T-04",
      "pass",
      { prompt: "Read “opening\ncount.csv” and in/Catalog.json." },
      "Every file",
    ],
    // Lines without points are reported, and break nothing else.
    [
      "T-01",
      "fail",
      { rubric: "+5 Gives the total\nNames the shop\n+3" },
      "“Names the shop” needs points",
    ],
    ["R-01", "fail", { rubric: "+5 Says it.\n+2 says  it" }, "more than once"],
    [
      "R-01",
      "pass",
      { rubric: "+5 Uses x + y.\n+5 Uses x - y.\n+1 Over 5%\n+1 Over 5" },
      "^4 different lines",
    ],
    [
      "R-02",
      "review",
      { spec: { ...spec, proof: ["RI-02", "", ""] } },
      "checks 2 of 3",
    ],
    ["F-02", "fail", { spec: { ...spec, roles: {} } }, "can’t run without"],
  ];
  for (const [id, conclusion, over, reason] of cases) {
    const found = instantly(over)(id);
    assert.equal(found.conclusion, conclusion, id);
    assert.match(found.reason, new RegExp(reason), id);
  }
  for (const [i, name] of ["old-list.csv", "count.csv"].entries())
    assert.deepEqual(
      instantly(cases[3 + i][2])("T-04").examples!.map((e) => e[1]),
      ["a file called " + name],
    );
  const { examples } = instantly({ ...cases[6][2], spec: plainSpec })("R-02");
  assert.deepEqual(
    examples!.map((e) => e[2]),
    ["Gives the total", "Names the shop", "+3"],
  );
  // Without its files, a rule set doesn't start.
  const missing = plan(frozen({ spec: { ...spec, roles: {} } }));
  assert.ok(
    missing
      .filter((c) => c.id.startsWith("RI-"))
      .every((c) => c.result?.execution === "unsupported"),
  );
});

test("a conclusion is never better than its evidence", () => {
  const f = (over: Partial<Finding>): Finding => ({
    ...{
      id: "X",
      title: "x",
      part: "ready",
      severity: "major",
      required: true,
    },
    ...{ place: "", version: 1, execution: "done", conclusion: "pass" },
    ...{ reason: "", suggestion: "", examples: [], count: 0 },
    ...{ acceptedAt: null, acceptedNote: null },
    ...over,
  });
  const pass = f({});
  const fail = f({ conclusion: "fail" });
  const open = f({ conclusion: "review" });
  const accepted = f({
    conclusion: "review",
    acceptedAt: "now",
    acceptedNote: "why",
  });
  const untested = f({ execution: "unsupported", conclusion: "untested" });
  const failed = f({ execution: "failed", conclusion: "untested" });
  const waiting = f({ execution: "waiting", conclusion: "untested" });
  const cases: [Finding[], string][] = [
    [[], "untested"],
    [[pass, pass], "pass"],
    [[pass, accepted], "accepted"],
    [[pass, accepted, open], "review"],
    [[pass, open, untested], "untested"],
    [[pass, failed], "untested"],
    [[untested, fail], "fail"],
    [[fail, waiting], "checking"],
    // Not required, so its gap doesn't count.
    [[pass, { ...untested, required: false }], "pass"],
  ];
  for (const [list, state] of cases) assert.equal(conclude(list), state);
  assert.equal(stateOf(accepted), "accepted");
  assert.ok(canAccept(open));
  for (const no of [
    pass,
    fail,
    untested,
    failed,
    waiting,
    accepted,
    { ...open, severity: "critical" as const },
  ])
    assert.ok(!canAccept(no));
});

test("what the form sends is cut down to what fits the task", () => {
  assert.deepEqual(
    readDirections(" reserve > shelf \n\nBack room -> Bay\na to b"),
    [
      ["RESERVE", "SHELF"],
      ["BACK ROOM", "BAY"],
      ["A", "B"],
    ],
  );
  for (const wrong of [
    "RESERVE",
    "A > B > C",
    "> B",
    "A >",
    "x > y\n".repeat(21),
  ])
    assert.equal(readDirections(wrong), null, wrong);
  assert.deepEqual(readDirections(""), []);
  const files = frozen().files;
  const sent = {
    ...spec,
    // A golden file as an input, and files and rules that don't exist.
    roles: {
      ...roles,
      "handoff.xlsx": "opening",
      "x.csv": "closing",
      "catalog.json": "constructor",
    },
    proof: ["RI-02", "RI-99", "T-01", "RI-03"],
  };
  const clean = cleanSpec(sent, { rubric: text.rubric, files });
  assert.ok(
    !(
      "handoff.xlsx" in clean.roles ||
      "x.csv" in clean.roles ||
      "catalog.json" in clean.roles
    ),
  );
  assert.deepEqual(clean.proof, ["RI-02", "", ""]);
  // Without a rule set, nothing of one is left.
  assert.deepEqual(
    cleanSpec(
      { ...sent, rules: "constructor" },
      { rubric: text.rubric, files },
    ),
    {
      ...{
        deliverable: spec.deliverable,
        rules: "",
        roles: {},
        directions: [],
        repair: false,
      },
      proof: ["", "", ""],
    },
  );
  assert.equal(specProblem(spec), "");
  assert.match(
    specProblem({ ...spec, deliverable: "x".repeat(301) }),
    /300 characters/,
  );
  assert.match(
    specProblem({ ...spec, roles: { a: "opening", b: "opening" } }),
    /only one file as “Opening count”/,
  );
  const result = kept({
    ...{ rule: "x", conclusion: "fail", reason: "a\0b\ud800" },
    examples: Array.from({ length: 30 }, () => ["w", "e".repeat(5000), "f"]),
  });
  assert.equal(result.reason, "ab\ufffd");
  assert.equal(result.examples.length, 10);
  assert.equal(result.examples[0][1].length, 200);
  assert.equal(result.count, 30);
});
