"use client";
import { useActionState, useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { launch, upload } from "./actions";
import { models, graders } from "@/lib/eval";
import { UploadCloud, Play } from "lucide-react";
export function Refresh({
  runId,
  status,
  count,
}: {
  runId: string;
  status: string;
  count: number;
}) {
  const router = useRouter();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    function schedule() {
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
  }, [router, runId, status, count]);
  return null;
}
export function Upload() {
  const [error, action, busy] = useActionState(upload, "");
  return (
    <form action={action} className="panel form">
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
        <input type="file" accept=".csv,.json" required name="file" />
      </label>
      <p>
        CSV or JSON · 1–50 cases · 500 KB maximum
        <br />
        Include input and optionally expected for each case.
      </p>
      <a className="accent" download href="/sample-upload.csv">
        Download sample CSV
      </a>
      <strong>{error}</strong>
      <button disabled={busy}>
        <UploadCloud />
        {busy ? "Saving…" : "Create dataset"}
      </button>
    </form>
  );
}
export function NewRun({
  options,
  initial,
  live,
}: {
  options: { name: string; id: string; count: number }[];
  initial: string;
  live: boolean;
}) {
  const [selected, set] = useState(initial);
  const [error, action, busy] = useActionState(launch, "");
  return (
    <form action={action} className="panel form">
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
        Groq model
        <select name="model">
          {models.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </label>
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
      <p>
        This will make {options.find((d) => d.id === selected)?.count} model
        calls.
      </p>
      {!live && (
        <p>
          Live runs need GROQ_API_KEY in .env.local. Restart the server after
          adding it.
        </p>
      )}
      <strong>{error}</strong>
      <button disabled={busy || !live}>
        <Play />
        {busy ? "Starting…" : "Start run"}
      </button>
    </form>
  );
}
