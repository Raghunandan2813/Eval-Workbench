import { cookies } from "next/headers";
import type { Metadata } from "next";
import { publicMetadata, websiteJson } from "@/lib/seo";
import { notFound } from "next/navigation";
import { after } from "next/server";
import Form from "next/form";
import { WorkspaceLink as Link, CompareForm, PageJump } from "../navigation";
import { Shell } from "../shell";
import { Brand } from "../brand";
import { MENU_COOKIE } from "../menu";
import { Submit } from "../submit";
import { Theme } from "../theme";
import {
  ArrowRight,
  BookOpen,
  ChevronRight,
  Plus,
  Play,
  Database,
  GitCompareArrows,
  LayoutDashboard,
  History,
  ClipboardCheck,
  Clock3,
  Boxes,
  KeyRound,
  Download,
  Bot,
  TriangleAlert,
  CircleAlert,
  CircleCheck,
  Equal,
  Workflow,
  LockKeyhole,
  HardDrive,
  Search,
  Swords,
  X,
} from "lucide-react";
import { account, googleEnabled, guestVisitor, siteOrigin } from "@/lib/auth";
import { Login } from "../login";
import { Landing } from "../landing";
import { guestAccess, guestTimeLeft } from "@/lib/guest";
import { sweepGuestsSometimes } from "@/lib/db/guests";
import { signOut } from "../session";
import {
  workspace,
  dailyQuota,
  providerRates,
  db,
  CHART_RUNS,
} from "@/lib/db/store";
import { accountsFullMessage } from "@/lib/db/accounts";
import { monthlyLimitUsd, monthSpendUsd } from "@/lib/db/spend";
import { aiRunModel } from "@/lib/ai-models";
import { keyOptions, keysEnabled } from "@/lib/db/provider-keys";
import { KeySettings } from "../keys";
import { connectionList } from "@/lib/db/connections";
import { listTokens } from "@/lib/db/tokens";
import { ciChoices } from "@/lib/db/ci";
import { TokenForm, TokenList, WorkflowBuilder } from "../ci";
import { CiHelp } from "../ci-help";
import { API_RPM, MAX_TOKENS } from "@/lib/ci";
import { connectionHost, formatLabels, CHATBOT_RPM } from "@/lib/connections";
import {
  ConnectionForm,
  ConnectionTest,
  DeleteConnection,
} from "../connections";
import { BATCH_SIZE, groupLimit } from "@/lib/limits";
import { describeDecision } from "@/lib/decisions";
import { revisionNumber } from "@/lib/review";
import { timeEstimate } from "@/lib/quota";
import type { Run, Dataset, Measures, TableColumns } from "@/lib/db/schema";
import {
  compare,
  stats,
  measures,
  runCost,
  formatCost,
  verdict,
  instantGraders,
  isUploaded,
  isChatbot,
  chatbotModel,
  modelLabel,
  runModelName,
  geminiModel,
  decisionModel,
  modelRate,
  countChanges,
  uploadedPrefix,
  type ChangeCounts,
  type Verdict,
} from "@/lib/eval";
import {
  correctAnswers,
  rowAnswerCells,
  rowInputs,
  rowOutputs,
} from "@/lib/columns";
import { placeholderNames } from "@/lib/prompt";
import {
  MAX_FILTER_TEXT,
  filterParams,
  isFiltered,
  readFilter,
  statusChoices,
  type RunFilter,
} from "@/lib/run-filter";
import { rowReason, type RowState } from "@/lib/why";
import { Upload, NewRun, RunProgress, GradeOutputs } from "../forms";
import { RowDialogs } from "../row-dialogs";
import { AiTests } from "../ai-tests";
import { Tasks } from "../tasks";
import {
  LatencyChart,
  PassRateChart,
  Tiles,
  type ModelLatency,
} from "../dashboard";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// The side menu: evaluation pages first, then questions and tasks to write,
// then the pages that connect WorkBench to chatbots, providers and CI.
const menu = [
  [
    "Evaluate",
    [
      ["", "Overview", LayoutDashboard],
      ["datasets", "Datasets", Database],
      ["runs", "Runs", History],
      ["compare", "Compare", GitCompareArrows],
    ],
  ],
  [
    "Write",
    [
      ["ai-tests", "Test against AI", Swords],
      ["tasks", "Tasks", ClipboardCheck],
    ],
  ],
  [
    "Connect",
    [
      ["connections", "Connections", Bot],
      ["keys", "API keys", KeyRound],
      ["ci", "CI/CD", Workflow],
    ],
  ],
  // A page of its own, open to everyone: /guide.
  ["Help", [["guide", "Guide", BookOpen]]],
] as const;
// The pages a visitor's free try opens: the Evaluate group of the menu.
const guestPages = ["", "datasets", "runs", "compare"];
// The menu groups it shows.
const guestMenu = new Set(["Evaluate", "Help"]);
// A chatbot run shows the connection name saved when it started.
const model = (r: Run) =>
  runModelName(r) +
  (r.mode === "large"
    ? " · Large group"
    : r.mode === "grouped"
      ? " · Grouped"
      : "");
const isSample = (r: Run) => r.id.startsWith("sample");
const runId = (r: Run) =>
  isSample(r) ? "Sample " + r.id.slice(-1) : "Run " + r.id.slice(2, 9);
// The version label given when the run started, or else its ID.
const name = (r: Run) => r.settings?.label || runId(r);
// The Runs page, keeping a filter.
const runsHref = (f: RunFilter) => {
  const query = new URLSearchParams(filterParams(f)).toString();
  return "/runs" + (query ? "?" + query : "");
};
const ms = (value: number | null) =>
  value === null ? "—" : value.toLocaleString("en-US") + " ms";
const num = (n: number) => n.toLocaleString("en-US");
const grader = (r: Run) =>
  r.grader === "score"
    ? "Rubric score"
    : (instantGraders[r.grader as keyof typeof instantGraders] ?? r.grader);
// The grader setting saved with a graded upload, such as a tolerance.
function instantSetting(r: Run) {
  try {
    const s = JSON.parse(r.prompt) as {
      tolerance?: number;
      threshold?: number;
    };
    if (r.grader === "number") return ` Tolerance ±${s.tolerance ?? 0}.`;
    if (r.grader === "fuzzy")
      return ` Minimum similarity ${Math.round((s.threshold ?? 0.8) * 100)}%.`;
  } catch {}
  return "";
}
// What a model run reads from a multi-column dataset.
function modelNote(c: TableColumns) {
  return (
    [
      c.answers.length > 1 &&
        "Model runs and graded uploads accept any correct answer in each row.",
      c.outputs.length > 0 &&
        "To grade the uploaded outputs without a model, open the dataset.",
    ]
      .filter(Boolean)
      .join(" ") || undefined
  );
}
function Answers({ list }: { list: string[] }) {
  if (list.length < 2) return list[0] ?? null;
  return (
    <ul className="answers">
      {list.map((answer, i) => (
        <li key={i}>{answer}</li>
      ))}
    </ul>
  );
}
// A date and time from the database, the same for every visitor.
const utc = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }) + " UTC";
// How other tools use the CI/CD API.
function ApiHelp({ site }: { site: string }) {
  const api = site + "/api/v1/runs";
  return (
    <>
      <p>
        Send every request with the header{" "}
        <code>Authorization: Bearer &lt;token&gt;</code>. An account can make{" "}
        {API_RPM} requests a minute. The IDs are in the address of each dataset,
        connection and run page, and in the workflow file.
      </p>
      <dl className="api-list">
        <dt>
          <code>POST {api}</code>
        </dt>
        <dd>
          Starts a chatbot run. Send JSON like{" "}
          <code>{'{"dataset": "d-…", "connection": "…", "label": "v2"}'}</code>.
          Add <code>&quot;prompt&quot;</code> to change the message, which is
          each row’s input by default, and <code>&quot;grader&quot;</code>:
          exact, contains (the default) or json_valid. With an{" "}
          <code>Idempotency-Key</code> header, a retry returns the same run.
          Answers 201 with the run’s <code>id</code> and <code>url</code>.
        </dd>
        <dt>
          <code>GET {api}/&lt;id&gt;</code>
        </dt>
        <dd>The run’s progress and pass rate, as JSON.</dd>
        <dt>
          <code>
            GET {api}/&lt;id&gt;/check?min_pass_rate=80&amp;baseline=&lt;run
            id&gt;
          </code>
        </dt>
        <dd>
          Answers 200 when the run passed, 202 while it’s still going and 422
          when it failed, with the reasons as text. Both settings are optional.
        </dd>
      </dl>
    </>
  );
}
function Heading({
  title,
  children,
}: {
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex justify-between items-center flex-wrap gap-4 mb-6">
      <h1>{title}</h1>
      <div className="flex gap-3">{children}</div>
    </div>
  );
}
function Table({
  labels,
  children,
}: {
  labels: React.ReactNode[];
  children: React.ReactNode;
}) {
  return (
    <div className="panel overflow-auto">
      <table>
        <thead>
          <tr>
            {labels.map((l, i) => (
              <th key={i}>{l}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
function CasePages({
  page,
  total,
  path,
  params = {},
}: {
  page: number;
  total: number;
  path: string;
  params?: Record<string, string>;
}) {
  const last = Math.ceil(total / BATCH_SIZE);
  if (page > Math.max(last, 1)) notFound();
  if (last <= 1) return null;
  const href = (n: number) =>
    path + "?" + new URLSearchParams({ ...params, page: String(n) });
  const fmt = (n: number) => n.toLocaleString("en-US");
  return (
    <div className="case-pages">
      <small>
        Cases {fmt((page - 1) * BATCH_SIZE + 1)}–
        {fmt(Math.min(page * BATCH_SIZE, total))} of {fmt(total)}
      </small>
      {page > 1 && (
        <Link className="accent" href={href(page - 1)}>
          Previous
        </Link>
      )}
      <PageJump path={path} params={params} page={page} last={last} />
      {page < last && (
        <Link className="accent" href={href(page + 1)}>
          Next
        </Link>
      )}
    </div>
  );
}
// The run page adds response times and the cost. The overview card keeps
// the shorter list, with the average latency.
function Metrics({ run, detail = false }: { run: Run; detail?: boolean }) {
  const s = stats(run);
  const m = detail ? measures(run) : null;
  const cost = runCost(run, m);
  // Graded uploads have no requests, latency or tokens.
  const items = isUploaded(run.model)
    ? [
        ["Overall pass rate", s.completed ? s.rate + "%" : "—"],
        ["Correct answers", s.passed + " / " + s.answered],
        ["Failed", (s.answered - s.passed).toLocaleString("en-US")],
        ["Rows graded", s.completed.toLocaleString("en-US")],
      ]
    : [
        ["Overall pass rate", s.completed ? s.rate + "%" : "—"],
        ["Correct answers", s.passed + " / " + s.answered],
        ["Answer accuracy", s.accuracy === null ? "—" : s.accuracy + "%"],
        ["Request errors", String(s.errors)],
        // The typical answer time, and the time 95% of answers beat.
        ...(m
          ? [
              ["Median latency", ms(m.median)],
              ["P95 latency", ms(m.p95)],
            ]
          : [["Avg. latency", s.answered ? s.latency + " ms" : "—"]]),
        ["Total tokens", s.tokens.toLocaleString("en-US")],
        ...(cost === null ? [] : [["Estimated cost", formatCost(cost)]]),
      ];
  return (
    // Eight numbers still fit on one line of a laptop screen.
    <div className={items.length > 6 ? "metrics dense" : "metrics"}>
      {items.map(([label, v]) => (
        <div key={label}>
          <small>{label}</small>
          <b>{v}</b>
        </div>
      ))}
    </div>
  );
}
// One row in a side panel: the whole question, the answers and why it
// passed or failed. RowDialogs opens it as a modal dialog.
function RowPanel({
  id,
  run,
  row,
  result,
  state,
  columns,
}: {
  id: string;
  run: Run;
  row: Dataset["cases"][number];
  result: Run["results"][number] | undefined;
  state: RowState;
  // A multi-column dataset's columns, so every input is shown.
  columns?: TableColumns | null;
}) {
  const accepted = correctAnswers(row);
  const inputs = rowInputs(row);
  const score = run.grader === "score";
  const field = (
    key: string,
    label: string,
    value: React.ReactNode,
    className?: string,
  ) => (
    <div key={key}>
      <dt>{label}</dt>
      <dd className={className}>{value}</dd>
    </div>
  );
  return (
    <dialog id={id} aria-labelledby={id + "-title"} className="row-panel">
      <div className="row-panel-body">
        <div className="row-panel-head">
          <h2 id={id + "-title"}>
            Row {(row.position + 1).toLocaleString("en-US")}
          </h2>
          <form method="dialog">
            <button className="icon-button" aria-label="Close" title="Close">
              <X aria-hidden />
            </button>
          </form>
        </div>
        <div className="row-panel-status">
          <span className={state}>{state}</span>
          <small>
            {[result && !isUploaded(run.model) && ms(result.latency), name(run)]
              .filter(Boolean)
              .join(" · ")}
          </small>
        </div>
        <dl>
          {columns
            ? columns.inputs.map((label, k) =>
                field("input" + k, label, inputs[k] || "—"),
              )
            : field("input", "Question", row.input || "—")}
          {field(
            "expected",
            score
              ? "Expected (unused)"
              : accepted.length > 1
                ? "Correct answers"
                : "Expected",
            accepted.length > 1 ? (
              <Answers list={accepted} />
            ) : (
              accepted[0] || "—"
            ),
          )}
          {field(
            "answer",
            score ? "Score" : "Answer",
            result ? result.error || result.output || "(empty)" : "—",
            state === "Error"
              ? "answer-error"
              : state === "Failed"
                ? "answer-failed"
                : undefined,
          )}
          {field("why", "Why", rowReason(run, state, accepted.length), "why")}
        </dl>
      </div>
    </dialog>
  );
}
// The most common request errors, so a person sees why rows failed
// without paging through every result.
function Failures({
  list,
  total,
}: {
  list: Measures["errors"];
  total: number;
}) {
  const others = total - list.reduce((sum, e) => sum + e.count, 0);
  return (
    <div className="panel failures">
      <b>Most common errors</b>
      <ul>
        {list.map((e) => (
          <li key={e.message}>
            <b>{e.count.toLocaleString("en-US")}</b>
            <span>{e.message}</span>
          </li>
        ))}
      </ul>
      {others > 0 && (
        <p>
          {others.toLocaleString("en-US")} more{" "}
          {others === 1
            ? "error has another message"
            : "errors have other messages"}
          .
        </p>
      )}
    </div>
  );
}
const verdictIcons = {
  bad: TriangleAlert,
  warn: CircleAlert,
  good: CircleCheck,
  same: Equal,
};
function VerdictBox({ tone, title, text }: Verdict) {
  const Icon = verdictIcons[tone];
  return (
    <div className={"verdict " + tone}>
      <Icon aria-hidden />
      <div>
        <b>{title}</b>
        <p>{text}</p>
      </div>
    </div>
  );
}
// A and B side by side. A change is green when it is better and red when
// it is worse, with the same words for screen readers.
function CompareMetrics({ first, second }: { first: Run; second: Run }) {
  const runs = [first, second].map((r) => {
    const s = stats(r),
      m = measures(r),
      timed = !isUploaded(r.model);
    return {
      rate: s.completed ? s.rate : null,
      errors: s.errors,
      median: timed ? (m?.median ?? null) : null,
      p95: timed ? (m?.p95 ?? null) : null,
      tokens: timed ? s.tokens : null,
      cost: runCost(r, m),
    };
  });
  const count = (v: number) => v.toLocaleString("en-US");
  const rows: {
    label: string;
    key: keyof (typeof runs)[number];
    show: (v: number) => string;
    better?: "higher" | "lower";
  }[] = [
    {
      label: "Overall pass rate",
      key: "rate",
      show: (v) => v + "%",
      better: "higher",
    },
    { label: "Request errors", key: "errors", show: count, better: "lower" },
    { label: "Median latency", key: "median", show: ms, better: "lower" },
    { label: "P95 latency", key: "p95", show: ms, better: "lower" },
    { label: "Total tokens", key: "tokens", show: count },
    { label: "Estimated cost", key: "cost", show: formatCost, better: "lower" },
  ];
  const [a, b] = runs;
  return (
    <div className="compare-metrics">
      <Table
        labels={[
          "Metric",
          "A · " + name(first),
          "B · " + name(second),
          "Change",
        ]}
      >
        {rows
          .filter(
            (row) => row.key !== "cost" || a.cost !== null || b.cost !== null,
          )
          .map(({ label, key, show, better }) => {
            const x = a[key],
              y = b[key];
            let change = "—",
              tone = "";
            if (x !== null && y !== null) {
              const diff = y - x;
              if (show(x) === show(y)) change = "No change";
              else {
                // Points for a pass rate: both numbers are percentages.
                const size =
                  key === "rate"
                    ? Math.abs(diff) +
                      (Math.abs(diff) === 1 ? " point" : " points")
                    : show(Math.abs(diff));
                change = (diff > 0 ? "+" : "−") + size;
                if (better)
                  tone =
                    (better === "higher") === diff > 0 ? "better" : "worse";
              }
            }
            return (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td>{x === null ? "—" : show(x)}</td>
                <td>{y === null ? "—" : show(y)}</td>
                <td>
                  <span className={tone || undefined}>{change}</span>
                  {tone && <span className="sr-only"> ({tone})</span>}
                </td>
              </tr>
            );
          })}
      </Table>
    </div>
  );
}
function Comparison({
  runs,
  ds,
  a,
  b,
  page,
  totals,
}: {
  runs: Run[];
  ds: Dataset[];
  a?: string;
  b?: string;
  page: number;
  totals: ChangeCounts | null;
}) {
  const available = runs.filter((r) => r.status === "completed");
  const first = available.find((r) => r.id === a) ?? available[1],
    second = available.find((r) => r.id === b) ?? available[0];
  const options = available.map((x) => ({
    id: x.id,
    label: [
      // Two runs can share a label, so labeled runs also show their ID.
      x.settings?.label ? `${x.settings.label} (${runId(x)})` : runId(x),
      ds.find((d) => d.id === x.datasetId)?.name,
      model(x),
      stats(x).rate + "%",
    ].join(" · "),
  }));
  const dataset = ds.find((d) => d.id === first.datasetId)!;
  const changes =
    first.datasetId === second.datasetId && first !== second
      ? compare(first, second)
      : null;
  // Graded uploads accept any correct answer. Model runs use the first.
  const instant = isUploaded(first.model) || isUploaded(second.model);
  function rows(items: ReturnType<typeof compare>) {
    return (
      <Table
        labels={[
          "Change",
          "Input",
          instant ? "Correct answers" : "Expected",
          name(first),
          name(second),
        ]}
      >
        {items.map(({ x, y, change }) => {
          const c = dataset.cases.find((c) => c.id === x.caseId)!;
          return (
            <tr key={x.id}>
              <td>
                <span className={change}>{change}</span>
              </td>
              <td>{c.input}</td>
              <td>
                {instant ? <Answers list={correctAnswers(c)} /> : c.expected}
              </td>
              <td>{x.error || x.output}</td>
              <td>{y?.error || y?.output}</td>
            </tr>
          );
        })}
      </Table>
    );
  }
  const same = changes?.filter((x) => x.change === "Unchanged") || [];
  const counts = totals ?? countChanges(changes ?? []);
  return (
    <>
      <Heading title="Compare runs" />
      <CompareForm
        key={first.id + ":" + second.id}
        first={first.id}
        second={second.id}
        options={options}
      />
      {!changes ? (
        <p>Choose two different runs from the same dataset.</p>
      ) : (
        <>
          <h2>
            {dataset.name} · {stats(first).rate}% → {stats(second).rate}%
          </h2>
          <VerdictBox {...verdict(counts, name(first), name(second))} />
          {(stats(first).errors > 0 || stats(second).errors > 0) && (
            <p className="mb-4">
              Overall pass rates include request errors. Review the Error rows
              before comparing answer quality.
            </p>
          )}
          <div className="flex gap-3 flex-wrap mb-5">
            {(Object.keys(counts) as (keyof ChangeCounts)[]).map((k) => (
              <span key={k} className={k}>
                {counts[k].toLocaleString("en-US")} {k}
              </span>
            ))}
          </div>
          {/* Graded uploads have no latency, tokens or cost to compare. */}
          {!instant && <CompareMetrics first={first} second={second} />}
          {first.grader !== second.grader && (
            <p>These runs use different graders.</p>
          )}
          <CasePages
            page={page}
            total={dataset.caseCount ?? dataset.cases.length}
            path="/compare"
            params={{ a: first.id, b: second.id }}
          />
          {same.length !== changes.length &&
            rows(changes.filter((x) => x.change !== "Unchanged"))}
          <details>
            <summary>Unchanged on this page ({same.length})</summary>
            {rows(same)}
          </details>
        </>
      )}
    </>
  );
}
type PageInput = {
  params: Promise<{ path?: string[] }>;
  searchParams: Promise<{
    page?: string;
    dataset?: string;
    a?: string;
    b?: string;
    auth?: string;
    model?: string;
    saved?: string;
    status?: string;
    q?: string;
    from?: string;
    revision?: string;
  }>;
};

// The root URL doubles as the signed-in dashboard. Both lookups are
// cached per request and shared with Page.
export async function generateMetadata({
  params,
  searchParams,
}: PageInput): Promise<Metadata> {
  if ((await params).path?.length || (await searchParams).auth) return {};
  if ((await account()) || (await guestVisitor())) return {};
  return publicMetadata("/");
}

export default async function Page({ params, searchParams }: PageInput) {
  const [section = "", id, extra] = (await params).path || [];
  if (extra) notFound();
  const q = await searchParams;
  const user = await account();
  // A visitor's free try, read only when no one is signed in. It opens the
  // visitor's own dataset, its runs and the overview; other pages ask them
  // to sign in. lib/guest.ts explains the free try.
  const visitor = user ? null : await guestVisitor();
  if (!user && (!visitor || q.auth || !guestPages.includes(section))) {
    const google = await googleEnabled();
    const notice =
      q.auth === "full"
        ? accountsFullMessage
        : q.auth === "cancelled"
          ? "Google sign-in was cancelled."
          : q.auth === "confirmation"
            ? "We couldn't sign you in from this link. Try your email and password. If you still need confirmation, you can request a new link there."
            : q.auth === "failed"
              ? "Google sign-in did not finish. Please try again."
              : "";
    if (section || visitor) return <Login google={google} notice={notice} />;
    // Old free datasets are deleted after visits, a few times an hour.
    after(() => sweepGuestsSometimes());
    return (
      <>
        {!q.auth && (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: websiteJson }}
          />
        )}
        <Landing google={google} notice={notice} />
      </>
    );
  }
  const guest = visitor?.dataset ?? null;
  const owner = user ? user.id : visitor!.owner;
  const access = user ? user.access : guestAccess;
  if (access.role === "disabled")
    return (
      <main>
        <h1>Access paused</h1>
        <p className="mb-5">
          Contact your workspace administrator to restore access.
        </p>
        <form action={signOut}>
          <Submit pending="Signing out…">Sign out</Submit>
        </form>
      </main>
    );
  // A guest has its one dataset and grades it instantly: no other
  // uploads, model or chatbot runs, connections or tokens.
  const canUpload = !guest && access.role === "member" && access.uploads !== 0;
  const canRun = !guest && access.role === "member" && access.runs !== 0;
  // Connections need a database. Members can add and test them.
  const canConnect =
    !guest && !!db && owner !== "local" && access.role === "member";
  // Access tokens too. Members make them; any account can delete its own.
  const ci = section === "ci" && !id && !!db && owner !== "local";
  if (
    id === "new" &&
    ((section === "datasets" && !canUpload) ||
      (section === "runs" && !canRun) ||
      (section === "connections" && !canConnect))
  )
    notFound();
  const page = Math.max(1, Math.min(100000, Math.floor(Number(q.page) || 1)));
  // Only the Runs list is filtered.
  const filter: RunFilter = section === "runs" && !id ? readFilter(q) : {};
  const [view, quota, keys, chatbots, tokens, choices, spent] =
    await Promise.all([
      workspace(owner, {
        section,
        id,
        page,
        dataset: q.dataset,
        a: q.a,
        b: q.b,
        filter,
      }),
      id === "new" && (section === "runs" || section === "datasets")
        ? dailyQuota(owner, access)
        : null,
      section === "keys" || (section === "runs" && id === "new")
        ? keyOptions(db, owner)
        : null,
      section === "connections" || (section === "runs" && id === "new") || ci
        ? connectionList(owner === "local" ? null : db, owner)
        : null,
      ci ? listTokens(db!, owner) : null,
      ci ? ciChoices(db!, owner) : null,
      section === "runs" && id === "new" && db && owner !== "local"
        ? monthSpendUsd(db, owner)
        : null,
    ]);
  const { ds, runs, more, changes } = view;
  // A guest can't have connections, so its tile says an account is needed.
  const overview =
    guest && view.overview
      ? { ...view.overview, connections: null, connection: null }
      : view.overview;
  // The address GitHub calls. Only the CI/CD page needs it.
  const site = ci ? await siteOrigin() : "";
  const rates = providerRates();
  // Only a dataset with output columns shows the grading form and its
  // allowance, so other pages make no extra query.
  const opened =
    section === "datasets" && id && id !== "new"
      ? ds.find((d) => d.id === id)
      : undefined;
  const gradeRuns =
    (canRun || !!guest) && opened?.columns?.outputs.length
      ? (await dailyQuota(owner, access)).runs
      : null;
  if (
    section === "compare" &&
    [q.a, q.b].some(
      (x) => x && !runs.some((r) => r.id === x && r.status === "completed"),
    )
  )
    notFound();
  const dataset = (r: Run) => ds.find((d) => d.id === r.datasetId)!;
  const runRate = (r: Run) =>
    isChatbot(r.model)
      ? (r.settings?.connection?.rpm ?? CHATBOT_RPM)
      : modelRate(r.model, rates);
  const last = runs[0];
  const create = canUpload && (
    <Link className="btn secondary" href="/datasets/new">
      <Plus />
      New dataset
    </Link>
  );
  const runLink = (id = "") =>
    canRun && (
      <Link className="btn" href={"/runs/new?dataset=" + id}>
        <Play />
        New run
      </Link>
    );
  // The overview's tiles and charts. The charts read the account's latest
  // finished runs, never the samples.
  function dashboard(o: NonNullable<typeof overview>) {
    const finished = runs
      .filter((r) => r.status === "completed" && !isSample(r))
      .slice(0, CHART_RUNS);
    const recent = finished.slice(0, 5);
    const average = recent.length
      ? Math.round(
          recent.reduce((sum, r) => sum + stats(r).rate, 0) / recent.length,
        )
      : null;
    const active = o.runs - o.completed - o.failed;
    // Graded uploads make no requests, and a run without one answered row
    // has no median, so neither has a latency bar.
    const groups = new Map<
      string,
      { model: string; href: string; medians: number[] }
    >();
    for (const r of finished) {
      const median = r.totals?.median ?? measures(r)?.median ?? null;
      if (isUploaded(r.model) || median === null) continue;
      // A grouped run times shared requests, so it gets its own bar.
      const key = r.model + "|" + (r.mode ?? "independent");
      const group = groups.get(key) ?? {
        model: model(r),
        href: runsHref({ model: r.model }),
        medians: [],
      };
      group.medians.push(median);
      groups.set(key, group);
    }
    const latency: ModelLatency[] = [...groups]
      .map(([key, g]) => ({
        key,
        model: g.model,
        href: g.href,
        median: Math.round(
          g.medians.reduce((sum, m) => sum + m, 0) / g.medians.length,
        ),
        low: Math.min(...g.medians),
        high: Math.max(...g.medians),
        runs: g.medians.length,
      }))
      .sort((a, b) => b.median - a.median || a.model.localeCompare(b.model));
    return (
      <>
        <Tiles
          items={[
            {
              label: "Runs",
              value: num(o.runs),
              note: o.runs
                ? [
                    num(o.completed) + " completed",
                    o.failed && num(o.failed) + " failed",
                    active && num(active) + " in progress",
                  ]
                    .filter(Boolean)
                    .join(", ")
                : "None yet · samples are listed below",
            },
            {
              label: "Datasets",
              value: num(o.datasets),
              note: o.datasets
                ? "Newest: " + ds[0].name
                : "None yet · a sample is ready to use",
            },
            {
              label: "Chatbot connections",
              value: o.connections === null ? "—" : num(o.connections),
              note:
                o.connections === null
                  ? "Needs a private account"
                  : o.connection
                    ? "Newest: " + o.connection
                    : "None yet",
            },
            {
              label: "Average pass rate",
              value: average === null ? "—" : average + "%",
              note:
                average === null
                  ? "No finished runs yet"
                  : recent.length === 1
                    ? "Last finished run"
                    : "Last " + recent.length + " finished runs",
            },
          ]}
        />
        <div className="charts">
          <PassRateChart
            runs={finished
              .map((r) => {
                const s = stats(r);
                return {
                  id: r.id,
                  name: name(r),
                  short: r.settings?.label || r.id.slice(2, 9),
                  rate: s.rate,
                  passed: s.passed,
                  completed: s.completed,
                  dataset: dataset(r).name,
                  model: model(r),
                };
              })
              .reverse()}
          />
          <LatencyChart rows={latency} />
        </div>
      </>
    );
  }
  // The Runs page's filter: text, a status and, from the latency chart,
  // one model. Without JavaScript the form and links still work.
  function filterBar() {
    const named = runs.find((r) => r.model === filter.model);
    return (
      <div className="filter-bar">
        <Form
          action="/runs"
          prefetch={false}
          className="filter-search"
          role="search"
        >
          <Search aria-hidden />
          <input
            key={filter.text ?? ""}
            type="search"
            name="q"
            defaultValue={filter.text}
            placeholder="Filter by run, dataset or model"
            aria-label="Filter by run, dataset or model"
            maxLength={MAX_FILTER_TEXT}
            enterKeyHint="search"
            autoComplete="off"
          />
          {filter.status && (
            <input type="hidden" name="status" value={filter.status} />
          )}
          {filter.model && (
            <input type="hidden" name="model" value={filter.model} />
          )}
          <button
            type="submit"
            className="icon-button"
            aria-label="Apply the filter"
            title="Apply the filter"
          >
            <ArrowRight aria-hidden />
          </button>
        </Form>
        <nav className="status-pills" aria-label="Status">
          {statusChoices.map(([key, label]) => (
            <Link
              key={label}
              href={runsHref({ ...filter, status: key || undefined })}
              aria-current={(filter.status ?? "") === key ? "true" : undefined}
            >
              {label}
            </Link>
          ))}
        </nav>
        {filter.model && (
          <span className="filter-chip">
            Model: {named ? runModelName(named) : modelLabel(filter.model)}
            <Link
              href={runsHref({ ...filter, model: undefined })}
              aria-label="Remove the model filter"
              title="Remove the model filter"
            >
              <X aria-hidden />
            </Link>
          </span>
        )}
      </div>
    );
  }
  function content() {
    if (section === "ai-tests")
      return (
        <AiTests
          owner={owner}
          member={!guest && access.role === "member"}
          id={id}
          page={page}
          from={q.from}
        />
      );
    if (section === "tasks")
      return (
        <Tasks
          owner={owner}
          member={!guest && access.role === "member"}
          id={id}
          page={page}
          revision={q.revision ? revisionNumber(q.revision) : undefined}
        />
      );
    if (section === "connections") {
      const list = chatbots ?? [];
      if (!id)
        return (
          <>
            <Heading title="Connections">
              {canConnect && !!list.length && (
                <Link className="btn" href="/connections/new">
                  <Plus />
                  New connection
                </Link>
              )}
            </Heading>
            <div className="key-intro">
              <Bot aria-hidden size={22} />
              <p>
                Connect your chatbot to test it with your datasets. WorkBench
                sends each row as a message and grades the reply.
              </p>
            </div>
            {!db || owner === "local" ? (
              <p>Chatbot connections require a signed-in account.</p>
            ) : !list.length ? (
              <div className="empty-state">
                <b>No connections yet</b>
                {canConnect && (
                  <>
                    <p>
                      Add one with the address of your chatbot. To try it
                      without a chatbot, use an OpenAI-compatible API such as
                      Groq.
                    </p>
                    <Link className="btn" href="/connections/new">
                      New connection
                    </Link>
                  </>
                )}
              </div>
            ) : (
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {list.map((c) => (
                  <Link
                    className="panel tile"
                    key={c.id}
                    href={"/connections/" + c.id}
                  >
                    <Bot />
                    <div>
                      <b>{c.name}</b>
                      <p>
                        {formatLabels[c.format]} · {connectionHost(c.url)}
                        {c.format === "openai" && c.settings.model
                          ? " · " + c.settings.model
                          : ""}
                      </p>
                    </div>
                    <ChevronRight />
                  </Link>
                ))}
              </div>
            )}
          </>
        );
      if (id === "new")
        return (
          <>
            <Heading title="New connection" />
            <ConnectionForm storage={keysEnabled()} />
          </>
        );
      const c = list.find((x) => x.id === id);
      if (!c) notFound();
      return (
        <>
          <Heading title={c.name}>
            {canRun && (
              <Link
                className="btn"
                href={"/runs/new?model=" + chatbotModel(c.id)}
              >
                <Play />
                Run a dataset
              </Link>
            )}
          </Heading>
          {q.saved && (
            <p className="mb-5" role="status">
              Saved. Send a test message to check that it works.
            </p>
          )}
          {canConnect ? (
            <>
              <ConnectionTest id={c.id} />
              <ConnectionForm initial={c} storage={keysEnabled()} />
            </>
          ) : (
            <div className="panel info">
              <b>
                {formatLabels[c.format]} · {connectionHost(c.url)}
              </b>
            </div>
          )}
          <DeleteConnection id={c.id} />
        </>
      );
    }
    if (section === "ci" && !id)
      return (
        <>
          <Heading title="CI/CD" />
          <div className="key-intro">
            <Workflow aria-hidden size={22} />
            <p>
              Test your chatbot on every pull request. GitHub starts a run,
              waits for the result and fails the check when answers get worse.
            </p>
          </div>
          <div className="ci-layout">
            <div className="ci-columns">
              {!tokens || !choices ? (
                <p>CI/CD requires a signed-in account.</p>
              ) : (
                <div className="ci-grid">
                  <section id="ci-tokens" className="panel key-card">
                    <div className="key-title">
                      <h2>Access tokens</h2>
                      <small>
                        {tokens.length} of {MAX_TOKENS}
                      </small>
                    </div>
                    <p>
                      GitHub uses a token to start runs on your account. Keep it
                      in GitHub’s encrypted secrets, never in your code. Delete
                      a token to stop it at once.
                    </p>
                    {access.role === "member" ? (
                      <TokenForm count={tokens.length} />
                    ) : (
                      <p>Read-only accounts can’t make tokens.</p>
                    )}
                    <TokenList
                      tokens={tokens.map((t) => ({
                        id: t.id,
                        name: t.name,
                        hint: t.hint,
                        made: utc(t.createdAt),
                        used: t.lastUsedAt && utc(t.lastUsedAt),
                      }))}
                    />
                  </section>
                  <section className="panel key-card">
                    <h2>GitHub Actions</h2>
                    <p>
                      Choose what to test. WorkBench writes the workflow file
                      for you.
                    </p>
                    <WorkflowBuilder
                      site={site}
                      datasets={choices.datasets}
                      chatbots={(chatbots ?? []).map(({ id, name, rpm }) => ({
                        id,
                        name,
                        rpm,
                      }))}
                      runs={choices.runs}
                    />
                  </section>
                  <details className="panel key-card api-help">
                    <summary>Use the API from other tools</summary>
                    <ApiHelp site={site} />
                  </details>
                </div>
              )}
              <CiHelp
                have={
                  tokens && choices
                    ? {
                        datasets: choices.datasets.length,
                        chatbots: chatbots?.length ?? 0,
                        tokens: tokens.length,
                      }
                    : undefined
                }
              />
            </div>
          </div>
        </>
      );
    if (section === "keys" && !id)
      return (
        <>
          <Heading title="API keys">{runLink()}</Heading>
          <KeySettings
            options={keys!}
            member={access.role === "member"}
            local={owner === "local"}
          />
        </>
      );
    if (section === "compare" && !id)
      return (
        <Comparison
          runs={runs}
          ds={ds}
          a={q.a}
          b={q.b}
          page={page}
          totals={changes}
        />
      );
    if (section === "datasets" && id) {
      if (id === "new")
        return (
          <>
            <Heading title="New dataset" />
            <Upload quota={quota!} submission={crypto.randomUUID()} />
          </>
        );
      const d = ds.find((d) => d.id === id);
      if (!d) notFound();
      const cols = d.columns;
      const head = (name: string, role: string) => (
        <>
          {name}
          <small>{role}</small>
        </>
      );
      return (
        <>
          <Heading title={d.name}>{runLink(id)}</Heading>
          <h2>
            {(d.caseCount ?? d.cases.length).toLocaleString("en-US")} test cases
          </h2>
          {cols && gradeRuns && (
            <GradeOutputs
              datasetId={d.id}
              outputs={cols.outputs}
              runs={gradeRuns}
              submission={crypto.randomUUID()}
            />
          )}
          <CasePages
            page={page}
            total={d.caseCount ?? d.cases.length}
            path={"/datasets/" + id}
          />
          {cols ? (
            <Table
              labels={[
                "#",
                ...placeholderNames(cols.inputs).map((tag, k) =>
                  head(cols.inputs[k], "Input · {{" + tag + "}}"),
                ),
                ...cols.answers.map((n) => head(n, "Correct answer")),
                ...cols.outputs.map((n) => head(n, "Output")),
              ]}
            >
              {d.cases.map((c, i) => {
                const inputs = rowInputs(c),
                  answers = rowAnswerCells(c, cols),
                  outputs = rowOutputs(c);
                return (
                  <tr key={c.id}>
                    <td>{(page - 1) * BATCH_SIZE + i + 1}</td>
                    {cols.inputs.map((_, k) => (
                      <td key={"i" + k}>{inputs[k]}</td>
                    ))}
                    {cols.answers.map((_, k) => (
                      <td key={"a" + k}>{answers[k] || "—"}</td>
                    ))}
                    {cols.outputs.map((_, k) => (
                      <td key={"o" + k}>{outputs[k]}</td>
                    ))}
                  </tr>
                );
              })}
            </Table>
          ) : (
            <Table labels={["#", "Input", "Expected"]}>
              {d.cases.map((c, i) => (
                <tr key={c.id}>
                  <td>{(page - 1) * BATCH_SIZE + i + 1}</td>
                  <td>{c.input}</td>
                  <td>{c.expected || "—"}</td>
                </tr>
              ))}
            </Table>
          )}
        </>
      );
    }
    if (section === "runs" && id) {
      if (id === "new")
        return (
          <>
            <Heading title="New run" />
            <NewRun
              submission={crypto.randomUUID()}
              options={ds.map((d) => ({
                id: d.id,
                name: d.name,
                count: d.caseCount ?? d.cases.length,
                note: d.columns ? modelNote(d.columns) : undefined,
                inputs: d.columns?.inputs,
              }))}
              initial={ds.find((d) => d.id === q.dataset)?.id || ds[0].id}
              initialModel={q.model}
              chatbots={
                db && owner !== "local"
                  ? (chatbots ?? []).map((c) => ({
                      id: c.id,
                      name: c.name,
                      host: connectionHost(c.url),
                      rpm: c.rpm,
                    }))
                  : null
              }
              keys={keys!}
              quota={quota!}
              rates={rates}
              spend={
                spent === null
                  ? null
                  : { used: spent, limit: monthlyLimitUsd() }
              }
            />
          </>
        );
      const r = runs.find((x) => x.id === id);
      if (!r) notFound();
      const d = dataset(r);
      const total = d.caseCount ?? d.cases.length;
      const s = stats(r);
      const m = measures(r);
      const perRequest = groupLimit(r.mode, r.model);
      const grouped = perRequest > 1;
      const wrongProvider =
        r.model === geminiModel &&
        r.results.some((row) => row.error?.includes("Groq"));
      const active = ["running", "queued", "retrying"].includes(r.status);
      const currentPage = Math.min(
        Math.ceil(total / BATCH_SIZE),
        Math.floor(s.completed / BATCH_SIZE) + 1,
      );
      const other = runs.find(
        (x) =>
          x.datasetId === r.datasetId && x !== r && x.status === "completed",
      );
      const instant = isUploaded(r.model);
      const cols = d.columns;
      const rows = d.cases.map((c) => {
        const x = r.results.find((x) => x.caseId === c.id);
        const state: RowState = x?.error
          ? "Error"
          : x?.passed
            ? "Passed"
            : x
              ? "Failed"
              : r.status === "failed"
                ? "Skipped"
                : "Pending";
        return { c, x, state };
      });
      return (
        <>
          <Heading title={name(r)}>
            {other && r.status === "completed" && (
              <Link
                className="btn secondary"
                href={"/compare?a=" + other.id + "&b=" + id}
              >
                Compare
              </Link>
            )}
            {!r.id.startsWith("sample") && (
              <a
                className="btn secondary"
                href={"/api/runs/" + r.id + "/export"}
                download
              >
                <Download />
                Export CSV
              </a>
            )}
            {runLink(d.id)}
          </Heading>
          <div className="panel info">
            <b>
              {/* The title shows the label, so the ID goes here. */}
              {r.settings?.label && runId(r) + " · "}
              {d.name} · {model(r)} · {grader(r)}
              {!r.id.startsWith("sample") &&
                (instant
                  ? " · Instant"
                  : isChatbot(r.model)
                    ? " · Your connection"
                    : r.providerKeyId
                      ? " · Personal key"
                      : " · Workspace key")}
            </b>
            <p className="whitespace-pre-wrap my-4">
              {instant
                ? `Graded the uploaded "${r.model.slice(uploadedPrefix.length)}" column with no model call.${instantSetting(r)}`
                : r.model === decisionModel
                  ? describeDecision(r.prompt)
                  : r.prompt}
            </p>
            {grouped && (
              <p>
                Up to {perRequest} questions share a request. Each answer is
                graded separately. Rows show the shared request latency and a
                split of its token usage.
              </p>
            )}
            <Metrics run={r} detail />
          </div>
          {stats(r).errors > 0 && (
            <p className="mt-4">
              Request errors lower the overall pass rate. Answer accuracy counts
              only responses that could be graded.
            </p>
          )}
          {!!m?.errors.length && <Failures list={m.errors} total={s.errors} />}
          {r.status === "failed" && (
            <p className="mt-4">
              {wrongProvider
                ? "An older worker sent this Gemini request to Groq. Update the evaluation worker before starting a new run."
                : "This run stopped. Review the error details before starting another run."}
            </p>
          )}
          {active ? (
            <RunProgress
              key={[r.id, r.status, s.completed].join("/")}
              runId={r.id}
              status={r.status}
              count={s.completed}
              total={total}
              perRequest={perRequest}
              errors={s.errors}
            >
              <p className="mt-4">
                {isChatbot(r.model)
                  ? "Queued until a worker with chatbot connection support is available."
                  : r.model === decisionModel
                    ? "Queued until a worker with Gemini Decision 2 support is available."
                    : aiRunModel(r.model)
                      ? "Queued until a worker with OpenAI and Claude support is available."
                      : r.mode === "large"
                        ? "Queued until a worker with large group support is available."
                        : grouped
                          ? "Queued until a worker with grouped evaluation support is available."
                          : r.model === geminiModel || r.providerKeyId
                            ? "Queued until a worker with Gemini and personal key support is available."
                            : "Queued for evaluation."}{" "}
                You can leave this page and return later.
              </p>
            </RunProgress>
          ) : (
            <h2 className="capitalize" role="status">
              {r.status} · {s.completed.toLocaleString("en-US")}/
              {total.toLocaleString("en-US")} cases · {s.errors} errors
            </h2>
          )}
          {active && (
            <div className="batch-progress">
              <progress
                max={total}
                value={s.completed}
                aria-label="Cases processed"
              />
              {r.mode === "large" && !s.completed ? (
                <small>
                  Waiting for the first response. Up to{" "}
                  {Math.min(total, perRequest)} answers can appear together.
                </small>
              ) : grouped &&
                (total <= perRequest ||
                  (aiRunModel(r.model) && !s.completed)) ? (
                <small>
                  Results appear as soon as the worker saves the answers.
                </small>
              ) : (
                <small>
                  About{" "}
                  {timeEstimate(
                    total - s.completed,
                    runRate(r) * perRequest,
                    Date.now() - Date.parse(r.createdAt),
                    s.completed,
                  )}{" "}
                  {s.completed ? "left at this pace" : "once processing starts"}
                </small>
              )}
              {total > BATCH_SIZE && (
                <Link
                  className="accent"
                  href={"/runs/" + r.id + "?page=" + currentPage}
                >
                  Page {currentPage} of {Math.ceil(total / BATCH_SIZE)}
                </Link>
              )}
            </div>
          )}
          <CasePages page={page} total={total} path={"/runs/" + id} />
          {rows.length > 0 && (
            <p className="table-hint">
              Click a question to see why it passed or failed.
            </p>
          )}
          <Table
            labels={
              instant && cols
                ? [...cols.inputs, "Correct answers", "Output", "Grade"]
                : [
                    "Input",
                    r.grader === "score" ? "Expected (unused)" : "Expected",
                    r.grader === "score" ? "Score" : "Output",
                    "Grade",
                    "Latency",
                    "Tokens in / out",
                  ]
            }
          >
            {rows.map(({ c, x, state }, i) => {
              // The question opens the row's side panel.
              const open = (text: string) => (
                <button
                  type="button"
                  className="cell-button"
                  data-row={"row-" + i}
                  aria-haspopup="dialog"
                >
                  {text || <span className="muted">(empty)</span>}
                </button>
              );
              if (instant && cols) {
                const inputs = rowInputs(c);
                return (
                  <tr key={c.id}>
                    {cols.inputs.map((_, k) => (
                      <td key={k}>{k ? inputs[k] : open(inputs[0])}</td>
                    ))}
                    <td>
                      <Answers list={correctAnswers(c)} />
                    </td>
                    <td>{x?.output}</td>
                    <td>
                      <span className={state}>{state}</span>
                    </td>
                  </tr>
                );
              }
              return (
                <tr key={c.id}>
                  <td>{open(c.input)}</td>
                  <td>{c.expected}</td>
                  <td>{x?.error || x?.output}</td>
                  <td>
                    <span className={state}>{state}</span>
                  </td>
                  <td>{x && x.latency + " ms"}</td>
                  <td>{x && x.tokensIn + " / " + x.tokensOut}</td>
                </tr>
              );
            })}
          </Table>
          {rows.length > 0 && <RowDialogs />}
          {rows.map(({ c, x, state }, i) => (
            <RowPanel
              key={c.id}
              id={"row-" + i}
              run={r}
              row={c}
              result={x}
              state={state}
              columns={cols}
            />
          ))}
        </>
      );
    }
    if (id || !["", "datasets", "runs"].includes(section)) notFound();
    const home = !section;
    const listed = runs.slice(0, home ? 5 : undefined);
    return (
      <>
        <Heading
          title={home ? "Overview" : section === "runs" ? "Runs" : "Datasets"}
        >
          {section !== "runs" && create}
          {section !== "datasets" && runLink()}
        </Heading>
        {home && overview && dashboard(overview)}
        {home && (
          <Link className="hero" href={"/runs/" + last.id}>
            <div className="relative">
              <div className="flex items-center gap-2 text-sm">
                <Clock3 /> Latest run <i /> {name(last)} · {last.status}
              </div>
              <h2>
                {dataset(last).name} <ArrowRight />
              </h2>
              <p>
                {model(last)} &nbsp; / &nbsp; {grader(last)}
              </p>
              <Metrics run={last} />
            </div>
          </Link>
        )}
        {section !== "datasets" && (
          <>
            {home && (
              <h2>
                Recent runs
                <Link href="/runs">
                  View all <ArrowRight />
                </Link>
              </h2>
            )}
            {section === "runs" && filterBar()}
            {isFiltered(filter) && !listed.length && (
              <div className="empty-state">
                <b>No runs match</b>
                <p>Try another word, or show every status.</p>
                <Link className="btn secondary" href="/runs">
                  Clear filter
                </Link>
              </div>
            )}
            {!!listed.length && (
              <Table
                labels={[
                  "Run",
                  "Dataset",
                  "Model",
                  "Pass rate",
                  "Avg. latency",
                  "Tokens",
                  "Status",
                  "",
                ]}
              >
                {listed.map((r) => {
                  const s = stats(r);
                  return (
                    <tr key={r.id}>
                      <td>
                        <Link className="accent" href={"/runs/" + r.id}>
                          {name(r)}
                        </Link>
                        {r.settings?.label && (
                          <small className="run-id">{runId(r)}</small>
                        )}
                      </td>
                      <td>
                        <Link href={"/datasets/" + r.datasetId}>
                          {dataset(r).name}
                        </Link>
                      </td>
                      <td>{model(r)}</td>
                      <td>
                        <div className="flex gap-2 items-center">
                          <div className="bar">
                            <div style={{ width: s.rate + "%" }} />
                          </div>
                          {s.rate}%
                        </div>
                      </td>
                      <td>{isUploaded(r.model) ? "—" : s.latency + " ms"}</td>
                      <td>{isUploaded(r.model) ? "—" : s.tokens}</td>
                      <td>
                        <span className={r.status}>{r.status}</span>
                      </td>
                      <td>
                        <Link
                          aria-label={"Open " + name(r)}
                          href={"/runs/" + r.id}
                        >
                          <ChevronRight />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </Table>
            )}
          </>
        )}
        {section !== "runs" && (
          <>
            {home && (
              <h2>
                Datasets
                <Link href="/datasets">
                  View all <ArrowRight />
                </Link>
              </h2>
            )}
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {ds.slice(0, home ? 3 : undefined).map((d) => (
                <Link
                  className="panel tile"
                  key={d.id}
                  href={"/datasets/" + d.id}
                >
                  <Boxes />
                  <div>
                    <b>{d.name}</b>
                    <p>
                      {d.caseCount ?? d.cases.length} cases · {d.runCount}{" "}
                      {d.runCount === 1 ? "run" : "runs"}
                    </p>
                  </div>
                  <ChevronRight />
                </Link>
              ))}
            </div>
          </>
        )}
      </>
    );
  }
  const local = owner === "local";
  // A page of the Runs or Datasets list. Runs pages keep the filter.
  const listPage = (n: number) =>
    "/" +
    section +
    "?" +
    new URLSearchParams({ ...filterParams(filter), page: String(n) });
  return (
    <Shell
      closed={(await cookies()).get(MENU_COOKIE)?.value === "closed"}
      bar={
        <>
          <Link href="/">
            <Brand />
          </Link>
          {guest ? (
            <>
              <span className="workspace">
                <Clock3 aria-hidden />
                Free try
              </span>
              <span className="landing-actions">
                <Theme />
                <Link className="btn secondary" href="/sign-in">
                  Sign in
                </Link>
                <Link className="btn phone-hidden" href="/create-account">
                  Create account
                </Link>
              </span>
            </>
          ) : (
            <>
              <span className="workspace">
                {local ? (
                  <HardDrive aria-hidden />
                ) : (
                  <LockKeyhole aria-hidden />
                )}
                {local ? "Local storage" : "Private workspace"}
              </span>
              <span className="landing-actions">
                <Theme />
                {!local && (
                  <form action={signOut}>
                    <Submit
                      title={user?.email}
                      className="secondary"
                      pending="Signing out…"
                    >
                      Sign out
                    </Submit>
                  </form>
                )}
              </span>
            </>
          )}
        </>
      }
      nav={(guest ? menu.filter(([group]) => guestMenu.has(group)) : menu).map(
        ([group, items]) => (
          <div key={group} role="group" aria-labelledby={"menu-" + group}>
            <p className="nav-group" id={"menu-" + group}>
              {group}
            </p>
            {items.map(([path, title, Icon]) => (
              <Link
                className={path === section ? "active" : undefined}
                aria-current={path === section ? "page" : undefined}
                key={title}
                href={"/" + path}
              >
                <Icon aria-hidden />
                <span className="nav-label">{title}</span>
              </Link>
            ))}
          </div>
        ),
      )}
    >
      {access.role === "viewer" && (
        <p className="mb-5">
          Read-only access · You can view and compare your existing results.
        </p>
      )}
      {guest && (
        <div className="guest-note" role="note">
          <p>
            <b>Free try.</b> {guest.name} and its results are deleted{" "}
            {guestTimeLeft(guest.createdAt)}.{" "}
            <Link href="/create-account">Create an account</Link> or{" "}
            <Link href="/sign-in">sign in</Link> to keep them, and to run
            models, test a chatbot or check runs from CI/CD.
          </p>
        </div>
      )}
      {content()}
      {!id && ["runs", "datasets"].includes(section) && (
        <div className="flex gap-4 mt-5">
          {page > 1 && (
            <Link className="btn secondary" href={listPage(page - 1)}>
              Previous
            </Link>
          )}
          {more && (
            <Link className="btn secondary" href={listPage(page + 1)}>
              Next
            </Link>
          )}
        </div>
      )}
      <footer>
        Sample runs use simulated outputs and metrics.{" "}
        {local
          ? "Local demo · Single user"
          : guest
            ? "Free try · No account"
            : "Private workspace · " + user?.email}
      </footer>
    </Shell>
  );
}
