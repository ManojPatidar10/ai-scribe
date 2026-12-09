// Audio maths for the recorder. Pure functions and classes only (no browser APIs),
// so the same code runs in the page and in the Node unit tests.
//
// The microphone gives us floating point samples at the device rate (44.1 or 48 kHz).
// The speech service wants 16 kHz mono 16-bit WAV, at most 30 seconds per request.
// So we: resample to 16 kHz -> cut into chunks at quiet moments -> wrap each as WAV.

export const TARGET_RATE = 16000;

/**
 * Streaming resampler. Averages input samples that fall into each output sample
 * (a cheap low-pass filter), carrying its position across calls so that audio
 * fed in arbitrary block sizes comes out continuous.
 */
export class Resampler {
  constructor(fromRate, toRate = TARGET_RATE) {
    if (!(fromRate > 0) || !(toRate > 0)) throw new Error("Sample rates must be positive");
    this.ratio = fromRate / toRate;
    this.position = 0; // position of the next output sample, in input samples
    this.sum = 0;
    this.count = 0;
  }

  /** @param {Float32Array} input  @returns {Float32Array} */
  process(input) {
    if (this.ratio === 1) return Float32Array.from(input);
    const out = new Float32Array(Math.ceil(input.length / this.ratio) + 1);
    let n = 0;
    if (this.ratio < 1) {
      // Upsampling (rare: 8 kHz devices). Linear interpolation is enough for speech.
      let pos = this.position;
      const last = this.count ? this.sum : input[0];
      while (pos < input.length) {
        const i = Math.floor(pos);
        const a = i === 0 && pos < 1 ? last : input[i - 1 < 0 ? 0 : i];
        const b = input[Math.min(i, input.length - 1)];
        const t = pos - i;
        out[n++] = a + (b - a) * t;
        pos += this.ratio;
      }
      this.position = pos - input.length;
      this.sum = input[input.length - 1];
      this.count = 1;
      return out.subarray(0, n);
    }
    let boundary = this.position + this.ratio;
    for (let i = 0; i < input.length; i++) {
      if (i >= boundary) {
        out[n++] = this.count ? this.sum / this.count : 0;
        this.sum = 0;
        this.count = 0;
        boundary += this.ratio;
      }
      this.sum += input[i];
      this.count++;
    }
    // Keep the partially filled bucket for the next block.
    this.position = boundary - this.ratio - input.length;
    return out.subarray(0, n);
  }
}

/** Float samples in [-1, 1] -> 16-bit signed integers. */
export function floatTo16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Wrap 16-bit mono samples in a WAV container. @returns {Uint8Array} */
export function encodeWav(samples, sampleRate = TARGET_RATE) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const put = (offset, text) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per sample frame
  view.setUint16(34, 16, true); // bits per sample
  put(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}

/** Root-mean-square loudness of 16-bit samples, scaled to 0..1. */
export function rms(samples, from = 0, to = samples.length) {
  let sum = 0;
  for (let i = from; i < to; i++) {
    const s = samples[i] / 32768;
    sum += s * s;
  }
  const n = to - from;
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

/**
 * Cuts a continuous stream of 16 kHz samples into chunks the speech service accepts.
 *
 * - A chunk is never longer than `maxSeconds` (the service limit is 30 s).
 * - Once a chunk is at least `minSeconds` long it is cut at the first pause in
 *   speech (`pauseMs` of quiet), so words are not split in half.
 * - Chunks that are dead air from start to end are reported with `silent: true`
 *   so the caller can skip sending them.
 *
 * Call push() with samples as they arrive; it returns the chunks that are ready.
 * Call flush() at the end to get whatever is left.
 */
export class Chunker {
  constructor(opts = {}) {
    this.rate = opts.sampleRate ?? TARGET_RATE;
    this.minSamples = Math.round((opts.minSeconds ?? 12) * this.rate);
    this.maxSamples = Math.round((opts.maxSeconds ?? 27) * this.rate);
    this.frame = Math.round(this.rate * 0.03); // 30 ms analysis frames
    this.pauseFrames = Math.max(1, Math.round((opts.pauseMs ?? 350) / 30));
    this.speechLevel = opts.speechLevel ?? 0.012; // below this (or near the room's noise) is a pause
    this.silenceLevel = opts.silenceLevel ?? 0.006; // a chunk that never rises above this is dropped
    this.buffers = [];
    this.length = 0; // samples in the current chunk
    this.pending = new Int16Array(0); // samples not yet making a whole frame
    this.quietRun = 0;
    this.hasSpeech = false;
    this.noiseFloor = 0.004;
    this.emitted = 0; // total samples emitted so far, for chunk start times
    if (this.minSamples >= this.maxSamples) throw new Error("minSeconds must be less than maxSeconds");
  }

  /** Current chunk length in seconds. */
  get seconds() {
    return (this.length + this.pending.length) / this.rate;
  }

  push(samples) {
    const out = [];
    let data = samples;
    if (this.pending.length) {
      data = new Int16Array(this.pending.length + samples.length);
      data.set(this.pending, 0);
      data.set(samples, this.pending.length);
    }
    let offset = 0;
    while (offset + this.frame <= data.length) {
      const frame = data.subarray(offset, offset + this.frame);
      offset += this.frame;
      const level = rms(frame);
      // Track the room's background noise so "quiet" adapts to a noisy clinic.
      if (level < this.noiseFloor) this.noiseFloor = this.noiseFloor * 0.9 + level * 0.1;
      else this.noiseFloor = Math.min(this.noiseFloor * 1.0005 + 0.000001, 0.03);
      const quiet = level < Math.max(this.speechLevel, this.noiseFloor * 2);
      if (quiet) this.quietRun++;
      else this.quietRun = 0;
      // Deliberately generous: only chunks that are essentially dead air are dropped,
      // so soft or distant speech is always sent for transcription.
      if (level >= this.silenceLevel) this.hasSpeech = true;
      this.buffers.push(frame.slice());
      this.length += frame.length;
      const pause = this.quietRun >= this.pauseFrames;
      if ((this.length >= this.minSamples && pause) || this.length + this.frame > this.maxSamples) {
        out.push(this._emit());
      }
    }
    this.pending = data.slice(offset);
    return out;
  }

  flush() {
    if (this.pending.length) {
      this.buffers.push(this.pending);
      this.length += this.pending.length;
      if (rms(this.pending) >= this.silenceLevel) this.hasSpeech = true;
      this.pending = new Int16Array(0);
    }
    return this.length ? this._emit() : null;
  }

  _emit() {
    const samples = new Int16Array(this.length);
    let o = 0;
    for (const b of this.buffers) {
      samples.set(b, o);
      o += b.length;
    }
    const chunk = {
      samples,
      start: this.emitted / this.rate,
      duration: samples.length / this.rate,
      silent: !this.hasSpeech,
    };
    this.emitted += samples.length;
    this.buffers = [];
    this.length = 0;
    this.quietRun = 0;
    this.hasSpeech = false;
    return chunk;
  }
}

/** mm:ss (or h:mm:ss) for a number of seconds. */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}
