"use client";
import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Check, Copy } from "lucide-react";
import { makeToken, removeToken, type TokenResult } from "./token-actions";
import {
  MAX_TOKENS,
  parseMinRate,
  workflowMinutes,
  workflowYaml,
} from "@/lib/ci";
import type { CiChoices } from "@/lib/db/ci";
import { modelLabel } from "@/lib/eval";

const empty: TokenResult = { ok: false, message: "" };

function Outcome({
  busy,
  result,
  pending,
}: {
  busy: boolean;
  result: TokenResult;
  pending: string;
}) {
  if (busy) return <p role="status">{pending}</p>;
  if (!result.message) return null;
  return result.ok ? (
    <p role="status">{result.message}</p>
  ) : (
    <strong role="alert">{result.message}</strong>
  );
}

// Copies text, or selects it so a person can copy it themselves when the
// browser doesn't allow copying, such as on a plain http address. Give it
// the text as its key, so new text starts with a fresh button.
function CopyButton({
  text,
  target,
  label = "Copy",
}: {
  text: string;
  target: React.RefObject<HTMLInputElement | HTMLPreElement | null>;
  label?: string;
}) {
  const [state, setState] = useState<"" | "copied" | "select">("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      const node = target.current;
      if (node instanceof HTMLInputElement) node.select();
      else if (node) window.getSelection()?.selectAllChildren(node);
      setState("select");
    }
  }
  return (
    <button type="button" className="secondary copy" onClick={copy}>
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span aria-live="polite">
        {state === "copied"
          ? "Copied"
          : state === "select"
            ? "Selected. Copy it now"
            : label}
      </span>
    </button>
  );
}

export function TokenForm({ count }: { count: number }) {
  const [result, dispatch, busy] = useActionState(makeToken, empty);
  const name = useRef<HTMLInputElement>(null);
  const shown = useRef<HTMLInputElement>(null);
  // A new token clears the name. A refusal keeps what was typed.
  useEffect(() => {
    if (result.token && name.current) name.current.value = "";
  }, [result]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => dispatch(data));
  }
  const full = count >= MAX_TOKENS;
  return (
    <>
      <form className="token-form" onSubmit={submit}>
        <label>
          Token name
          <input
            ref={name}
            name="name"
            required
            maxLength={40}
            placeholder="GitHub Actions"
            autoComplete="off"
            disabled={full}
          />
        </label>
        <button disabled={busy || full}>Make token</button>
      </form>
      {full && (
        <p>
          You have {MAX_TOKENS} tokens, the most an account can have. Delete one
          to make another.
        </p>
      )}
      <Outcome busy={busy} result={result} pending="Making the token…" />
      {result.token && !busy && (
        <div className="new-token">
          <b>Copy this token now. It won’t be shown again.</b>
          <div className="copy-row">
            <input
              ref={shown}
              readOnly
              value={result.token}
              aria-label="New access token"
              onFocus={(event) => event.currentTarget.select()}
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
            />
            <CopyButton key={result.token} text={result.token} target={shown} />
          </div>
        </div>
      )}
    </>
  );
}

export type TokenRow = {
  id: string;
  name: string;
  hint: string;
  // Dates as the server wrote them, so every visitor sees the same text.
  made: string;
  used: string | null;
};

// The saved tokens. The outcome of a delete shows below the list, so it
// stays when the deleted token's row goes.
export function TokenList({ tokens }: { tokens: TokenRow[] }) {
  const [result, action, busy] = useActionState(removeToken, empty);
  // A delete's outcome stays until a new token is made.
  const [after, setAfter] = useState({ result, count: tokens.length });
  if (after.result !== result) setAfter({ result, count: tokens.length });
  const outcome = tokens.length > after.count ? empty : result;
  return (
    <>
      {tokens.length > 0 && (
        <ul className="token-list">
          {tokens.map((t) => (
            <li key={t.id}>
              <div>
                <b>{t.name}</b>
                <small>
                  Ending in {t.hint} · Made {t.made} ·{" "}
                  {t.used ? "Last used " + t.used : "Never used"}
                </small>
              </div>
              <details className="token-delete">
                <summary>Delete</summary>
                <form action={action}>
                  <input type="hidden" name="id" value={t.id} />
                  <p>CI that uses “{t.name}” stops working.</p>
                  <button className="secondary" disabled={busy}>
                    Confirm delete
                  </button>
                </form>
              </details>
            </li>
          ))}
        </ul>
      )}
      <Outcome busy={busy} result={outcome} pending="Deleting…" />
    </>
  );
}

const runName = (r: CiChoices["runs"][number]) =>
  (r.label || "Run " + r.id.slice(2, 9)) +
  " · " +
  (r.connection ? "Chatbot · " + r.connection : modelLabel(r.model));

// Writes the GitHub Actions file for the choices made here.
export function WorkflowBuilder({
  site,
  datasets,
  chatbots,
  runs,
}: {
  site: string;
  datasets: CiChoices["datasets"];
  chatbots: { id: string; name: string; rpm: number }[];
  runs: CiChoices["runs"];
}) {
  const [dataset, setDataset] = useState(datasets[0]?.id ?? "");
  const [chatbot, setChatbot] = useState(chatbots[0]?.id ?? "");
  const [min, setMin] = useState("80");
  const [baseline, setBaseline] = useState("");
  const code = useRef<HTMLPreElement>(null);
  const set = datasets.find((d) => d.id === dataset);
  const bot = chatbots.find((c) => c.id === chatbot);
  const earlier = runs.filter((r) => r.datasetId === dataset);
  // A baseline from another dataset can't be compared.
  const before = earlier.some((r) => r.id === baseline) ? baseline : "";
  const rate = min.trim();
  const valid = parseMinRate(rate) !== undefined;
  if (!set || !bot)
    return (
      <p>
        {!set
          ? "Upload a dataset first. Then choose it here."
          : "Add a chatbot connection first. Then choose it here."}
      </p>
    );
  const yaml = workflowYaml({
    site,
    dataset,
    connection: chatbot,
    minRate: rate,
    baseline: before,
    minutes: workflowMinutes(set.count, bot.rpm),
  });
  const beforeName = earlier.find((r) => r.id === before);
  return (
    <>
      <div className="pair">
        <label>
          Dataset
          <select value={dataset} onChange={(e) => setDataset(e.target.value)}>
            {datasets.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} · {d.count.toLocaleString("en-US")} rows
              </option>
            ))}
          </select>
        </label>
        <label>
          Chatbot
          <select value={chatbot} onChange={(e) => setChatbot(e.target.value)}>
            {chatbots.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="pair">
        <label>
          Lowest pass rate that passes (%)
          <input
            value={min}
            onChange={(e) => setMin(e.target.value)}
            inputMode="decimal"
            placeholder="No minimum"
            aria-invalid={!valid}
            aria-describedby="min-rule"
          />
        </label>
        <label>
          Compare with
          <select value={before} onChange={(e) => setBaseline(e.target.value)}>
            <option value="">No earlier run</option>
            {earlier.map((r) => (
              <option key={r.id} value={r.id}>
                {runName(r)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p id="min-rule">
        {valid
          ? "Request errors count as failures. Leave the rate empty to pass any finished run."
          : "Enter a number from 0 to 100, like 80."}
      </p>
      {valid && (
        <>
          <ol className="steps">
            <li>
              Make a token above. In your GitHub repository, open Settings →
              Secrets and variables → Actions → New repository secret. Name it{" "}
              <code>WORKBENCH_TOKEN</code> and paste the token.
            </li>
            <li>
              Save this file in the repository as{" "}
              <code>.github/workflows/workbench.yml</code> and push it.
            </li>
            <li>
              Open a pull request. WorkBench tests the chatbot with every row of{" "}
              {set.name}. The check passes when{" "}
              {rate ? `the pass rate is at least ${rate}%` : "the run finishes"}
              {beforeName
                ? ` and no answer that passed in ${beforeName.label || "Run " + beforeName.id.slice(2, 9)} fails`
                : ""}
              . The run’s version label is the commit.
            </li>
          </ol>
          <div className="code-box">
            <pre ref={code} tabIndex={0} aria-label="Workflow file">
              <code>{yaml}</code>
            </pre>
            <CopyButton
              key={yaml}
              text={yaml}
              target={code}
              label="Copy file"
            />
          </div>
        </>
      )}
    </>
  );
}
