"use client";
import { useActionState, useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { launch, upload } from "./actions";
import { models, graders } from "@/lib/eval";
import {
  BATCH_SIZE,
  CASE_RANGE,
  MAX_UPLOAD_BYTES,
  FILE_LIMIT,
} from "@/lib/limits";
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
  const [tooLarge, setTooLarge] = useState(false);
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
        {tooLarge ? `Choose a file up to ${FILE_LIMIT}.` : error}
      </strong>
      <button disabled={busy || tooLarge}>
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
  daily,
  rpm,
}: {
  options: { name: string; id: string; count: number }[];
  initial: string;
  live: boolean;
  daily: number | null;
  rpm: number;
}) {
  const [selected, set] = useState(initial);
  const [error, action, busy] = useActionState(launch, "");
  const count = options.find((d) => d.id === selected)?.count ?? 0;
  const minutes = Math.ceil(count / rpm);
  const overBudget = daily !== null && count > daily;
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
      <div aria-live="polite">
        <p>
          {count.toLocaleString("en-US")} model calls before retries
          {count > BATCH_SIZE &&
            ` · ${Math.ceil(count / BATCH_SIZE)} batches of up to ${BATCH_SIZE}`}
        </p>
        {count > BATCH_SIZE && (
          <p>
            At {rpm} calls per minute, allow about{" "}
            {Math.floor(minutes / 60) > 0 && `${Math.floor(minutes / 60)} h `}
            {minutes % 60} min or longer.{" "}
            {daily === null
              ? "Keep the local server running."
              : "The worker continues after you leave this page."}
          </p>
        )}
        {daily !== null && count >= daily && (
          <strong>
            {overBudget ? "This exceeds" : "This run needs"} the entire shared
            daily allowance of {daily.toLocaleString("en-US")} cases.{" "}
            {overBudget
              ? "Choose a smaller dataset."
              : "Any cases used today will prevent it from starting."}
          </strong>
        )}
      </div>
      {!live && (
        <p>
          Live runs need GROQ_API_KEY in .env.local. Restart the server after
          adding it.
        </p>
      )}
      <strong>{error}</strong>
      <button disabled={busy || !live || overBudget}>
        <Play />
        {busy ? "Starting…" : "Start run"}
      </button>
    </form>
  );
}
