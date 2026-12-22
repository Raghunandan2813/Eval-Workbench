"use client";

import { Layers, RotateCw } from "lucide-react";

// A page that fails to load shows this, in the app's dark look, instead of
// Next.js's own page, which follows the computer's light or dark setting.
// An error from the server arrives without its message, so only its
// reference is shown: the same one the server log has. The links load the
// home page afresh, so nothing from the failed page is kept.
export default function ErrorPage({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const reference =
    error instanceof Error &&
    "digest" in error &&
    typeof error.digest === "string"
      ? error.digest
      : undefined;
  return (
    <main>
      <a href="/" className="brand mb-8 justify-center">
        <Layers />
        Eval Workbench
      </a>
      <section className="panel mx-auto max-w-[480px] space-y-4 p-6 text-center sm:p-8">
        <h1>This page couldn’t load</h1>
        <p>Something went wrong on our side. Try again in a moment.</p>
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button" onClick={() => retry()}>
            <RotateCw aria-hidden />
            Try again
          </button>
          <a className="btn secondary" href="/">
            Go to home page
          </a>
        </div>
        {reference && <p>Reference {reference}</p>}
      </section>
    </main>
  );
}
