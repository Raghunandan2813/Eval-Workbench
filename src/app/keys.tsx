"use client";
import { useActionState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { aiModelNames, isAiProvider, type AiProvider } from "@/lib/ai-models";
import { aiModels } from "@/lib/ai-test";
import {
  aKey,
  providerLabel,
  providers,
  type KeyOptions,
  type Provider,
} from "@/lib/eval";
import { testKey, updateKey } from "./key-actions";

const links: Record<Provider, string> = {
  gemini: "https://aistudio.google.com/apikey",
  groq: "https://console.groq.com/keys",
  anthropic: "https://platform.claude.com/keys/api-keys",
  openai: "https://platform.openai.com/settings/organization/api-keys",
};
const uses: Record<Provider, string> = {
  groq: "GPT-OSS 20B and 120B",
  gemini: "Gemini 3.5 Flash-Lite",
  anthropic: aiModelNames("anthropic"),
  openai: aiModelNames("openai"),
};

// Keyed by the saved key's ID, so a new key starts without the last key's
// result.
function KeyTestForm({
  provider,
  version,
}: {
  provider: AiProvider;
  version: string;
}) {
  const [result, action, busy] = useActionState(testKey, {
    ok: false,
    message: "",
  });
  const { name } = aiModels[provider];
  return (
    <form action={action}>
      <input type="hidden" name="provider" value={provider} />
      <input type="hidden" name="version" value={version} />
      <p>
        Asks {name} “What is 17 × 23?” at low effort and shows the answer,
        tokens and cost. It usually costs well under a cent.
      </p>
      <div>
        <button className="secondary" disabled={busy}>
          Send a test question
        </button>
      </div>
      {busy ? (
        <p role="status">Asking {name}…</p>
      ) : (
        result.message &&
        (result.ok ? (
          <p role="status">
            {result.message} <span className="muted">{result.detail}</span>
          </p>
        ) : (
          <strong role="alert">{result.message}</strong>
        ))
      )}
    </form>
  );
}

function ProviderCard({
  provider,
  options,
  member,
}: {
  provider: Provider;
  options: KeyOptions;
  member: boolean;
}) {
  const [result, action, busy] = useActionState(updateKey, {
    ok: false,
    message: "",
  });
  const saved = options.personal[provider];
  const name = providerLabel[provider];
  // Claude and OpenAI keys are only ever personal: there's no workspace key.
  const ai = isAiProvider(provider);
  const fields = (
    <>
      <input type="hidden" name="provider" value={provider} />
      <input type="hidden" name="version" value={saved?.id ?? ""} />
    </>
  );
  return (
    <section className="panel key-card">
      <div className="key-title">
        <h2>{name}</h2>
        <span className={saved ? "Passed" : "Pending"}>
          {saved ? "Saved" : "No personal key"}
        </span>
      </div>
      <p>
        {uses[provider]} ·{" "}
        {!ai && options.workspace[provider]
          ? "Workspace key available"
          : "Personal key required"}
      </p>
      {saved && (
        <p>
          Saved on {saved.saved} UTC. Replacing or removing this key stops
          unfinished runs using it after any requests already in flight.
        </p>
      )}
      {member && options.enabled && (
        <form action={action}>
          {fields}
          <input type="hidden" name="operation" value="save" />
          <label>
            {saved ? "New " : ""}
            {name} API key
            {/* Browsers fill password boxes with a saved password unless
                told this is a new one, and it would be saved as the key. */}
            <input
              type="password"
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              spellCheck={false}
              name="apiKey"
              maxLength={512}
              minLength={16}
              placeholder="Paste a key"
              required
            />
          </label>
          <div className="key-controls">
            <a
              className="accent"
              href={links[provider]}
              target="_blank"
              rel="noopener noreferrer"
            >
              Get {aKey(provider)} ↗
            </a>
            <button disabled={busy}>
              <KeyRound size={16} />
              {saved ? "Replace key" : "Save key"}
            </button>
          </div>
        </form>
      )}
      {ai && saved && member && options.enabled && (
        // Not plain saved.id: the remove section below already uses that key.
        <KeyTestForm
          key={"test:" + saved.id}
          provider={provider}
          version={saved.id}
        />
      )}
      {saved && (
        <details key={saved.id}>
          <summary>Remove personal key</summary>
          <form action={action}>
            {fields}
            <input type="hidden" name="operation" value="remove" />
            <p>
              This deletes your saved copy in WorkBench. You can revoke the
              original at {name}.
            </p>
            <button className="secondary" disabled={busy}>
              Confirm removal
            </button>
          </form>
        </details>
      )}
      {busy ? (
        <p role="status">Updating key…</p>
      ) : (
        result.message &&
        (result.ok ? (
          <p role="status">{result.message}</p>
        ) : (
          <strong role="alert">{result.message}</strong>
        ))
      )}
    </section>
  );
}

export function KeySettings({
  options,
  member,
  local,
}: {
  options: KeyOptions;
  member: boolean;
  local: boolean;
}) {
  return (
    <>
      <div className="key-intro">
        <ShieldCheck aria-hidden size={22} />
        <p>
          Personal keys are encrypted on the server and used only for your runs
          and tests. Your provider may charge you for usage. WorkBench’s daily
          limits still apply.
        </p>
      </div>
      {local ? (
        <p className="mb-5">
          Personal keys require a signed-in account with a database. For this
          local demo, configure GROQ_API_KEY or GEMINI_API_KEY on the server.
        </p>
      ) : (
        !options.enabled && (
          <p className="mb-5">
            Personal key storage is unavailable. Ask the administrator to
            configure the encryption secret on both the web app and worker.
          </p>
        )
      )}
      <div className="key-grid">
        {providers.map((provider) => (
          <ProviderCard
            key={provider}
            member={member}
            provider={provider}
            options={options}
          />
        ))}
      </div>
    </>
  );
}
