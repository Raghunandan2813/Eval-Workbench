import type { Dataset } from "./schema";
import { displayStatus } from "./queue-status";

type Item = Dataset["cases"][number];
type Source = { owner: string; datasetId: string; id: string; status: string };
type Window = {
  items: Item[];
  complete: boolean;
  initial: boolean;
  bytes: number;
  expires: number;
  cursor?: { id: string; version: string; position: number };
};

function key(source: Source) {
  return JSON.stringify([source.owner, source.datasetId]);
}

// The other input and answer cells of a multi-column row, counted the
// same conservative way as the row's own strings. The worker never loads
// uploaded outputs; they are counted only so no cell can go uncounted.
function extraBytes(extra: Item["extra"]) {
  if (!extra) return 0;
  let bytes = 256;
  for (const cells of [extra.inputs, extra.answers, extra.outputs])
    for (const cell of cells ?? []) bytes += 64 + 2 * (cell?.length ?? 0);
  return bytes;
}

// Uploads are immutable. Every new upload gets a new dataset ID. Each
// scheduler owns its own bounded cache and never stores a key or a model output.
export class QuestionCache {
  private windows = new Map<string, Window>();
  private bytes = 0;
  constructor(
    private readonly budget: number,
    private readonly clock = () => performance.now(),
  ) {}

  private remove(id: string) {
    const old = this.windows.get(id);
    if (old) this.bytes -= old.bytes;
    this.windows.delete(id);
  }

  expire() {
    const now = this.clock();
    for (const [id, entry] of this.windows) {
      if (entry.expires > now) break;
      this.remove(id);
    }
  }

  remember(source: Source, items: Item[], complete: boolean) {
    const id = key(source);
    this.remove(id);
    // Conservative accounting for strings, object headers and map entries.
    let bytes = 512 + 2 * id.length;
    for (const row of items) {
      bytes +=
        384 +
        2 *
          (row.id.length +
            row.datasetId.length +
            row.input.length +
            (row.expected?.length ?? 0)) +
        extraBytes(row.extra);
      if (bytes > this.budget) return;
    }
    for (const oldest of this.windows.keys()) {
      if (this.bytes + bytes <= this.budget) break;
      this.remove(oldest);
    }
    this.bytes += bytes;
    this.windows.set(id, {
      items,
      complete,
      bytes,
      initial: displayStatus(source.status) === "queued",
      expires: this.clock() + 120_000,
    });
  }

  // The row version is the one returned by the successful, lease-guarded
  // PostgreSQL UPDATE. Another claim, retry or recovery invalidates this cursor.
  advance(source: Source, version: string, position: number) {
    const entry = this.windows.get(key(source));
    if (entry) entry.cursor = { id: source.id, version, position };
  }

  read(source: Source, version: string, capacity: number) {
    const entry = this.windows.get(key(source));
    if (!entry || entry.expires <= this.clock()) return;
    const state = displayStatus(source.status);
    let start = 0;
    if (state === "running") {
      const cursor = entry.cursor;
      if (!cursor || cursor.id !== source.id || cursor.version !== version)
        return;
      start = cursor.position - entry.items[0].position;
      if (start < 0 || entry.items[start]?.position !== cursor.position) return;
    } else if (state !== "queued" || !entry.initial) return;
    // Always retain a lookahead row unless this window reached the actual end.
    if (!entry.complete && entry.items.length - start <= capacity) return;
    return entry.items
      .slice(start, start + capacity + 1)
      .map((item) => ({ item, retries: 0 }));
  }
}

export function createQuestionCache() {
  const mb = Number(process.env.WORKER_CACHE_MB?.trim() || "16");
  if (Number.isInteger(mb) && mb > 0 && mb <= 64)
    return new QuestionCache(mb * 1024 * 1024);
}
