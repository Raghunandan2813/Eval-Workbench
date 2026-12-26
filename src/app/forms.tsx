"use client";
import { useActionState, useState, useEffect, useRef } from "react";
import { watchRun } from "@/lib/run-progress";
import { useRouter } from "next/navigation";
import { launch, upload } from "./actions";
import { tryUpload } from "./guest-actions";
import { gradeOutputs } from "./instant-actions";
import {
  columnRoles,
  guessRoles,
  primaryInput,
  roleLabels,
  rolesProblem,
  MAX_FILE_COLUMNS,
  type ColumnRole,
} from "@/lib/columns";
import {
  aKey,
  formatCost,
  models,
  decisionModel,
  modelRate,
  type ModelRates,
  graders,
  modelLabel,
  providerFor,
  providerLabel,
  instantGraders,
  isChatbot,
  chatbotModel,
  MAX_LABEL_LENGTH,
  type InstantGrader,
  type Provider,
  type KeyOptions,
} from "@/lib/eval";
import { aiRunModel, groupLimits, typicalRowUsd } from "@/lib/ai-models";
import { CHATBOT_GRADER, type ChatbotOption } from "@/lib/connections";
import { WorkspaceLink } from "./navigation";
import { placeholderList, placeholderNames, rowSlots } from "@/lib/prompt";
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
  GUEST_FILE_LIMIT,
  GUEST_MAX_BYTES,
  GUEST_MAX_ROWS,
} from "@/lib/limits";
import { UploadCloud, Play, Zap } from "lucide-react";
export function RunProgress({
  runId,
  status,
  count,
  total,
  perRequest,
  errors,
  children,
}: {
  runId: string;
  status: string;
  count: number;
  total: number;
  perRequest: number;
  errors: number;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const [label, setLabel] = useState(status);
  const finalGroup = perRequest > 1 && total - count <= perRequest;
  useEffect(() => {
    return watchRun(runId, { status, count, finalGroup }, setLabel, () =>
      router.refresh(),
    );
  }, [router, runId, status, count, finalGroup]);
  return (
    <>
      {label === "queued" && children}
      {label === "retrying" && (
        <p className="mt-4" role="status">
          The worker will automatically retry unanswered questions. Completed
          answers are saved.
        </p>
      )}
      <h2 className="capitalize" role="status">
        {label} · {count.toLocaleString("en-US")}/
        {total.toLocaleString("en-US")} cases · {errors} errors
      </h2>
    </>
  );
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
// Preserve the same submission across allowance refreshes and retries.
// Opening a fresh form intentionally creates a new submission.
function Submission({ initial }: { initial: string }) {
  const [id] = useState(initial);
  return <input type="hidden" name="submission" value={id} />;
}
type CsvColumns = { names: string[]; roles: ColumnRole[] };

// Read only the start of a CSV to show its columns before upload. The
// parser is loaded on demand and uses the same delimiter detection as the
// server, which checks the roles against the full file again.
async function readColumns(file: File): Promise<CsvColumns | null> {
  if (!/\.csv$/i.test(file.name) || file.size > MAX_UPLOAD_BYTES) return null;
  const sample = (await file.slice(0, 65536).text()).replace(/^\uFEFF/, "");
  if (file.size > 65536 && !/[\r\n]/.test(sample)) return null;
  const { default: Papa } = await import("papaparse");
  const { data, errors } = Papa.parse<string[]>(sample, {
    preview: 10,
    skipEmptyLines: "greedy",
  });
  if (errors.some((e) => e.row === 0 && e.code !== "UndetectableDelimiter"))
    return null;
  const header = data[0];
  if (!Array.isArray(header) || header.length > MAX_FILE_COLUMNS) return null;
  const names = header.map((name) => String(name).trim());
  return { names, roles: guessRoles(names) };
}

function ColumnRoles({
  value,
  onChange,
}: {
  value: CsvColumns;
  onChange: (value: CsvColumns) => void;
}) {
  const { names, roles } = value;
  const primary = primaryInput(names, roles);
  // With two or more inputs, each input column gets its own placeholder,
  // named in the order the server stores them: the {{input}} column first.
  const inputs =
    primary < 0
      ? []
      : [
          primary,
          ...roles.flatMap((r, i) =>
            r === "input" && i !== primary ? [i] : [],
          ),
        ];
  const tags =
    inputs.length > 1 ? placeholderNames(inputs.map((i) => names[i])) : [];
  return (
    <fieldset className="columns">
      <legend>Columns</legend>
      <input type="hidden" name="roles" value={JSON.stringify(roles)} />
      <div className="column-roles">
        {names.map((name, i) => (
          <label key={i}>
            <span>
              {name || `Column ${i + 1} (unnamed)`}
              {tags.length > 0 && inputs.includes(i)
                ? " · {{" + tags[inputs.indexOf(i)] + "}}"
                : ""}
            </span>
            <select
              value={roles[i]}
              onChange={(event) =>
                onChange({
                  names,
                  roles: roles.map((role, k) =>
                    k === i ? (event.target.value as ColumnRole) : role,
                  ),
                })
              }
            >
              {columnRoles.map((role) => (
                <option key={role} value={role}>
                  {roleLabels[role]}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p>
        A row passes if its output matches any correct answer. After upload,
        each output column can be graded instantly, with no model or API key.
      </p>
    </fieldset>
  );
}

export function Upload({
  quota,
  submission,
}: {
  quota: DailyQuota;
  submission: string;
}) {
  const [error, action, busy] = useActionState(upload, "");
  const [tooLarge, setTooLarge] = useState(false);
  const [columns, setColumns] = useState<CsvColumns | null>(null);
  // Ignore a slow read of a file that was replaced by another choice.
  const chosen = useRef(0);
  const columnProblem = columns
    ? rolesProblem(columns.names, columns.roles)
    : "";
  return (
    <form action={action} className="panel form">
      <Submission initial={submission} />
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
          onChange={(event) => {
            const file = event.target.files?.[0];
            setTooLarge((file?.size ?? 0) > MAX_UPLOAD_BYTES);
            const ticket = ++chosen.current;
            setColumns(null);
            if (file)
              readColumns(file).then(
                (found) => ticket === chosen.current && setColumns(found),
                () => {},
              );
          }}
        />
      </label>
      {columns && <ColumnRoles value={columns} onChange={setColumns} />}
      <p>
        CSV or JSON · {CASE_RANGE} cases · {FILE_LIMIT} maximum
        <br />
        Include input and optionally expected for each case. A CSV can also have
        more input columns, several correct answers and output columns.
      </p>
      <span className="flex gap-4 flex-wrap">
        <a className="accent" download href="/sample-upload.csv">
          Download sample CSV
        </a>
        <a className="accent" download href="/sample-outputs.csv">
          Download sample with outputs
        </a>
      </span>
      <strong role="alert">
        {quota.uploads?.remaining === 0
          ? "No uploads left today. Your allowance resets at midnight UTC."
          : tooLarge
            ? `Choose a file up to ${FILE_LIMIT}.`
            : columnProblem || error}
      </strong>
      <button
        disabled={
          busy || tooLarge || !!columnProblem || quota.uploads?.remaining === 0
        }
      >
        <UploadCloud />
        {busy ? "Saving…" : "Create dataset"}
      </button>
    </form>
  );
}

// The landing page's free try: a CSV with your app's answers, uploaded
// without an account. Upload with the free try's limits. It needs an output
// column, because a visitor can only grade answers they already have.
export function TryUpload({ submission }: { submission: string }) {
  const [error, action, busy] = useActionState(tryUpload, "");
  // A file the free try can't take, said before uploading it.
  const [wrongFile, setWrongFile] = useState(false);
  const [columns, setColumns] = useState<CsvColumns | null>(null);
  const chosen = useRef(0);
  const problem = columns
    ? rolesProblem(columns.names, columns.roles) ||
      (columns.roles.includes("output")
        ? ""
        : "Mark the column with your app's answers as Output to grade.")
    : "";
  return (
    <form action={action} className="try-form">
      <Submission initial={submission} />
      <label>
        CSV file
        <input
          type="file"
          accept=".csv"
          required
          name="file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            const wrong =
              !!file &&
              (!/\.csv$/i.test(file.name) || file.size > GUEST_MAX_BYTES);
            setWrongFile(wrong);
            const ticket = ++chosen.current;
            setColumns(null);
            if (file && !wrong)
              readColumns(file).then(
                (found) => ticket === chosen.current && setColumns(found),
                () => {},
              );
          }}
        />
      </label>
      {columns && <ColumnRoles value={columns} onChange={setColumns} />}
      <label>
        Dataset name (optional)
        <input name="name" maxLength={80} placeholder="The file name" />
      </label>
      <p>
        Up to {GUEST_MAX_ROWS} rows and {GUEST_FILE_LIMIT}, with columns for the
        question, the correct answer and your app&apos;s answer.{" "}
        <a className="accent" download href="/sample-outputs.csv">
          Download the sample CSV
        </a>
      </p>
      <strong role="alert">
        {wrongFile
          ? `Choose a CSV file up to ${GUEST_FILE_LIMIT}.`
          : problem || error}
      </strong>
      <button disabled={busy || wrongFile || !!problem}>
        <UploadCloud />
        {busy ? "Uploading…" : "Upload and continue"}
      </button>
    </form>
  );
}

// Grade uploaded output columns in one step. Each column becomes a run.
export function GradeOutputs({
  datasetId,
  outputs,
  runs,
  submission,
}: {
  datasetId: string;
  outputs: string[];
  runs: Balance;
  submission: string;
}) {
  const [error, action, busy] = useActionState(gradeOutputs, "");
  const [kind, setKind] = useState<InstantGrader>("exact");
  const [picked, setPicked] = useState(() => outputs.map(() => true));
  const count = picked.filter(Boolean).length;
  const problem =
    runProblem(runs.remaining) ||
    (!count
      ? "Choose at least one output column."
      : count > runs.remaining
        ? `Grading ${count} output columns needs ${count} runs. You have ${runs.remaining} left today.`
        : "");
  return (
    <form action={action} className="panel form">
      <Submission initial={submission} />
      <input type="hidden" name="datasetId" value={datasetId} />
      <h2 className="m-0">Grade uploaded outputs</h2>
      <Allowance title="Your runs" value={runs} />
      <fieldset className="columns">
        <legend>Output columns</legend>
        {outputs.map((name, i) => (
          <label className="choice" key={name}>
            <input
              type="checkbox"
              name="output"
              value={i}
              checked={picked[i]}
              onChange={(event) =>
                setPicked(
                  picked.map((on, k) => (k === i ? event.target.checked : on)),
                )
              }
            />
            <span>{name}</span>
          </label>
        ))}
      </fieldset>
      <label>
        Grader
        <select
          name="grader"
          value={kind}
          onChange={(event) => setKind(event.target.value as InstantGrader)}
        >
          {Object.entries(instantGraders).map(([k, label]) => (
            <option value={k} key={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {kind === "number" && (
        <label>
          Tolerance (±)
          <input
            type="number"
            name="tolerance"
            min={0}
            step="any"
            defaultValue="0"
            required
          />
        </label>
      )}
      {kind === "fuzzy" && (
        <label>
          Minimum similarity (%)
          <input
            type="number"
            name="threshold"
            min={50}
            max={100}
            step={1}
            defaultValue={80}
            required
          />
        </label>
      )}
      <p>
        {kind === "number"
          ? "Compares the last number in each output with each correct answer. Use a dot for decimals."
          : kind === "regex"
            ? "Each correct answer is a pattern, checked anywhere in the output and ignoring case. Supports . [ ] ( ) | * + ? {n,m} ^ $ \\d \\w \\s \\b. Lookarounds and backreferences aren't supported."
            : kind === "fuzzy"
              ? "Passes when the output is at least this similar to a correct answer, ignoring case and extra spaces."
              : kind === "json_valid"
                ? "Checks that each output is valid JSON. Correct answers are not used."
                : "A row passes if its output matches any correct answer, ignoring case and surrounding spaces."}{" "}
        Results appear immediately and use one run per output column.
      </p>
      <strong role="alert">{problem || error}</strong>
      <button disabled={busy || !!problem}>
        <Zap />
        {busy ? "Grading…" : "Grade now"}
      </button>
    </form>
  );
}
function slotHint(placeholders: string[], single: string) {
  return placeholders.length > 1
    ? `Use ${placeholderList(placeholders)} where each row's values go.`
    : `Use {{${placeholders[0] ?? "input"}}} ${single}.`;
}
function DecisionFields({
  support,
  inputs,
  placeholders,
}: {
  support: boolean;
  inputs: string[];
  placeholders: string[];
}) {
  const [kind, setKind] = useState(support ? "choice" : "noul");
  const rubric = kind === "score";
  const [levels, setLevels] = useState(
    "Incorrect or unhelpful\nPartially correct\nCorrect and helpful",
  );
  const top = levels.split("\n").filter((l) => l.trim()).length - 1;
  const slots = rowSlots(inputs, placeholders);
  const question = rubric
    ? "Rate the quality of this response.\n" + slots
    : kind === "noul"
      ? slots
      : support
        ? "Which department should handle this ticket?\n" + slots
        : "Select the best option.\n" + slots;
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
        {slotHint(placeholders, "once for each row")} For open-ended answers or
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
  submission,
  options,
  initial,
  initialModel,
  chatbots,
  keys,
  quota,
  rates,
  spend,
}: {
  submission: string;
  options: {
    name: string;
    id: string;
    count: number;
    note?: string;
    inputs?: string[];
  }[];
  initial: string;
  // A chatbot to preselect, such as from its connection page.
  initialModel?: string;
  // Null when connections are unavailable, such as in the local demo.
  chatbots: ChatbotOption[] | null;
  keys: KeyOptions;
  quota: DailyQuota;
  rates: ModelRates;
  // Dollars this month's OpenAI and Claude calls cost, and may cost. Null
  // without an account.
  spend: { used: number; limit: number } | null;
}) {
  const [selected, set] = useState(initial);
  const note = options.find((d) => d.id === selected)?.note;
  const inputs = options.find((d) => d.id === selected)?.inputs ?? [];
  const placeholders = placeholderNames(inputs);
  function defaultKey(provider: Provider) {
    const own = keys.personal[provider];
    if (own && keys.enabled) return own.id;
    return keys.workspace[provider] ? "workspace" : "";
  }
  const [model, setModel] = useState<string>(() =>
    initialModel && chatbots?.some((c) => chatbotModel(c.id) === initialModel)
      ? initialModel
      : (models.find((m) => defaultKey(providerFor(m))) ?? models[0]),
  );
  // A chatbot uses its connection, so it needs no provider key.
  const chatbot = chatbots?.find((c) => chatbotModel(c.id) === model);
  const provider = isChatbot(model) ? null : providerFor(model);
  const [credential, setCredential] = useState(() =>
    provider ? defaultKey(provider) : "",
  );
  const personal =
    provider && keys.enabled ? keys.personal[provider] : undefined;
  const live = !provider
    ? !!chatbot
    : credential === "workspace"
      ? !!keys.workspace[provider]
      : !!personal && personal.id === credential;
  const native = model === decisionModel;
  // An OpenAI or Claude model, always on a personal key.
  const ai = aiRunModel(model);
  const rpm = chatbot ? chatbot.rpm : modelRate(model, rates);
  const [error, action, busy] = useActionState(launch, "");
  const count = options.find((d) => d.id === selected)?.count ?? 0;
  const [textMode, setTextMode] = useState<EvaluationMode>("independent");
  const [decisionMode, setDecisionMode] = useState<EvaluationMode>("large");
  const mode = chatbot ? "independent" : native ? decisionMode : textMode;
  const setMode = native ? setDecisionMode : setTextMode;
  const grouped = mode !== "independent";
  const calls = Math.ceil(count / groupLimit(mode, model));
  const modelOptions = models.map((m) => (
    <option value={m} key={m}>
      {providerFor(m) === "gemini" ? "Google" : providerLabel[providerFor(m)]}
      {" · " + modelLabel(m)}
    </option>
  ));
  const cost = ai ? typicalRowUsd(ai) * count : 0;
  const left = spend ? Math.max(0, spend.limit - spend.used) : Infinity;
  const problem = [
    runProblem(quota.runs.remaining),
    caseProblem(quota.cases, count),
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <form action={action} className="panel form">
      <Submission initial={submission} />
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
      {note && <p>{note}</p>}
      <label>
        {chatbots?.length ? "Model or chatbot" : "Model"}
        <select
          name="model"
          value={model}
          onChange={(event) => {
            const id = event.target.value;
            const next = isChatbot(id) ? null : providerFor(id);
            if (next && next !== provider) setCredential(defaultKey(next));
            setModel(id);
          }}
        >
          {chatbots?.length ? (
            <>
              <optgroup label="Models">{modelOptions}</optgroup>
              <optgroup label="Your chatbots">
                {chatbots.map((c) => (
                  <option value={chatbotModel(c.id)} key={c.id}>
                    Chatbot · {c.name}
                  </option>
                ))}
              </optgroup>
            </>
          ) : (
            modelOptions
          )}
        </select>
      </label>
      {chatbots && !chatbots.length && (
        <p>
          To test your own chatbot,{" "}
          <WorkspaceLink className="accent" href="/connections/new">
            add it in Connections
          </WorkspaceLink>
          .
        </p>
      )}
      {!provider ? (
        chatbot && (
          <p aria-live="polite">
            Sends each row to {chatbot.name} at {chatbot.host} as a message, up
            to {chatbot.rpm} a minute.{" "}
            <WorkspaceLink
              className="accent"
              href={"/connections/" + chatbot.id}
            >
              Edit connection
            </WorkspaceLink>
          </p>
        )
      ) : (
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
                  Select {aKey(provider)}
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
                : ai
                  ? `${providerLabel[provider]} charges your own account.`
                  : "Uses your personal provider account and its quota."
              : "Add a key or choose another model."}{" "}
            <WorkspaceLink className="accent" href="/keys">
              Manage API keys
            </WorkspaceLink>
          </p>
          {live && ai && (
            <p className="mt-2" aria-live="polite">
              <b>About {formatCost(cost)}</b> for{" "}
              {count.toLocaleString("en-US")} short{" "}
              {count === 1 ? "question" : "questions"} with short answers. Long
              or hard questions cost more.{" "}
              {spend &&
                (cost > left
                  ? `You have ${formatCost(left)} left of your ${formatCost(spend.limit)} limit this month, so this run would stop partway.`
                  : `You’ve used ${formatCost(spend.used)} of your ${formatCost(spend.limit)} limit this month. A run stops before it could pass the limit.`)}
            </p>
          )}
        </div>
      )}
      <div>
        <label>
          Version label (optional)
          <input
            name="label"
            maxLength={MAX_LABEL_LENGTH}
            autoComplete="off"
            spellCheck={false}
            placeholder="v2 · shorter prompt"
          />
        </label>
        <p className="mt-2">
          Shown instead of the run ID, so you can tell versions apart when you
          compare runs.
        </p>
      </div>
      {native ? (
        <DecisionFields
          key={selected}
          support={selected === "support"}
          inputs={inputs}
          placeholders={placeholders}
        />
      ) : (
        <>
          <label>
            {chatbot ? "Message" : "Prompt"}
            <textarea
              key={selected + (chatbot ? ":chatbot" : "")}
              required
              maxLength={4000}
              name="prompt"
              rows={chatbot ? 3 : 5}
              defaultValue={
                chatbot
                  ? rowSlots(inputs, placeholders)
                  : selected === "support"
                    ? "Classify this ticket as Billing, Shipping or Account. Return only the label.\n{{input}}"
                    : "Answer with just the answer.\n" +
                      rowSlots(inputs, placeholders)
              }
            />
          </label>
          <p>
            {slotHint(placeholders, "where the test case should go")}
            {chatbot &&
              " The chatbot receives this text as the user’s message."}
          </p>
          <label>
            Grader
            {/* A new default when switching between a model and a chatbot.
                A choice made by hand survives a change of dataset. */}
            <select
              name="grader"
              key={chatbot ? "chatbot" : "model"}
              defaultValue={chatbot ? CHATBOT_GRADER : undefined}
            >
              {Object.entries(graders).map(([k, v]) => (
                <option value={k} key={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {chatbot && (
            <p>
              Chatbots usually answer in full sentences.{" "}
              {graders[CHATBOT_GRADER]} passes a reply that includes a correct
              answer.
            </p>
          )}
        </>
      )}
      {chatbot ? (
        <input type="hidden" name="mode" value="independent" />
      ) : (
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
              Grouped · Up to {QUESTIONS_PER_REQUEST} short questions per
              request
            </option>
            <option value="large">
              Large group · Up to{" "}
              {groupLimit("large", model).toLocaleString("en-US")} short
              questions per request
            </option>
          </select>
        </label>
      )}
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
          {calls.toLocaleString("en-US")}{" "}
          {chatbot
            ? calls === 1
              ? "message"
              : "messages"
            : calls === 1
              ? "model call"
              : "model calls"}{" "}
          before retries
          {count > BATCH_SIZE &&
            ` · ${Math.ceil(count / BATCH_SIZE)} result pages of up to ${BATCH_SIZE} rows`}
        </p>
        <p>
          {mode === "large"
            ? `Each response can take up to ${ai ? groupLimits.timeoutMs / 60_000 : 3} minutes before a timeout. Longer inputs and retries can require more requests.`
            : grouped && calls === 1
              ? "The first request can start as soon as a worker and quota are available."
              : ai
                ? `${grouped ? "" : `About ${timeEstimate(calls, rpm)} or longer, at up to ${rpm} calls a minute. `}The model thinks before it answers, so hard questions take more time.`
                : `About ${timeEstimate(calls, rpm)} at ${rpm} ${chatbot ? "messages" : "calls"} per minute, plus queue time and retries.`}{" "}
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
