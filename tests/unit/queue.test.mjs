// Unit tests for the transcription upload queue (public/js/lib/queue.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { UploadQueue, isFatal } from "../../public/js/lib/queue.js";

const noSleep = () => Promise.resolve();
const httpError = (status, message = "x") => Object.assign(new Error(message), { status });
const chunk = (seq, extra = {}) => ({ seq, start: seq * 20, duration: 20, payload: new Uint8Array(4), ...extra });

test("transcript is assembled in recording order even when replies arrive out of order", async () => {
  const delays = { 0: 30, 1: 5, 2: 15 };
  const q = new UploadQueue({
    concurrency: 3,
    sleep: noSleep,
    send: (item) => new Promise((r) => setTimeout(() => r({ text: `part ${item.seq}`, language_code: "hi-IN" }), delays[item.seq])),
  });
  q.add(chunk(0)); q.add(chunk(1)); q.add(chunk(2));
  await q.idle();
  assert.equal(q.transcript, "part 0\npart 1\npart 2");
  assert.deepEqual(q.counts, { queued: 0, sending: 0, done: 3, failed: 0, skipped: 0 });
  assert.ok(q.ordered.every((i) => i.payload === null), "audio is released after sending");
});

test("never sends more than `concurrency` chunks at once", async () => {
  let inFlight = 0;
  let peak = 0;
  const q = new UploadQueue({
    concurrency: 2,
    sleep: noSleep,
    send: async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { text: "ok" };
    },
  });
  for (let i = 0; i < 7; i++) q.add(chunk(i));
  await q.idle();
  assert.equal(peak, 2);
  assert.equal(q.counts.done, 7);
});

test("a temporary failure is retried and then succeeds", async () => {
  let calls = 0;
  const q = new UploadQueue({
    sleep: noSleep,
    send: async () => {
      calls++;
      if (calls < 3) throw httpError(503);
      return { text: "finally" };
    },
  });
  q.add(chunk(0));
  await q.idle();
  assert.equal(calls, 3);
  assert.equal(q.transcript, "finally");
});

test("a network error (no status) is retried up to maxAttempts, then marked failed", async () => {
  let calls = 0;
  const q = new UploadQueue({ maxAttempts: 4, sleep: noSleep, send: async () => { calls++; throw httpError(0, "offline"); } });
  q.add(chunk(0));
  await q.idle();
  assert.equal(calls, 4);
  assert.equal(q.counts.failed, 1);
  assert.equal(q.fatalError, null);
  assert.ok(q.ordered[0].payload, "audio is kept so the chunk can be retried");
});

test("a permanent failure stops the queue immediately and keeps the audio", async () => {
  let calls = 0;
  const q = new UploadQueue({ concurrency: 1, sleep: noSleep, send: async () => { calls++; throw httpError(402, "credits exhausted"); } });
  q.add(chunk(0)); q.add(chunk(1)); q.add(chunk(2));
  await q.idle();
  assert.equal(calls, 1, "no retries, and later chunks are not attempted");
  assert.equal(q.fatalError.status, 402);
  assert.equal(q.counts.failed, 3);
  assert.ok(q.ordered.every((i) => i.payload));
});

test("retryFailed sends everything again once the problem is fixed", async () => {
  let healthy = false;
  const q = new UploadQueue({ sleep: noSleep, send: async (item) => { if (!healthy) throw httpError(401); return { text: `t${item.seq}` }; } });
  q.add(chunk(0)); q.add(chunk(1));
  await q.idle();
  assert.equal(q.counts.failed, 2);
  healthy = true;
  q.retryFailed();
  await q.idle();
  assert.equal(q.transcript, "t0\nt1");
  assert.equal(q.fatalError, null);
});

test("silent chunks are never sent but keep their place in the sequence", async () => {
  const sent = [];
  const q = new UploadQueue({ sleep: noSleep, send: async (item) => { sent.push(item.seq); return { text: `t${item.seq}` }; } });
  q.add(chunk(0)); q.add(chunk(1, { silent: true })); q.add(chunk(2));
  await q.idle();
  assert.deepEqual(sent.sort(), [0, 2]);
  assert.equal(q.counts.skipped, 1);
  assert.equal(q.transcript, "t0\nt2");
  assert.equal(q.nextSeq, 3);
});

test("empty transcriptions are left out of the transcript", async () => {
  const q = new UploadQueue({ sleep: noSleep, send: async (item) => ({ text: item.seq === 1 ? "  " : "words" }) });
  q.add(chunk(0)); q.add(chunk(1));
  await q.idle();
  assert.equal(q.transcript, "words");
});

test("addDone seeds earlier text so a consultation can be continued", async () => {
  const q = new UploadQueue({ sleep: noSleep, send: async () => ({ text: "new part" }) });
  q.addDone({ seq: 0, start: 0, duration: 20, text: "old part" });
  assert.equal(q.nextSeq, 1);
  q.add(chunk(q.nextSeq));
  await q.idle();
  assert.equal(q.transcript, "old part\nnew part");
});

test("idle resolves straight away when there is nothing to do", async () => {
  const q = new UploadQueue({ send: async () => ({ text: "" }) });
  await q.idle();
  assert.equal(q.busy, false);
});

test("onUpdate fires as chunks progress", async () => {
  let updates = 0;
  const q = new UploadQueue({ sleep: noSleep, onUpdate: () => updates++, send: async () => ({ text: "x" }) });
  q.add(chunk(0));
  await q.idle();
  assert.ok(updates >= 3, `got ${updates} updates`); // added, sending, done
});

test("isFatal: which errors are worth retrying", () => {
  for (const s of [400, 401, 402, 403, 404, 409, 413, 422]) assert.equal(isFatal(httpError(s)), true, String(s));
  for (const s of [0, 429, 500, 502, 503, 504]) assert.equal(isFatal(httpError(s)), false, String(s));
  assert.equal(isFatal(null), false);
});
