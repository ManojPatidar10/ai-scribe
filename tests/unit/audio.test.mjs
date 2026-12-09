// Unit tests for the recorder's audio maths (public/js/lib/audio.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Chunker, Resampler, encodeWav, floatTo16, formatDuration, rms, TARGET_RATE } from "../../public/js/lib/audio.js";

/** A sine tone as 16-bit samples: stands in for speech. */
function tone(seconds, amplitude = 0.3, rate = TARGET_RATE, hz = 220) {
  const out = new Int16Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amplitude * 32767);
  return out;
}
const silence = (seconds, rate = TARGET_RATE) => new Int16Array(Math.round(seconds * rate));
function concat(...parts) {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** Feed samples in uneven blocks, the way a microphone delivers them. */
function feed(chunker, samples, block = 4099) {
  const chunks = [];
  for (let i = 0; i < samples.length; i += block) chunks.push(...chunker.push(samples.subarray(i, i + block)));
  const last = chunker.flush();
  if (last) chunks.push(last);
  return chunks;
}

test("resampler: 48 kHz to 16 kHz keeps duration", () => {
  const r = new Resampler(48000, 16000);
  const out = r.process(new Float32Array(48000));
  assert.ok(Math.abs(out.length - 16000) <= 1, `got ${out.length} samples`);
});

test("resampler: 44.1 kHz in uneven blocks gives the same length as one block", () => {
  const input = new Float32Array(44100 * 3);
  for (let i = 0; i < input.length; i++) input[i] = Math.sin((2 * Math.PI * 300 * i) / 44100);
  const whole = new Resampler(44100).process(input).length;
  const r = new Resampler(44100);
  let pieces = 0;
  for (let i = 0; i < input.length; i += 1000) pieces += r.process(input.subarray(i, i + 1000)).length;
  assert.ok(Math.abs(whole - pieces) <= 1, `whole ${whole} vs pieces ${pieces}`);
  assert.ok(Math.abs(whole - 16000 * 3) <= 2);
});

test("resampler: a low tone survives resampling with similar loudness", () => {
  const input = new Float32Array(48000);
  for (let i = 0; i < input.length; i++) input[i] = 0.5 * Math.sin((2 * Math.PI * 200 * i) / 48000);
  const out = floatTo16(new Resampler(48000).process(input));
  const level = rms(out);
  assert.ok(level > 0.3 && level < 0.4, `rms ${level}`); // 0.5 / sqrt(2) = 0.354
});

test("resampler: same rate passes samples through", () => {
  const input = Float32Array.from([0.1, -0.2, 0.3]);
  assert.deepEqual(Array.from(new Resampler(16000, 16000).process(input)), Array.from(input));
});

test("floatTo16 clips out-of-range values", () => {
  assert.deepEqual(Array.from(floatTo16(Float32Array.from([0, 1, -1, 2, -2]))), [0, 32767, -32768, 32767, -32768]);
});

test("encodeWav writes a valid 16 kHz mono 16-bit header", () => {
  const samples = Int16Array.from([1, -2, 3, -4]);
  const wav = encodeWav(samples);
  const text = (o, n) => String.fromCharCode(...wav.subarray(o, o + n));
  const view = new DataView(wav.buffer);
  assert.equal(wav.length, 44 + 8);
  assert.equal(text(0, 4), "RIFF");
  assert.equal(text(8, 4), "WAVE");
  assert.equal(text(36, 4), "data");
  assert.equal(view.getUint32(4, true), 36 + 8);
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 8);
  assert.equal(view.getInt16(46, true), -2);
});

test("chunker: no chunk is ever longer than the 30 second service limit", () => {
  const chunks = feed(new Chunker(), tone(95)); // 95 s of non-stop speech, no pauses
  assert.ok(chunks.length >= 4);
  for (const c of chunks) assert.ok(c.duration <= 27.01, `chunk of ${c.duration}s`);
});

test("chunker: nothing is lost or duplicated", () => {
  const input = concat(tone(20), silence(1), tone(31), silence(0.5), tone(7.3));
  const chunks = feed(new Chunker(), input, 1777);
  const total = chunks.reduce((n, c) => n + c.samples.length, 0);
  assert.equal(total, input.length);
  const joined = concat(...chunks.map((c) => c.samples));
  assert.deepEqual(joined, input);
});

test("chunker: cuts at a pause once the minimum length is reached", () => {
  const input = concat(tone(14), silence(1), tone(10));
  const chunks = feed(new Chunker({ minSeconds: 12, maxSeconds: 27 }), input);
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].duration > 14 && chunks[0].duration < 15, `first chunk ${chunks[0].duration}s`);
});

test("chunker: a pause before the minimum length does not cut", () => {
  const input = concat(tone(4), silence(1), tone(4));
  const chunks = feed(new Chunker(), input);
  assert.equal(chunks.length, 1);
});

test("chunker: start times are continuous", () => {
  const chunks = feed(new Chunker(), tone(70));
  let expected = 0;
  for (const c of chunks) {
    assert.ok(Math.abs(c.start - expected) < 1e-6);
    expected += c.duration;
  }
});

test("chunker: silent chunks are flagged so they are not sent", () => {
  const chunks = feed(new Chunker(), concat(silence(30), tone(5)));
  assert.equal(chunks[0].silent, true);
  assert.equal(chunks.at(-1).silent, false);
});

test("chunker: quiet speech above the noise floor still counts as speech", () => {
  const chunks = feed(new Chunker(), tone(5, 0.03));
  assert.equal(chunks[0].silent, false);
});

test("chunker: flush on an empty chunker returns null", () => {
  assert.equal(new Chunker().flush(), null);
});

test("chunker: rejects impossible settings", () => {
  assert.throws(() => new Chunker({ minSeconds: 30, maxSeconds: 20 }));
});

test("formatDuration", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(65), "01:05");
  assert.equal(formatDuration(3725), "1:02:05");
  assert.equal(formatDuration(undefined), "00:00");
});
