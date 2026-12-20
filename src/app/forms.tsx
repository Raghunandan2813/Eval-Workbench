"use client";
import { useActionState, useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { launch, upload } from "./actions";
import {
  models,
  decisionModel,
  modelRate,
  type ModelRates,
  graders,
  modelLabel,
  providerFor,
  providerLabel,
  type Provider,
  type KeyOptions,
} from "@/lib/eval";
import { WorkspaceLink } from "./navigation";
import {
  caseProblem,
  runProblem,
  timeEstimate,
  type DailyQuota,
  type Balance,
} from "@/lib/quota";
import {
  BATCH_SIZE,
  groupLimit,
  type EvaluationMode,
  QUESTIONS_PER_REQUEST,
  CASE_RANGE,
  MAX_UPLOAD_BYTES,
  FILE_LIMIT,
} from "@/lib/limits";
import { UploadCloud, Play } from "lucide-react";
export function Refresh({
  runId,
  status,
  count,
  grouped,
}: {
  runId: string;
  status: string;
  count: number;
  grouped?: boolean;
}) {
  const router = useRouter();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    // A small grouped run can finish before the normal first queue poll.
    // Back off quickly if the worker is busy or the provider is throttling.
    let quickChecks = grouped && count === 0 && status !== "retrying" ? 3 : 0;
    function schedule() {
      if (quickChecks > 0) {
        const delay = 1000 * 2 ** (3 - quickChecks);
        quickChecks--;
        timer = setTimeout(poll, delay + Math.random() * 250);
        return;
      }
      timer = setTimeout(
        poll,
        (status === "queued" ? 10000 : 5000) + Math.random() * 2500,
      );
    }
    async function poll() {
      try {
        if (document.visibilityState !== "visible") return;
        const res = await fetch(
          "/api/runs/" + encodeURIComponent(runId) + "/progress",
          { cache: "no-store", signal: controller.signal },
        );
        if (res.status === 401 || res.status === 404) {
          router.refresh();
          return;
        }
        if (!res.ok) return;
        const next = await res.json();
        if (next.status !== status || next.count !== count) router.refresh();
      } catch {
        /* A later poll can recover from a brief network failure. */
      } finally {
        if (!controller.signal.aborted) schedule();
      }
    }
    schedule();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [router, runId, status, count, grouped]);
  return null;
}
function Allowance({ title, value }: { title: string; value: Balance }) {
  return (
    <div className="allowance">
      <span>{title}</span>
      <b>
        {value.remaining.toLocaleString("en-US")}{" "}
        <small>of {value.limit.toLocaleString("en-US")} left</small>
      </b>
      <progress
        aria-label={title + " remaining"}
        value={value.remaining}
        max={value.limit}
      />
    </div>
  );
}

function Quotas({
  quota,
  upload = false,
}: {
  quota: DailyQuota;
  upload?: boolean;
}) {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => router.refresh();
    const reset = Date.parse(quota.day + "T00:00:00Z") + 86400000;
    const timer = setTimeout(
      refresh,
      Math.max(1000, reset - Date.now() + 1000),
    );
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [router, quota.day]);
  if (upload && !quota.uploads) return null;
  return (
    <section className="quota" aria-label="Daily WorkBench allowance">
      <div className="quota-title">
        <b>Today’s allowance</b>
        <small>Resets at midnight UTC</small>
      </div>
      <div className="quota-grid">
        {upload ? (
          <Allowance title="Your uploads" value={quota.uploads!} />
        ) : (
          <>
            <Allowance title="Your runs" value={quota.runs} />
            {quota.cases && (
              <Allowance title="Shared workspace cases" value={quota.cases} />
            )}
          </>
        )}
      </div>
    </section>
  );
}
export function Upload({ quota }: { quota: DailyQuota }) {
  const [error, action, busy] = useActionState(upload, "");
  const [tooLarge, setTooLarge] = useState(false);
  return (
    <form action={action} className="panel form">
      <Quotas quota={quota} upload />
      <label>
        Dataset name
        <input
          required
          name="name"
          maxLength={80}
          placeholder="e.g. Product questions"
        />
      </label>
      <label>
        Test cases
        <input
          type="file"
          accept=".csv,.json"
          required
          name="file"
          onChange={(event) =>
            setTooLarge((event.target.files?.[0]?.size ?? 0) > MAX_UPLOAD_BYTES)
          }
        />
      </label>
      <p>
        CSV or JSON · {CASE_RANGE} cases · {FILE_LIMIT} maximum
        <br />
        Include input and optionally expected for each case.
      </p>
      <a className="accent" download href="/sample-upload.csv">
        Download sample CSV
      </a>
      <strong role="alert">
        {quota.uploads?.remaining === 0
          ? "No uploads left today. Your allowance resets at midnight UTC."
          : tooLarge
            ? `Choose a file up to ${FILE_LIMIT}.`
            : error}
      </strong>
      <button disabled={busy || tooLarge || quota.uploads?.remaining === 0}>
        <UploadCloud />
        {busy ? "Saving…" : "Create dataset"}
      </button>
    </form>
  );
}
function DecisionFields({ support }: { support: boolean }) {
  const [kind, setKind] = useState(support ? "choice" : "noul");
  const rubric = kind === "score";
  const [levels, setLevels] = useState(
    "Incorrect or unhelpful\nPartially correct\nCorrect and helpful",
  );
  const top = levels.split("\n").filter((l) => l.trim()).length - 1;
  const question = rubric
    ? "Rate the quality of this response.\n{{input}}"
    : kind === "noul"
      ? "{{input}}"
      : support
        ? "Which department should handle this ticket?\n{{input}}"
        : "Select the best option.\n{{input}}";
  return (
    <>
      <input type="hidden" name="grader" value="exact" />
      <label>
        Decision type
        <select
          name="decisionType"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          <option value="noul">Yes / No</option>
          <option value="choice">Multiple choice or classification</option>
          <option value="score">Rubric score</option>
        </select>
      </label>
      <label>
        Question template
        <textarea
          key={kind}
          name="prompt"
          required
          maxLength={4000}
          rows={3}
          defaultValue={question}
        />
      </label>
      <p>
        Use {"{{input}}"} once for each row. For open-ended answers or
        calculations, choose Flash-Lite.
      </p>
      {kind === "choice" && (
        <>
          <label>
            Choices · One per line
            <textarea
              name="criteria"
              required
              maxLength={4000}
              rows={4}
              defaultValue={
                support ? "Billing\nShipping\nAccount" : "A\nB\nC\nD"
              }
            />
          </label>
          <p>
            Each expected answer must match one of these choices. For different
            options per row, include them in the input and use letters as
            labels.
          </p>
        </>
      )}
      {kind === "noul" && (
        <p>
          Use Yes or No in the expected column. A Yes probability of 50% or
          higher counts as Yes.
        </p>
      )}
      {rubric && (
        <>
          <label>
            Rubric · One level per line, lowest to highest
            <textarea
              name="criteria"
              required
              maxLength={4000}
              rows={4}
              value={levels}
              onChange={(e) => setLevels(e.target.value)}
            />
          </label>
          <label>
            Minimum passing score
            <input
              type="number"
              name="minimum"
              min={0}
              max={Math.max(0, top)}
              step="any"
              required
              defaultValue="1.5"
            />
          </label>
          <p>
            Use 2–10 levels. Scores range from 0 to {Math.max(0, top)} and can
            include decimals. The minimum replaces the expected column. Include
            the question and chatbot reply in each input.
          </p>
        </>
      )}
      <label>
        Shared context (optional)
        <textarea
          name="context"
          maxLength={4000}
          rows={2}
          placeholder="Reference text or policy that applies to every question"
        />
      </label>
    </>
  );
}

export function NewRun({
  options,
  initial,
  keys,
  quota,
  rates,
}: {
  options: { name: string; id: string; count: number }[];
  initial: string;
  keys: KeyOptions;
  quota: DailyQuota;
  rates: ModelRates;
}) {
  const [selected, set] = useState(initial);
  function defaultKey(provider: Provider) {
    const own = keys.personal[provider];
    if (own && keys.enabled) return own.id;
    return keys.workspace[provider] ? "workspace" : "";
  }
  const [model, setModel] = useState<string>(
    () => models.find((m) => defaultKey(providerFor(m))) ?? models[0],
  );
  const provider = providerFor(model);
  const [credential, setCredential] = useState(() => defaultKey(provider));
  const personal = keys.enabled ? keys.personal[provider] : undefined;
  const live =
    credential === "workspace"
      ? keys.workspace[provider]
      : !!personal && personal.id === credential;
  const native = model === decisionModel;
  const rpm = modelRate(model, rates);
  const [error, action, busy] = useActionState(launch, "");
  const count = options.find((d) => d.id === selected)?.count ?? 0;
  const [textMode, setTextMode] = useState<EvaluationMode>("independent");
  const [decisionMode, setDecisionMode] = useState<EvaluationMode>("large");
  const mode = native ? decisionMode : textMode;
  const setMode = native ? setDecisionMode : setTextMode;
  const grouped = mode !== "independent";
  const calls = Math.ceil(count / groupLimit(mode, model));
  const problem = [
    runProblem(quota.runs.remaining),
    caseProblem(quota.cases, count),
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <form action={action} className="panel form">
      <Quotas quota={quota} />
      <label>
        Dataset
        <select
          name="datasetId"
          value={selected}
          onChange={(e) => set(e.target.value)}
        >
          {options.map((d) => (
            <option value={d.id} key={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model
        <select
          name="model"
          value={model}
          onChange={(event) => {
            const id = event.target.value;
            if (providerFor(id) !== provider)
              setCredential(defaultKey(providerFor(id)));
            setModel(id);
          }}
        >
          {models.map((m) => (
            <option value={m} key={m}>
              {providerFor(m) === "groq" ? "Groq · " : "Google · "}
              {modelLabel(m)}
            </option>
          ))}
        </select>
      </label>
      <div>
        <label>
          API key
          <select
            name="credential"
            value={live ? credential : ""}
            required
            onChange={(event) => setCredential(event.target.value)}
          >
            {!live && (
              <option disabled value="">
                Select a {providerLabel[provider]} key
              </option>
            )}
            {personal && (
              <option value={personal.id}>
                My {providerLabel[provider]} key
              </option>
            )}
            {keys.workspace[provider] && (
              <option value="workspace">
                Workspace {providerLabel[provider]} key
              </option>
            )}
          </select>
        </label>
        <p className="mt-2" aria-live="polite">
          {live
            ? credential === "workspace"
              ? "Uses the workspace provider account."
              : "Uses your personal provider account and its quota."
            : "Add a key or choose another model."}{" "}
          <WorkspaceLink className="accent" href="/keys">
            Manage API keys
          </WorkspaceLink>
        </p>
      </div>
      {native ? (
        <DecisionFields key={selected} support={selected === "support"} />
      ) : (
        <>
          <label>
            Prompt
            <textarea
              key={selected}
              required
              maxLength={4000}
              name="prompt"
              rows={5}
              defaultValue={
                selected === "support"
                  ? "Classify this ticket as Billing, Shipping or Account. Return only the label.\n{{input}}"
                  : "Answer with just the answer.\n{{input}}"
              }
            />
          </label>
          <p>Use {"{{input}}"} where the test case should go.</p>
          <label>
            Grader
            <select name="grader">
              {Object.entries(graders).map(([k, v]) => (
                <option value={k} key={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <label>
        Evaluation mode
        <select
          name="mode"
          value={mode}
          onChange={(e) => setMode(e.target.value as EvaluationMode)}
        >
          <option value="independent">
            Independent · One question per request
          </option>
          <option value="grouped">
            Grouped · Up to {QUESTIONS_PER_REQUEST} short questions per request
          </option>
          <option value="large">
            Large group · Up to{" "}
            {groupLimit("large", model).toLocaleString("en-US")} short questions
            per request
          </option>
        </select>
      </label>
      {native && grouped && (
        <p>
          Each row is a separate question in the Decisions API. Only the shared
          context applies to every row.
        </p>
      )}
      {!native && grouped && (
        <p>
          {mode === "large"
            ? "Use for short, trusted inputs with brief answers. Large groups can take longer or miss answers. "
            : "Best for short answers, labels and calculations. "}
          Questions in the same request can influence each other. Use
          independent mode when rows must stay separate.
          {mode === "large" &&
            provider === "groq" &&
            " If your Groq plan allows only 8,000 tokens per minute, use the 20-question option."}
        </p>
      )}
      <div aria-live="polite">
        <p>
          {grouped
            ? `${count.toLocaleString("en-US")} questions · As few as `
            : ""}
          {calls.toLocaleString("en-US")} model {calls === 1 ? "call" : "calls"}{" "}
          before retries
          {count > BATCH_SIZE &&
            ` · ${Math.ceil(count / BATCH_SIZE)} result pages of up to ${BATCH_SIZE} rows`}
        </p>
        <p>
          {mode === "large"
            ? "Each response can take up to 3 minutes before a timeout. Longer inputs and retries can require more requests."
            : grouped && calls === 1
              ? "The first request can start as soon as a worker and quota are available."
              : `About ${timeEstimate(calls, rpm)} at ${rpm} calls per minute, plus queue time and retries.`}{" "}
          {mode === "grouped" && "Long inputs can require more calls. "}
          {quota.cases === null
            ? "Keep the local server running."
            : "You can leave this page after starting."}
        </p>
        {!problem && quota.cases && (
          <p>
            This run uses one run and {count.toLocaleString("en-US")} shared
            cases.{" "}
            {count === quota.cases.remaining
              ? "It will use all remaining cases today."
              : `${(quota.cases.remaining - count).toLocaleString("en-US")} shared cases would remain.`}
          </p>
        )}
      </div>
      <strong role="alert">{problem || error}</strong>
      <button disabled={busy || !live || !!problem}>
        <Play />
        {busy ? "Starting…" : "Start run"}
      </button>
    </form>
  );
}
