type Progress = { status: string; count: number };

// A short run can finish during the initial page load. Check promptly,
// then back off while the worker is busy or the provider is throttling.
export function watchRun(
  runId: string,
  initial: Progress & { finalGroup?: boolean },
  onStatus: (status: string) => void,
  refresh: () => void,
) {
  let { status } = initial;
  let checks = 0;
  let timer: ReturnType<typeof setTimeout>;
  let current: AbortController | undefined;
  let disposed = false;

  function schedule(refreshing = false) {
    if (disposed || document.visibilityState !== "visible") return;
    // A second batch can finish while the first page of answers renders.
    // Keep the quick checks bounded for long-running or throttled requests.
    const quick =
      (initial.count === 0 || initial.finalGroup) && status !== "retrying";
    const delay = quick ? [650, 850, 1400, 2500, 4000][checks++] : undefined;
    // A slow or interrupted page refresh must not stop updates forever.
    const ms = refreshing
      ? 8000
      : (delay ?? (status === "queued" ? 10000 : 5000));
    timer = setTimeout(poll, ms + Math.random() * (delay ? 200 : 2000));
  }

  async function poll() {
    if (disposed || current || document.visibilityState !== "visible") return;
    const request = new AbortController();
    current = request;
    const timeout = setTimeout(() => request.abort(), 10000);
    let refreshing = false;
    try {
      const response = await fetch(
        "/api/runs/" + encodeURIComponent(runId) + "/progress",
        { cache: "no-store", signal: request.signal },
      );
      if (request.signal.aborted) return;
      if (response.status === 401 || response.status === 404) {
        refreshing = true;
        refresh();
        return;
      }
      if (!response.ok) return;
      const next: Progress = await response.json();
      if (request.signal.aborted) return;
      if (
        next.count !== initial.count ||
        next.status === "completed" ||
        next.status === "failed"
      ) {
        refreshing = true;
        refresh();
      } else if (next.status !== status) {
        // No answers changed. Update the label without fetching the page.
        status = next.status;
        checks = 0;
        onStatus(status);
      }
    } catch {
      // Retry on the next scheduled check after a network failure.
    } finally {
      clearTimeout(timeout);
      if (current === request) {
        current = undefined;
        schedule(refreshing);
      }
    }
  }

  function pause() {
    clearTimeout(timer);
    current?.abort();
    current = undefined;
  }
  function visibilityChanged() {
    if (document.visibilityState === "visible") void poll();
    else pause();
  }
  document.addEventListener("visibilitychange", visibilityChanged);
  schedule();
  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", visibilityChanged);
    pause();
  };
}
