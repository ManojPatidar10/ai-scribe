// Microphone capture for the browser.
// Microphone -> 16 kHz mono -> chunks cut at pauses (<= 27 s) -> onChunk({seq, wav, ...}).
// The audio never touches disk: each chunk is uploaded for transcription and dropped.

import { Chunker, encodeWav, floatTo16, Resampler, TARGET_RATE } from "./lib/audio.js";

export class RecorderError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function explain(err) {
  const name = err?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new RecorderError("mic_blocked", "The microphone is blocked for this site. Allow the microphone in the browser's site settings, then start again.");
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new RecorderError("no_mic", "No microphone was found on this device.");
  }
  if (name === "NotReadableError") {
    return new RecorderError("mic_busy", "Another app is using the microphone. Close it, then start again.");
  }
  return new RecorderError("mic_error", `The microphone could not be started. ${err?.message ?? ""}`.trim());
}

export class Recorder {
  /**
   * @param {object} opts
   * @param {(chunk: {seq:number,start:number,duration:number,silent:boolean,wav:Uint8Array|null}) => void} opts.onChunk
   * @param {(level: number) => void} [opts.onLevel] loudness 0..1, about 12 times a second
   * @param {(reason: string) => void} [opts.onInterrupted] the microphone stopped by itself
   * @param {number} [opts.firstSeq] continue numbering after earlier chunks
   * @param {number} [opts.startOffset] seconds already recorded earlier
   */
  constructor(opts) {
    this.onChunk = opts.onChunk;
    this.onLevel = opts.onLevel ?? (() => {});
    this.onInterrupted = opts.onInterrupted ?? (() => {});
    this.seq = opts.firstSeq ?? 0;
    this.offset = opts.startOffset ?? 0;
    this.samples = 0;
    this.paused = false;
    this.running = false;
    this.chunker = new Chunker();
    this.wakeLock = null;
    this._onVisible = () => {
      if (document.visibilityState === "visible" && this.running) this._lockScreen();
    };
  }

  static supported() {
    return Boolean(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext));
  }

  /** Seconds recorded in this session (excludes pauses). */
  get seconds() {
    return this.samples / TARGET_RATE;
  }

  /** Total seconds including what was recorded before this session. */
  get totalSeconds() {
    return this.offset + this.seconds;
  }

  async start() {
    if (!Recorder.supported()) {
      throw new RecorderError("unsupported", "This browser cannot record audio. Open the app in Chrome, Edge or Safari.");
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      throw explain(err);
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      if (this.ctx.state === "suspended") await this.ctx.resume();
      this.resampler = new Resampler(this.ctx.sampleRate, TARGET_RATE);
      this.source = this.ctx.createMediaStreamSource(this.stream);
      if (this.ctx.audioWorklet) {
        await this.ctx.audioWorklet.addModule(new URL("./recorder-worklet.js", import.meta.url));
        this.node = new AudioWorkletNode(this.ctx, "pcm-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 0,
          channelCount: 1,
          channelCountMode: "explicit",
        });
        this.node.port.onmessage = (e) => this._onSamples(e.data);
        this.source.connect(this.node);
      } else {
        // Older browsers: ScriptProcessor does the same job on the main thread.
        this.node = this.ctx.createScriptProcessor(4096, 1, 1);
        this.node.onaudioprocess = (e) => this._onSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
        this.source.connect(this.node);
        this.node.connect(this.ctx.destination);
      }
    } catch (err) {
      this._release();
      throw explain(err);
    }
    const track = this.stream.getAudioTracks()[0];
    if (track) track.onended = () => this.running && this.onInterrupted("The microphone was disconnected.");
    this.ctx.onstatechange = () => {
      if (this.running && !this.paused && this.ctx && this.ctx.state !== "running") {
        this.onInterrupted("Recording was interrupted by the phone (a call, or the screen was locked).");
      }
    };
    this.running = true;
    this.paused = false;
    document.addEventListener("visibilitychange", this._onVisible);
    this._lockScreen();
  }

  _onSamples(block) {
    if (!this.running || this.paused) return;
    let peak = 0;
    for (let i = 0; i < block.length; i += 8) {
      const v = Math.abs(block[i]);
      if (v > peak) peak = v;
    }
    this.onLevel(peak);
    const pcm = floatTo16(this.resampler.process(block));
    this.samples += pcm.length;
    for (const chunk of this.chunker.push(pcm)) this._emit(chunk);
  }

  _emit(chunk) {
    this.onChunk({
      seq: this.seq++,
      start: this.offset + chunk.start,
      duration: chunk.duration,
      silent: chunk.silent,
      wav: chunk.silent ? null : encodeWav(chunk.samples),
    });
  }

  async pause() {
    if (!this.running || this.paused) return;
    this.paused = true;
    // Send what we have so far, so a long pause does not delay the transcript.
    const rest = this.chunker.flush();
    if (rest) this._emit(rest);
    try {
      await this.ctx.suspend();
    } catch (_) { /* already suspended */ }
  }

  async resume() {
    if (!this.running || !this.paused) return;
    try {
      await this.ctx.resume();
    } catch (err) {
      throw explain(err);
    }
    this.paused = false;
    this._lockScreen();
  }

  /** Stop recording and emit the final chunk. */
  async stop() {
    if (!this.running) return;
    this.running = false;
    const rest = this.chunker.flush();
    if (rest) this._emit(rest);
    this._release();
  }

  _release() {
    document.removeEventListener("visibilitychange", this._onVisible);
    try {
      if (this.node?.port) this.node.port.onmessage = null;
      this.node?.disconnect();
      this.source?.disconnect();
    } catch (_) { /* nothing to disconnect */ }
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.ctx) {
      this.ctx.onstatechange = null;
      this.ctx.close().catch(() => {});
    }
    this.wakeLock?.release?.().catch(() => {});
    this.wakeLock = null;
    this.ctx = this.node = this.source = this.stream = null;
  }

  /** Keep the screen on: phones stop the microphone when the screen locks. */
  async _lockScreen() {
    try {
      if (navigator.wakeLock && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request("screen");
        this.wakeLock.addEventListener("release", () => { this.wakeLock = null; });
      }
    } catch (_) {
      // Not available (older Safari) or refused (battery saver): recording still works.
    }
  }
}
