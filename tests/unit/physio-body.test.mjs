// Unit tests for reading request bodies in the physio backend
// (supabase/functions/physio/body.ts): size limits, and draining an unread body so that
// a refusal reaches a caller who is still uploading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { drain, readBytes } from "../../supabase/functions/physio/body.ts";
import { HttpError } from "../../supabase/functions/scribe/util.ts";

const tooLarge = () => new HttpError(413, "too_large", "too large");

/** A streamed body of `count` chunks of `size` bytes. `seen.pulled` counts the chunks handed out. */
function streamed(count, size, seen = { pulled: 0, cancelled: false }) {
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent >= count) return controller.close();
      sent += 1;
      seen.pulled = sent;
      controller.enqueue(new Uint8Array(size).fill(sent));
    },
    cancel() {
      seen.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { seen, req: new Request("http://localhost/x", { method: "POST", body, duplex: "half" }) };
}

test("readBytes returns the whole body when it fits", async () => {
  const { req } = streamed(3, 1000);
  const bytes = await readBytes(req, 4000, tooLarge);
  assert.equal(bytes.byteLength, 3000);
  assert.deepEqual([bytes[0], bytes[1000], bytes[2999]], [1, 2, 3], "chunks are joined in order");
});

test("readBytes answers an empty array when there is no body", async () => {
  const bytes = await readBytes(new Request("http://localhost/x", { method: "POST" }), 10, tooLarge);
  assert.equal(bytes.byteLength, 0);
});

test("readBytes refuses a body that declares a size over the limit, without reading it", async () => {
  const req = new Request("http://localhost/x", { method: "POST", body: "x".repeat(50), headers: { "content-length": "50" } });
  await assert.rejects(readBytes(req, 10, tooLarge), (err) => err instanceof HttpError && err.status === 413);
  assert.equal(req.bodyUsed, false, "the body is left for drain()");
});

test("readBytes refuses a streamed body that grows past the limit, and reads the rest away first", async () => {
  const { req, seen } = streamed(6, 1000);
  await assert.rejects(readBytes(req, 2500, tooLarge), (err) => err instanceof HttpError && err.code === "too_large");
  assert.equal(seen.pulled, 6, "every chunk was taken off the wire before the refusal");
  assert.equal(seen.cancelled, false, "a body that ended on its own is not cancelled");
});

test("drain reads away a body that nobody read", async () => {
  const { req, seen } = streamed(5, 2000);
  await drain(req);
  assert.equal(seen.pulled, 5);
});

test("drain leaves a body that was already read alone", async () => {
  const { req, seen } = streamed(2, 100);
  await readBytes(req, 1000, tooLarge);
  await drain(req);
  assert.equal(seen.pulled, 2);
});

test("drain does nothing when there is no body", async () => {
  await drain(new Request("http://localhost/x"));
});

test("drain stops at its byte limit and cancels the rest", async () => {
  const { req, seen } = streamed(1000, 1000);
  await drain(req, 3000, 5000);
  assert.ok(seen.pulled >= 4 && seen.pulled <= 6, `stopped soon after 3,000 bytes (took ${seen.pulled} chunks)`);
  assert.equal(seen.cancelled, true);
});

test("drain gives up on a stalled upload after its time limit", async () => {
  let cancelled = false;
  const body = new ReadableStream({ pull() { /* never sends, never ends */ }, cancel() { cancelled = true; } });
  const req = new Request("http://localhost/x", { method: "POST", body, duplex: "half" });
  const began = Date.now();
  await drain(req, 1000, 150);
  assert.ok(Date.now() - began < 2000, "returned shortly after the 150 ms limit");
  assert.equal(cancelled, true);
});
