import { notFound } from "next/navigation";
import { WorkspaceLink as Link, CompareForm, PageJump } from "../navigation";
import { Submit } from "../submit";
import {
  ArrowRight,
  ChevronRight,
  Plus,
  Play,
  Database,
  GitCompareArrows,
  Layers,
  LayoutDashboard,
  History,
  Clock3,
  Boxes,
  KeyRound,
} from "lucide-react";
import { account, googleEnabled } from "@/lib/auth";
import { Login } from "../login";
import { signOut } from "../session";
import { workspace, dailyQuota, providerRates, db } from "@/lib/db/store";
import { accountsFullMessage } from "@/lib/db/accounts";
import { keyOptions } from "@/lib/db/provider-keys";
import { KeySettings } from "../keys";
import { BATCH_SIZE, groupLimit } from "@/lib/limits";
import { describeDecision } from "@/lib/decisions";
import { timeEstimate } from "@/lib/quota";
import type { Run, Dataset } from "@/lib/db/schema";
import {
  compare,
  stats,
  graders,
  modelLabel,
  geminiModel,
  decisionModel,
  modelRate,
  countChanges,
  type ChangeCounts,
} from "@/lib/eval";
import { Upload, NewRun, RunProgress } from "../forms";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
const links = [
  ["", "Overview", LayoutDashboard],
  ["datasets", "Datasets", Database],
  ["runs", "Runs", History],
  ["compare", "Compare", GitCompareArrows],
  ["keys", "API keys", KeyRound],
] as const;
const model = (r: Run) =>
  modelLabel(r.model) +
  (r.mode === "large"
    ? " · Large group"
    : r.mode === "grouped"
      ? " · Grouped"
      : "");
const name = (r: Run) =>
  r.id.startsWith("sample")
    ? "Sample " + r.id.slice(-1)
    : "Run " + r.id.slice(2, 9);
const grader = (r: Run) =>
  r.grader === "score"
    ? "Rubric score"
    : graders[r.grader as keyof typeof graders];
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
  labels: string[];
  children: React.ReactNode;
}) {
  return (
    <div className="panel overflow-auto">
      <table>
        <thead>
          <tr>
            {labels.map((l) => (
              <th key={l}>{l}</th>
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
function Metrics({ run }: { run: Run }) {
  const s = stats(run);
  return (
    <div className="metrics">
      {[
        ["Overall pass rate", s.completed ? s.rate + "%" : "—"],
        ["Correct answers", s.passed + " / " + s.answered],
        ["Answer accuracy", s.accuracy === null ? "—" : s.accuracy + "%"],
        ["Request errors", String(s.errors)],
        ["Avg. latency", s.answered ? s.latency + " ms" : "—"],
        ["Total tokens", s.tokens.toLocaleString("en-US")],
      ].map(([label, v]) => (
        <div key={label}>
          <small>{label}</small>
          <b>{v}</b>
        </div>
      ))}
    </div>
  );
}
function Wave() {
  return (
    <svg viewBox="0 0 480 220" aria-hidden className="wave">
      {Array.from({ length: 27 }, (_, i) => (
        <path
          key={i}
          d={`M 0 ${118 + i * 4} C 160 ${230 - i * 5} 198 ${-100 + i * 7} 345 ${94 + i * 3} S 490 ${188 - i * 8} 540 10`}
          stroke={i % 3 === 0 ? "#aeacff" : "#827aff"}
          opacity={0.95 - i * 0.022}
          strokeWidth="1.2"
          fill="none"
        />
      ))}
    </svg>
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
      name(x),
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
  function rows(items: ReturnType<typeof compare>) {
    return (
      <Table
        labels={["Change", "Input", "Expected", name(first), name(second)]}
      >
        {items.map(({ x, y, change }) => {
          const c = dataset.cases.find((c) => c.id === x.caseId)!;
          return (
            <tr key={x.id}>
              <td>
                <span className={change}>{change}</span>
              </td>
              <td>{c.input}</td>
              <td>{c.expected}</td>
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
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ path?: string[] }>;
  searchParams: Promise<{
    page?: string;
    dataset?: string;
    a?: string;
    b?: string;
    auth?: string;
  }>;
}) {
  const [section = "", id, extra] = (await params).path || [];
  if (extra) notFound();
  const q = await searchParams;
  const user = await account();
  if (!user)
    return (
      <Login
        google={await googleEnabled()}
        notice={
          q.auth === "full"
            ? accountsFullMessage
            : q.auth === "cancelled"
              ? "Google sign-in was cancelled."
              : q.auth === "confirmation"
                ? "We couldn't sign you in from this link. Try your email and password. If you still need confirmation, you can request a new link there."
                : q.auth === "failed"
                  ? "Google sign-in did not finish. Please try again."
                  : ""
        }
      />
    );
  const { access, id: owner } = user;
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
  const canUpload = access.role === "member" && access.uploads !== 0;
  const canRun = access.role === "member" && access.runs !== 0;
  if (
    id === "new" &&
    ((section === "datasets" && !canUpload) || (section === "runs" && !canRun))
  )
    notFound();
  const page = Math.max(1, Math.min(100000, Math.floor(Number(q.page) || 1)));
  const [view, quota, keys] = await Promise.all([
    workspace(user.id, {
      section,
      id,
      page,
      dataset: q.dataset,
      a: q.a,
      b: q.b,
    }),
    id === "new" && (section === "runs" || section === "datasets")
      ? dailyQuota(owner, access)
      : null,
    section === "keys" || (section === "runs" && id === "new")
      ? keyOptions(db, owner)
      : null,
  ]);
  const { ds, runs, more, changes } = view;
  const rates = providerRates();
  if (
    section === "compare" &&
    [q.a, q.b].some(
      (x) => x && !runs.some((r) => r.id === x && r.status === "completed"),
    )
  )
    notFound();
  const dataset = (r: Run) => ds.find((d) => d.id === r.datasetId)!;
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
  function content() {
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
      return (
        <>
          <Heading title={d.name}>{runLink(id)}</Heading>
          <h2>
            {(d.caseCount ?? d.cases.length).toLocaleString("en-US")} test cases
          </h2>
          <CasePages
            page={page}
            total={d.caseCount ?? d.cases.length}
            path={"/datasets/" + id}
          />
          <Table labels={["#", "Input", "Expected"]}>
            {d.cases.map((c, i) => (
              <tr key={c.id}>
                <td>{(page - 1) * BATCH_SIZE + i + 1}</td>
                <td>{c.input}</td>
                <td>{c.expected || "—"}</td>
              </tr>
            ))}
          </Table>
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
              }))}
              initial={ds.find((d) => d.id === q.dataset)?.id || ds[0].id}
              keys={keys!}
              quota={quota!}
              rates={rates}
            />
          </>
        );
      const r = runs.find((x) => x.id === id);
      if (!r) notFound();
      const d = dataset(r);
      const total = d.caseCount ?? d.cases.length;
      const s = stats(r);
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
            {runLink(d.id)}
          </Heading>
          <div className="panel info">
            <b>
              {d.name} · {model(r)} · {grader(r)}
              {!r.id.startsWith("sample") &&
                (r.providerKeyId ? " · Personal key" : " · Workspace key")}
            </b>
            <p className="whitespace-pre-wrap my-4">
              {r.model === decisionModel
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
            <Metrics run={r} />
          </div>
          {stats(r).errors > 0 && (
            <p className="mt-4">
              Request errors lower the overall pass rate. Answer accuracy counts
              only responses that could be graded.
            </p>
          )}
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
                {r.model === decisionModel
                  ? "Queued until a worker with Gemini Decision 2 support is available."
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
              ) : grouped && total <= perRequest ? (
                <small>
                  Results appear as soon as the worker saves the answers.
                </small>
              ) : (
                <small>
                  About{" "}
                  {timeEstimate(
                    total - s.completed,
                    modelRate(r.model, rates) * perRequest,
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
          <Table
            labels={[
              "Input",
              r.grader === "score" ? "Expected (unused)" : "Expected",
              r.grader === "score" ? "Score" : "Output",
              "Grade",
              "Latency",
              "Tokens in / out",
            ]}
          >
            {d.cases.map((c) => {
              const x = r.results.find((x) => x.caseId === c.id);
              const state = x?.error
                ? "Error"
                : x?.passed
                  ? "Passed"
                  : x
                    ? "Failed"
                    : r.status === "failed"
                      ? "Skipped"
                      : "Pending";
              return (
                <tr key={c.id}>
                  <td>{c.input}</td>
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
        </>
      );
    }
    if (id || !["", "datasets", "runs"].includes(section)) notFound();
    const home = !section;
    return (
      <>
        <Heading
          title={home ? "Overview" : section === "runs" ? "Runs" : "Datasets"}
        >
          {section !== "runs" && create}
          {section !== "datasets" && runLink()}
        </Heading>
        {home && (
          <Link className="hero" href={"/runs/" + last.id}>
            <Wave />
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
              {runs.slice(0, home ? 5 : undefined).map((r) => {
                const s = stats(r);
                return (
                  <tr key={r.id}>
                    <td>
                      <Link className="accent" href={"/runs/" + r.id}>
                        {name(r)}
                      </Link>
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
                    <td>{s.latency} ms</td>
                    <td>{s.tokens}</td>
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
                      {d.caseCount ?? d.cases.length} cases · {d.runCount} runs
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
  return (
    <>
      <header>
        <nav>
          <Link className="brand" href="/">
            <Layers />
            Eval Workbench
          </Link>
          <div className="tabs">
            {links.map(([path, title, Icon]) => (
              <Link
                className={path === section ? "active" : ""}
                aria-current={path === section ? "page" : undefined}
                key={title}
                href={"/" + path}
              >
                <Icon />
                {title}
              </Link>
            ))}
          </div>
          {user.id === "local" ? (
            <small>Local storage</small>
          ) : (
            <form action={signOut} className="ml-auto">
              <Submit
                title={user.email}
                className="secondary"
                pending="Signing out…"
              >
                Sign out
              </Submit>
            </form>
          )}
        </nav>
      </header>
      <main>
        {access.role === "viewer" && (
          <p className="mb-5">
            Read-only access · You can view and compare your existing results.
          </p>
        )}
        {content()}
        {!id && ["runs", "datasets"].includes(section) && (
          <div className="flex gap-4 mt-5">
            {page > 1 && (
              <Link
                className="btn secondary"
                href={"/" + section + "?page=" + (page - 1)}
              >
                Previous
              </Link>
            )}
            {more && (
              <Link
                className="btn secondary"
                href={"/" + section + "?page=" + (page + 1)}
              >
                Next
              </Link>
            )}
          </div>
        )}
        <footer>
          Sample runs use simulated outputs and metrics.{" "}
          {user.id === "local"
            ? "Local demo · Single user"
            : "Private workspace · " + user.email}
        </footer>
      </main>
    </>
  );
}
