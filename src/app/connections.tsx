"use client";
import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Bot, Send } from "lucide-react";
import {
  removeConnection,
  saveConnection,
  testConnection,
} from "./connection-actions";
import {
  defaultBody,
  CHATBOT_RPM,
  CHATBOT_TIMEOUT_SECONDS,
  MAX_CHATBOT_RPM,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  PRICE_PATTERN,
  PRICE_RULE,
  type ConnectionFormat,
  type ConnectionView,
} from "@/lib/connections";

// React clears a form after its action finishes, even when the server
// refuses it. Handling the submit here keeps what the person typed. The
// button they pressed goes along, as in an ordinary submit.
export function keepFields(dispatch: (data: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const { submitter } = event.nativeEvent as SubmitEvent;
    const data = new FormData(event.currentTarget, submitter);
    startTransition(() => dispatch(data));
  };
}

function Outcome({
  busy,
  result,
  pending,
}: {
  busy: boolean;
  result: { ok: boolean; message: string };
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

export function ConnectionForm({
  initial,
  storage,
}: {
  initial?: ConnectionView;
  storage: boolean;
}) {
  const [result, action, busy] = useActionState(saveConnection, {
    ok: false,
    message: "",
  });
  const [format, setFormat] = useState<ConnectionFormat>(
    initial?.format ?? "openai",
  );
  const key = useRef<HTMLInputElement>(null);
  const remove = useRef<HTMLInputElement>(null);
  // Password managers fill password boxes on their own and ignore
  // autocomplete="off". Whatever is in the box replaces the saved key and
  // is sent to the chatbot, even a sign-in password. So a saved key has no
  // box until the person chooses to replace it.
  const [replacing, setReplacing] = useState(false);
  const keyBox = !initial?.hasKey || replacing;
  // A saved key is never shown again, so clear the field after saving.
  useEffect(() => {
    if (!result.ok) return;
    if (key.current) key.current.value = "";
    if (remove.current) remove.current.checked = false;
    setReplacing(false);
  }, [result]);
  // Focus the box that "Replace key" opened, not on the first render.
  useEffect(() => {
    if (replacing) key.current?.focus();
  }, [replacing]);
  const s = initial?.settings ?? {};
  const openai = format === "openai";
  return (
    <form action={action} onSubmit={keepFields(action)} className="panel form">
      <input type="hidden" name="id" value={initial?.id ?? ""} />
      <input type="hidden" name="version" value={initial?.version ?? 0} />
      <label>
        Name
        <input
          name="name"
          required
          maxLength={60}
          defaultValue={initial?.name ?? ""}
          placeholder="Test bot"
        />
      </label>
      <label>
        Format
        <select
          name="format"
          value={format}
          onChange={(e) => setFormat(e.target.value as ConnectionFormat)}
        >
          <option value="openai">
            OpenAI-compatible chat · Groq, OpenAI and most chat APIs
          </option>
          <option value="json">Custom JSON · Any other chatbot</option>
        </select>
      </label>
      <div>
        <label>
          Address
          <input
            name="url"
            type="url"
            required
            maxLength={2048}
            pattern="https://.+"
            title="A public address that starts with https://"
            spellCheck={false}
            defaultValue={initial?.url ?? ""}
            placeholder={
              openai
                ? "https://api.groq.com/openai/v1/chat/completions"
                : "https://your-chatbot.example.com/chat"
            }
          />
        </label>
        <p className="mt-2">
          The full address WorkBench sends each message to. It must be public
          and start with https://.
        </p>
      </div>
      <div>
        {keyBox ? (
          <label>
            Key
            {/* new-password: browsers don't fill in a saved password. The
                data attributes ask common password managers to skip it. */}
            <input
              ref={key}
              name="key"
              type="password"
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              spellCheck={false}
              maxLength={4096}
              placeholder={
                initial?.hasKey
                  ? "Paste the new key"
                  : "Optional · Paste the chatbot’s API key"
              }
            />
          </label>
        ) : (
          <>
            <b className="field-name">Key</b>
            <div className="saved-key">
              <span>
                Saved
                {initial?.hint ? ", ending in " + initial.hint : ""}
              </span>
              <button
                type="button"
                className="secondary"
                onClick={() => setReplacing(true)}
              >
                Replace key
              </button>
            </div>
          </>
        )}
        {replacing && (
          <button
            type="button"
            className="secondary keep-key"
            onClick={() => setReplacing(false)}
          >
            Keep the saved key
          </button>
        )}
        <p className="mt-2">
          {storage
            ? "Encrypted on the server and only sent to this address. If you change the address, enter the key again."
            : "Key storage is unavailable. You can still add a chatbot that needs no key."}
        </p>
      </div>
      {initial?.hasKey && (
        <label className="choice">
          <input ref={remove} type="checkbox" name="removeKey" />
          <span>Remove the saved key</span>
        </label>
      )}
      {openai ? (
        <>
          <label>
            Model
            <input
              name="model"
              required
              maxLength={200}
              spellCheck={false}
              defaultValue={s.model ?? ""}
              placeholder="openai/gpt-oss-20b"
            />
          </label>
          <div>
            <label>
              Instructions (optional)
              <textarea
                name="system"
                maxLength={4000}
                rows={3}
                defaultValue={s.system ?? ""}
                placeholder="You are the support assistant of a shoe shop. Answer in one short sentence."
              />
            </label>
            <p className="mt-2">
              Sent as the system message before every test message.
            </p>
          </div>
          <div>
            {/* Text boxes, not number boxes: a number box changes what was
                typed (it drops a comma, so 0,05 becomes 5) and the mouse
                wheel can change it by accident. */}
            <div className="pair">
              <label>
                Input price (optional)
                <input
                  name="priceIn"
                  inputMode="decimal"
                  pattern={PRICE_PATTERN}
                  title={`Dollars per million tokens: ${PRICE_RULE}.`}
                  autoComplete="off"
                  spellCheck={false}
                  defaultValue={s.priceIn ?? ""}
                  placeholder="0.05"
                />
              </label>
              <label>
                Output price (optional)
                <input
                  name="priceOut"
                  inputMode="decimal"
                  pattern={PRICE_PATTERN}
                  title={`Dollars per million tokens: ${PRICE_RULE}.`}
                  autoComplete="off"
                  spellCheck={false}
                  defaultValue={s.priceOut ?? ""}
                  placeholder="0.08"
                />
              </label>
            </div>
            <p className="mt-2">
              Dollars per million tokens, from your provider’s price list. Runs
              started afterwards show their estimated cost.
            </p>
          </div>
        </>
      ) : (
        <>
          <div>
            <label>
              Request body
              <textarea
                name="body"
                required
                maxLength={4000}
                rows={4}
                spellCheck={false}
                defaultValue={s.body ?? defaultBody}
              />
            </label>
            <p className="mt-2">
              The JSON WorkBench sends. {"{{message}}"} is replaced by each test
              message.
            </p>
          </div>
          <div>
            <label>
              Answer field (optional)
              <input
                name="answer"
                maxLength={200}
                spellCheck={false}
                defaultValue={s.answer ?? ""}
                placeholder="reply"
              />
            </label>
            <p className="mt-2">
              Where the answer is in the reply, like reply or data.answer. Leave
              it empty if the chatbot replies with plain text.
            </p>
          </div>
          <div>
            <label>
              Key header
              <input
                name="header"
                maxLength={64}
                spellCheck={false}
                defaultValue={s.header ?? "Authorization"}
              />
            </label>
            <p className="mt-2">
              Authorization sends “Bearer” and the key. Any other header, like
              x-api-key, sends the key alone.
            </p>
          </div>
        </>
      )}
      <div>
        <div className="pair">
          <label>
            Messages per minute
            <input
              type="number"
              name="rpm"
              min={1}
              max={MAX_CHATBOT_RPM}
              step={1}
              defaultValue={initial?.rpm ?? CHATBOT_RPM}
            />
          </label>
          <label>
            Timeout in seconds
            <input
              type="number"
              name="timeout"
              min={MIN_TIMEOUT_SECONDS}
              max={MAX_TIMEOUT_SECONDS}
              step={1}
              defaultValue={
                initial ? initial.timeoutMs / 1000 : CHATBOT_TIMEOUT_SECONDS
              }
            />
          </label>
        </div>
        <p className="mt-2">
          WorkBench never sends this chatbot more messages a minute than this,
          across all your runs.
        </p>
      </div>
      {initial && (
        <p>
          Saving changes, except a new name or prices, stops unfinished runs
          that use this connection.
        </p>
      )}
      <Outcome busy={busy} result={result} pending="Saving…" />
      <button disabled={busy}>
        <Bot />
        {initial ? "Save changes" : "Save connection"}
      </button>
    </form>
  );
}

export function ConnectionTest({ id }: { id: string }) {
  const [result, action, busy] = useActionState(testConnection, {
    ok: false,
    message: "",
  });
  return (
    <form action={action} onSubmit={keepFields(action)} className="panel form">
      <h2 className="m-0">Test this connection</h2>
      <input type="hidden" name="id" value={id} />
      <label>
        Test message
        <textarea
          name="message"
          required
          maxLength={4000}
          rows={2}
          defaultValue="Hello! What can you help me with?"
        />
      </label>
      <Outcome busy={busy} result={result} pending="Waiting for the reply…" />
      {!busy && result.ok && result.reply !== undefined && (
        <p className="reply">{result.reply}</p>
      )}
      <button disabled={busy}>
        <Send />
        {busy ? "Sending…" : "Send test message"}
      </button>
    </form>
  );
}

export function DeleteConnection({ id }: { id: string }) {
  const [result, action, busy] = useActionState(removeConnection, {
    ok: false,
    message: "",
  });
  return (
    <section className="panel key-card">
      <details>
        <summary>Delete connection</summary>
        <form action={action}>
          <input type="hidden" name="id" value={id} />
          <p>
            Finished runs keep their results. Unfinished runs that use this
            connection stop.
          </p>
          <button className="secondary" disabled={busy}>
            Confirm delete
          </button>
        </form>
      </details>
      <Outcome busy={busy} result={result} pending="Deleting…" />
    </section>
  );
}
