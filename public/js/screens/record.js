import { html, useEffect, useRef, useState } from "../../vendor/preact-htm.js";
import { api } from "../api.js";
import { formatDuration } from "../lib/audio.js";
import { formatFull } from "../lib/format.js";
import { UploadQueue } from "../lib/queue.js";
import { Recorder } from "../recorder.js";
import { Back, Busy, Confirm, navigate, Notice, scriptProps, Stamp, toast } from "../ui.js";

const TRACE_POINTS = 120;

export function Record({ id }) {
  const [enc, setEnc] = useState(null);
  const [phase, setPhase] = useState("loading"); // loading | ready | starting | recording | paused | finishing | stuck
  const [error, setError] = useState("");
  const [interrupted, setInterrupted] = useState("");
  const [askDelete, setAskDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [, setTick] = useState(0);
  const recorder = useRef(null);
  const queue = useRef(null);
  const levels = useRef([]);
  const canvas = useRef(null);
  const scroller = useRef(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const redraw = () => setTick((t) => t + 1);

  // Load the consultation and whatever was already transcribed.
  useEffect(() => {
    let alive = true;
    api
      .getEncounter(id)
      .then((data) => {
        if (!alive) return;
        if (data.encounter.status === "finalised") {
          navigate(`visit/${id}`, { replace: true });
          return;
        }
        const q = new UploadQueue({
          onUpdate: redraw,
          send: (item) => api.transcribe(id, { seq: item.seq, start: item.start, duration: item.duration, wav: item.payload, lang: data.encounter.spoken_language }),
        });
        for (const s of data.segments ?? []) {
          q.addDone({ seq: s.seq, start: Number(s.start_seconds) || 0, duration: Number(s.duration_seconds) || 0, text: s.text ?? "", language: s.language_code });
        }
        queue.current = q;
        setEnc(data.encounter);
        setPhase("ready");
      })
      .catch((err) => alive && setError(err.message));
    return () => {
      alive = false;
      recorder.current?.stop();
      recorder.current = null;
    };
  }, [id]);

  // Tick the timer, and warn before the tab is closed mid-recording.
  useEffect(() => {
    const timer = setInterval(() => {
      if (phaseRef.current === "recording") redraw();
    }, 250);
    const warn = (e) => {
      if (["recording", "paused", "finishing"].includes(phaseRef.current)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      clearInterval(timer);
      window.removeEventListener("beforeunload", warn);
    };
  }, []);

  // Keep the newest transcript text in view.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  });

  function drawTrace() {
    const el = canvas.current;
    if (!el) return;
    const ratio = window.devicePixelRatio || 1;
    const w = el.clientWidth * ratio;
    const h = el.clientHeight * ratio;
    if (el.width !== w) el.width = w;
    if (el.height !== h) el.height = h;
    const g = el.getContext("2d");
    g.clearRect(0, 0, w, h);
    g.strokeStyle = getComputedStyle(el).color;
    g.lineWidth = Math.max(2, w / TRACE_POINTS / 2.2);
    g.lineCap = "round";
    const data = levels.current;
    const step = w / TRACE_POINTS;
    for (let i = 0; i < data.length; i++) {
      const x = w - (data.length - i - 0.5) * step;
      const half = Math.max(1.5 * ratio, Math.min(1, data[i] * 1.8) * (h / 2 - 2 * ratio));
      g.beginPath();
      g.moveTo(x, h / 2 - half);
      g.lineTo(x, h / 2 + half);
      g.stroke();
    }
  }

  function newRecorder() {
    const q = queue.current;
    let lastDraw = 0;
    return new Recorder({
      firstSeq: q.nextSeq,
      startOffset: totalSeconds(),
      onChunk: (c) => q.add({ seq: c.seq, start: c.start, duration: c.duration, payload: c.wav, silent: c.silent }),
      onLevel: (level) => {
        const now = performance.now();
        if (now - lastDraw < 80) return;
        lastDraw = now;
        levels.current.push(level);
        if (levels.current.length > TRACE_POINTS) levels.current.shift();
        drawTrace();
      },
      onInterrupted: (reason) => {
        setInterrupted(reason);
        setPhase("paused");
      },
    });
  }

  function totalSeconds() {
    if (recorder.current) return recorder.current.totalSeconds;
    const items = queue.current?.ordered ?? [];
    const last = items[items.length - 1];
    return Math.max(Number(enc?.duration_seconds) || 0, last ? last.start + last.duration : 0);
  }

  async function start() {
    setError("");
    setInterrupted("");
    setPhase("starting");
    try {
      // On a restart, let the old recorder hand over its last chunk first, so the
      // new one continues the numbering and the clock from the right place.
      if (recorder.current) await recorder.current.stop();
      const next = newRecorder();
      recorder.current = next;
      await next.start();
      setPhase("recording");
    } catch (err) {
      recorder.current = null;
      setError(err.message);
      setPhase("ready");
    }
  }

  async function pause() {
    await recorder.current?.pause();
    setPhase("paused");
  }

  async function resume() {
    setInterrupted("");
    const rec = recorder.current;
    try {
      // After an interruption the audio engine may be gone; start a fresh one that continues the numbering.
      if (!rec || !rec.running || interrupted) return await start();
      await rec.resume();
      setPhase("recording");
    } catch (_) {
      await start();
    }
  }

  async function stop() {
    setPhase("finishing");
    setError("");
    try {
      await recorder.current?.stop();
      await queue.current.idle();
      const counts = queue.current.counts;
      if (counts.failed || counts.queued) {
        setPhase("stuck");
        return;
      }
      await finish();
    } catch (err) {
      setError(err.message);
      setPhase("stuck");
    }
  }

  async function retryParts() {
    setPhase("finishing");
    setError("");
    queue.current.retryFailed();
    await queue.current.idle();
    const counts = queue.current.counts;
    if (counts.failed || counts.queued) setPhase("stuck");
    else await finish();
  }

  async function finish() {
    setPhase("finishing");
    try {
      await api.updateEncounter(id, { status: "recorded", duration_seconds: totalSeconds() });
      recorder.current = null;
      navigate(`visit/${id}?write=1`, { replace: true });
    } catch (err) {
      setError(err.message);
      setPhase("stuck");
    }
  }

  async function deleteRecording() {
    setDeleting(true);
    try {
      await recorder.current?.stop();
      recorder.current = null;
      await api.deleteEncounter(id, "consent_withdrawn");
      toast("Recording and transcript deleted");
      navigate("", { replace: true });
    } catch (err) {
      setError(err.message);
      setDeleting(false);
      setAskDelete(false);
    }
  }

  if (!enc) {
    return html`<${Back} />${error ? html`<${Notice} kind="error">${error}</${Notice}>` : html`<p class="empty"><${Busy}>Opening the consultation</${Busy}></p>`}`;
  }

  const q = queue.current;
  const items = q.ordered;
  const counts = q.counts;
  const hasEarlier = items.length > 0 && phase === "ready";
  const seconds = totalSeconds();
  const fatal = q.fatalError;
  const script = scriptProps(enc.spoken_language === "unknown" ? enc.summary_language : enc.spoken_language);

  if (phase === "ready" || phase === "starting") {
    return html`
      <${Back} />
      <div class="stamped">
        <${Stamp} at=${enc.consent_at} method=${enc.consent_method} large press=${!hasEarlier} />
        <h1 class="page-title">${hasEarlier ? "Continue recording" : "Consent recorded"}</h1>
        <p class="lede">
          ${enc.patient_label} agreed on ${formatFull(enc.consent_at)}.
          ${hasEarlier
            ? ` ${formatDuration(seconds)} is already recorded. New audio is added to the same transcript.`
            : " Put the phone between you and the patient, then start."}
        </p>
      </div>
      ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
      <p class="fineprint" style="margin-top:1rem;text-align:center">
        Keep this screen open while recording. Phones stop the microphone when the screen locks or you switch apps.
      </p>
      <div class="dock">
        <div class="dock-inner">
          ${hasEarlier && html`<button class="btn" type="button" onClick=${() => navigate(`visit/${id}`)}>Back to the note</button>`}
          <button class="btn btn-large btn-record" type="button" onClick=${start} disabled=${phase === "starting"}>
            ${phase === "starting" ? html`<${Busy}>Starting the microphone</${Busy}>` : hasEarlier ? "Continue recording" : "Start recording"}
          </button>
        </div>
      </div>
    `;
  }

  const live = phase === "recording";
  return html`
    <div class="rec-head">
      <div>
        <div class="rec-patient">${enc.patient_label}</div>
        <div class=${"rec-state" + (live ? " live" : "")} role="status">
          <span class="rec-dot"></span>
          ${live ? "Recording" : phase === "paused" ? "Paused" : phase === "finishing" ? "Finishing the transcript" : "Stopped"}
        </div>
      </div>
      <${Stamp} at=${enc.consent_at} method=${enc.consent_method} />
    </div>

    <p class="timer" aria-label="Recorded time">${formatDuration(seconds)}</p>
    <canvas class="trace" ref=${canvas} style=${"color:" + (live ? "var(--signal)" : "var(--ink-faint)")} aria-hidden="true"></canvas>

    <div class="stack-tight" style="margin-top:0.75rem">
      ${interrupted && html`<${Notice} kind="error"><strong>${interrupted}</strong> Nothing recorded so far is lost. Tap Resume to carry on.</${Notice}>`}
      ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
      ${fatal && phase !== "stuck" && html`<${Notice} kind="error"><strong>The transcript has stopped updating.</strong> ${fatal.message} The audio is kept on this device until you stop.</${Notice}>`}
      ${phase === "stuck" &&
      html`<${Notice} kind="error">
        <strong>${counts.failed + counts.queued} part${counts.failed + counts.queued === 1 ? "" : "s"} of the recording could not be transcribed.</strong>
        ${" "}${fatal?.message ?? "The connection may be weak."} The audio is still on this device.
        <div class="btn-row" style="margin-top:0.625rem">
          <button class="btn btn-small btn-primary" type="button" onClick=${retryParts}>Try again</button>
          <button class="btn btn-small" type="button" onClick=${finish}>Continue without those parts</button>
        </div>
      </${Notice}>`}
    </div>

    <section class="sheet sheet-ruled" style="margin-top:0.875rem">
      <div class="transcript script" ref=${scroller} ...${script} aria-live="off">
        ${!items.length && html`<span class="pending">The transcript appears here a few seconds after you start speaking.</span>`}
        ${items.map((item) => {
          if (item.status === "done") return item.text ? html`<span key=${item.seq}>${item.text}${"\n"}</span>` : null;
          if (item.status === "skipped") return null;
          if (item.status === "failed") return html`<span key=${item.seq} class="pending">[${formatDuration(item.start)}: this part is not transcribed yet]${"\n"}</span>`;
          return html`<span key=${item.seq} class="pending">Writing…${"\n"}</span>`;
        })}
      </div>
    </section>

    <p style="margin-top:0.5rem">
      <button class="btn-link danger" type="button" onClick=${() => setAskDelete(true)} disabled=${phase === "finishing"}>
        The patient changed their mind: stop and delete
      </button>
    </p>

    <div class="dock">
      <div class="dock-inner">
        ${phase === "finishing"
          ? html`<button class="btn btn-large btn-stop" type="button" disabled><${Busy}>Finishing the transcript</${Busy}></button>`
          : phase === "stuck"
            ? null
            : html`
                ${live
                  ? html`<button class="btn btn-large" type="button" onClick=${pause}>Pause</button>`
                  : html`<button class="btn btn-large" type="button" onClick=${resume}>Resume</button>`}
                <button class="btn btn-large btn-stop" type="button" onClick=${stop}><span class="square"></span> Stop and write the note</button>
              `}
      </div>
    </div>

    <${Confirm}
      open=${askDelete}
      title="Delete this recording?"
      confirmLabel="Stop and delete"
      danger
      busy=${deleting}
      onCancel=${() => setAskDelete(false)}
      onConfirm=${deleteRecording}
    >
      <p>The recording stops now. The transcript and this consultation are deleted and cannot be brought back.</p>
    </${Confirm}>
  `;
}
