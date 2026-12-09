// Sends audio chunks for transcription while the recording carries on.
// Pure logic (the actual network call is injected), so it is unit tested in Node.
//
// - A few chunks are sent at a time, so a slow network does not stall the recording.
// - Temporary failures (no signal, server busy) are retried with a growing delay.
// - Permanent failures (wrong access code, credits exhausted) stop the queue at once
//   and are reported, because retrying cannot fix them.
// - The transcript is always assembled in recording order, whatever order replies arrive in.

/** Errors that will not be fixed by trying again. */
const FATAL_STATUSES = new Set([400, 401, 402, 403, 404, 409, 413, 422]);

export function isFatal(error) {
  return Boolean(error && FATAL_STATUSES.has(error.status));
}

export class UploadQueue {
  /**
   * @param {object} opts
   * @param {(item: object) => Promise<{text: string, language_code?: string}>} opts.send
   * @param {() => void} [opts.onUpdate] called whenever anything changes
   * @param {number} [opts.concurrency]
   * @param {number} [opts.maxAttempts]
   * @param {(attempt: number) => number} [opts.backoffMs]
   * @param {(ms: number) => Promise<void>} [opts.sleep]
   */
  constructor(opts) {
    this.send = opts.send;
    this.onUpdate = opts.onUpdate ?? (() => {});
    this.concurrency = opts.concurrency ?? 2;
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.backoffMs = opts.backoffMs ?? ((attempt) => Math.min(1000 * 2 ** (attempt - 1), 8000));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.items = new Map(); // seq -> item
    this.active = 0;
    this.fatalError = null;
    this.waiters = [];
  }

  /** Add a chunk. `payload` is whatever `send` needs (the WAV bytes); it is dropped once sent. */
  add({ seq, start, duration, payload, silent = false }) {
    const item = {
      seq, start, duration, payload,
      status: silent ? "skipped" : "queued", // queued | sending | done | failed | skipped
      text: "",
      language: null,
      attempts: 0,
      error: null,
    };
    if (silent) item.payload = null;
    this.items.set(seq, item);
    this.onUpdate();
    this._pump();
    return item;
  }

  /** Seed with text that was already transcribed (when reopening a consultation). */
  addDone({ seq, start, duration, text, language = null }) {
    this.items.set(seq, { seq, start, duration, payload: null, status: "done", text, language, attempts: 1, error: null });
  }

  get ordered() {
    return [...this.items.values()].sort((a, b) => a.seq - b.seq);
  }

  get counts() {
    const c = { queued: 0, sending: 0, done: 0, failed: 0, skipped: 0 };
    for (const item of this.items.values()) c[item.status]++;
    return c;
  }

  get busy() {
    const c = this.counts;
    return c.queued + c.sending > 0 && !this.fatalError;
  }

  get transcript() {
    return this.ordered.filter((i) => i.status === "done" && i.text).map((i) => i.text).join("\n");
  }

  get nextSeq() {
    let max = -1;
    for (const seq of this.items.keys()) if (seq > max) max = seq;
    return max + 1;
  }

  /** Resolves when nothing is waiting or in flight (or a fatal error stopped the queue). */
  idle() {
    if (!this.busy && this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Put failed chunks back in the queue (after the user fixed the problem). */
  retryFailed() {
    this.fatalError = null;
    for (const item of this.items.values()) {
      if (item.status === "failed" && item.payload) {
        item.status = "queued";
        item.attempts = 0;
        item.error = null;
      }
    }
    this.onUpdate();
    this._pump();
  }

  _pump() {
    if (this.fatalError) return;
    for (const item of this.ordered) {
      if (this.active >= this.concurrency) break;
      if (item.status === "queued") this._run(item);
    }
  }

  async _run(item) {
    item.status = "sending";
    this.active++;
    this.onUpdate();
    while (true) {
      item.attempts++;
      try {
        const result = await this.send(item);
        item.text = (result?.text ?? "").trim();
        item.language = result?.language_code ?? null;
        item.status = "done";
        item.payload = null; // free the audio as soon as it is transcribed
        item.error = null;
        break;
      } catch (error) {
        item.error = error;
        if (isFatal(error)) {
          item.status = "failed";
          this.fatalError = error;
          break;
        }
        if (item.attempts >= this.maxAttempts) {
          item.status = "failed";
          break;
        }
        await this.sleep(this.backoffMs(item.attempts));
        if (this.fatalError) {
          item.status = "failed";
          break;
        }
      }
    }
    this.active--;
    if (this.fatalError) {
      // Park everything still waiting; retryFailed() will pick it up again.
      for (const other of this.items.values()) if (other.status === "queued") other.status = "failed";
    }
    this.onUpdate();
    this._pump();
    if (!this.busy && this.active === 0) {
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    }
  }
}
