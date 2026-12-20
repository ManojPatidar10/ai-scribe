// Reading request bodies for the physio backend. Web streams only, so this file runs
// under Node for unit tests as well as under Deno.
//
// Why `drain` exists: an answer sent while the caller is still uploading does not get
// through the hosting gateway. The caller hears nothing and waits until it times out
// (found by the first live test run: a refused 600 KB request never got its 413). So
// before any answer goes out, what is left of the request body is read and thrown away,
// within the limits below.

import type { HttpError } from "../scribe/util.ts";

/** How much of an unwanted body is read and thrown away before answering. */
export const DRAIN_LIMIT_BYTES = 8 * 1024 * 1024;
/** How long that may take. */
export const DRAIN_LIMIT_MS = 20_000;

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** One read, or `null` if it takes longer than `ms`. */
async function readWithin(reader: Reader, ms: number): Promise<ReadableStreamReadResult<Uint8Array> | null> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    handle = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([reader.read(), late]);
  } finally {
    clearTimeout(handle);
  }
}

/** Reads and discards until the body ends, or a limit is reached (then the rest is cancelled). */
async function discard(reader: Reader, limitBytes: number, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  let total = 0;
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0 || total > limitBytes) break;
      const step = await readWithin(reader, left);
      if (step === null) break;
      if (step.done) return;
      total += step.value.byteLength;
    }
    await reader.cancel();
  } catch (_) {
    // The caller went away or the stream broke: there is nothing left to wait for.
  }
}

/**
 * Reads the body. A body larger than `max` is refused with `tooLarge()`, and never kept in
 * memory: one that declares its size is refused before it is read (and drained by `drain`),
 * one that does not is thrown away as it arrives.
 */
export async function readBytes(req: Request, max: number, tooLarge: () => HttpError): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      chunks.length = 0;
      await discard(reader, DRAIN_LIMIT_BYTES, DRAIN_LIMIT_MS);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Reads and throws away a request body that no handler read. Call it before every answer.
 * Does nothing when the body was already read, or when there is none.
 */
export async function drain(req: Request, limitBytes = DRAIN_LIMIT_BYTES, limitMs = DRAIN_LIMIT_MS): Promise<void> {
  if (!req.body || req.bodyUsed || req.body.locked) return;
  let reader: Reader;
  try {
    reader = req.body.getReader();
  } catch (_) {
    return;
  }
  await discard(reader, limitBytes, limitMs);
}
