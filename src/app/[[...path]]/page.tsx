import { notFound } from "next/navigation";
import { WorkspaceLink as Link, CompareForm } from "../navigation";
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
} from "lucide-react";
import { account } from "@/lib/auth";
import { Login } from "../login";
import { signOut } from "../session";
import { workspace, limit } from "@/lib/db/store";
import { BATCH_SIZE, DEFAULT_DAILY_CASES, DEFAULT_RPM } from "@/lib/limits";
import type { Run, Dataset } from "@/lib/db/schema";
import {
  compare,
  stats,
  graders,
  countChanges,
  type ChangeCounts,
} from "@/lib/eval";
import { Upload, NewRun, Refresh } from "../forms";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
const links = [
  ["", "Overview", LayoutDashboard],
  ["datasets", "Datasets", Database],
  ["runs", "Runs", History],
  ["compare", "Compare", GitCompareArrows],
] as const;
const model = (r: Run) =>
  r.model.replace("openai/gpt-oss-", "GPT-OSS ").toUpperCase();
const name = (r: Run) =>
  r.id.startsWith("sample")
    ? "Sample " + r.id.slice(-1)
    : "Run " + r.id.slice(2, 9);
const grader = (r: Run) => graders[r.grader as keyof typeof graders];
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
      <form action={path} method="get">
        {Object.entries(params).map(([name, value]) => (
          <input type="hidden" key={name} name={name} value={value} />
        ))}
        <label>
          Page{" "}
          <input
            key={page}
            type="number"
            name="page"
            min={1}
            max={last}
            defaultValue={page}
            required
          />{" "}
          of {last}
        </label>
        <button className="secondary">Go</button>
      </form>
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
  }>;
}) {
  const [section = "", id, extra] = (await params).path || [];
  if (extra) notFound();
  const q = await searchParams;
  const user = await account();
  if (!user) return <Login />;
  const { access, id: owner } = user;
  if (access.role === "disabled")
    return (
      <main>
        <h1>Access paused</h1>
        <p className="mb-5">
          Contact your workspace administrator to restore access.
        </p>
        <form action={signOut}>
          <button>Sign out</button>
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
  const { ds, runs, more, changes } = await workspace(user.id, {
    section,
    id,
    page,
    dataset: q.dataset,
    a: q.a,
    b: q.b,
  });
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
            <Upload />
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
              options={ds.map((d) => ({
                id: d.id,
                name: d.name,
                count: d.caseCount ?? d.cases.length,
              }))}
              initial={ds.find((d) => d.id === q.dataset)?.id || ds[0].id}
              live={!!process.env.GROQ_API_KEY}
              daily={
                owner === "local"
                  ? null
                  : limit("GLOBAL_DAILY_CASE_LIMIT", DEFAULT_DAILY_CASES)
              }
              rpm={limit("MODEL_CALLS_PER_MINUTE", DEFAULT_RPM)}
            />
          </>
        );
      const r = runs.find((x) => x.id === id);
      if (!r) notFound();
      const d = dataset(r);
      const total = d.caseCount ?? d.cases.length;
      const s = stats(r);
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
            </b>
            <p className="whitespace-pre-wrap my-4">{r.prompt}</p>
            <Metrics run={r} />
          </div>
          {active && (
            <Refresh runId={r.id} status={r.status} count={s.completed} />
          )}
          {r.status === "queued" && (
            <p className="mt-4">
              Queued for evaluation. You can leave this page and return later.
            </p>
          )}
          {r.status === "retrying" && (
            <p className="mt-4" role="status">
              Groq is temporarily unavailable or rate limited. The worker will
              retry this case automatically.
            </p>
          )}
          {stats(r).errors > 0 && (
            <p className="mt-4">
              Request errors lower the overall pass rate. Answer accuracy counts
              only responses that could be graded.
            </p>
          )}
          {r.status === "failed" && (
            <p className="mt-4">
              This run stopped. Review the error details before starting another
              run.
            </p>
          )}
          <h2 className="capitalize" role="status">
            {r.status} · {s.completed.toLocaleString("en-US")}/
            {total.toLocaleString("en-US")} cases · {s.errors} errors
          </h2>
          {total > BATCH_SIZE && active && (
            <div className="batch-progress">
              <progress
                max={total}
                value={s.completed}
                aria-label="Cases processed"
              />
              <Link
                className="accent"
                href={"/runs/" + r.id + "?page=" + currentPage}
              >
                Batch {currentPage} of {Math.ceil(total / BATCH_SIZE)}
              </Link>
            </div>
          )}
          <CasePages page={page} total={total} path={"/runs/" + id} />
          <Table
            labels={[
              "Input",
              "Expected",
              "Output",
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
              <button title={user.email} className="secondary">
                Sign out
              </button>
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
