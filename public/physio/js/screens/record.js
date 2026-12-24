// Record or dictate a session. The microphone is cut into short chunks, each chunk is
// sent for transcription and then dropped: only the text is kept. Until the server has a
// chunk it is also kept on this device (outbox.js), so a closed page mid-visit loses nothing.
// The recorder and the upload queue are the ones the original AI Scribe app uses, unchanged.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, ApiError } from "/physio/js/api.js";
import { Busy, errorMessage, fmtDay, fmtDuration, fmtTime, navigate, Notice } from "/physio/js/ui.js";
import { UploadQueue } from "/js/lib/queue.js";
import { Recorder } from "/js/recorder.js";
import { outbox } from "/physio/js/outbox.js";

const ASSIST_EVERY_MS = 90000; // the assistant refreshes by itself at most this often
const ASSIST_NEW_LINES = 3; // and only after this many new transcript lines
const TRACE_POINTS = 96;
const BUSY_PHASES = ["recording", "paused", "finishing", "writing"];

/**
 * The shared queue keeps retrying a 429. Today's limit will not lift by retrying, so it
 * is handed to the queue with a status it treats as final. `code` still says what it was.
 */
function forQueue(err) {
  if (err instanceof ApiError && err.status === 429) return new ApiError(403, err.code || "daily_limit", err.message);
  return err;
}

/** What to tell the practitioner when transcription cannot carry on. `lines` is how much text is already safe. */
function explainStop(err, lines) {
  const kept = lines > 0 ? "Everything transcribed so far is kept, and you can write the note from it now." : "Nothing had been transcribed yet.";
  const said = err?.message ? err.message + " " : "";
  if (err?.code === "already_signed") {
    return { title: "This note is already signed.", body: "Nothing more can be added to a signed session.", signed: true };
  }
  if (err?.code === "daily_limit") {
    return { title: "Recording has stopped.", body: (said || "Today's recording limit has been reached. ") + "The limit resets tomorrow. " + kept };
  }
  if (err?.code === "credits_exhausted") {
    return { title: "Transcription has stopped.", body: (said || "The speech service has run out of credit. ") + kept + " Or try again in a few minutes." };
  }
  if (err?.status === 401) {
    return { title: "You have been signed out.", body: "Sign in again to carry on. " + kept };
  }
  return { title: "Transcription has stopped.", body: said + kept };
}

/** Why the microphone would not start, and what to do about it. */
function explainMic(err) {
  switch (err?.code) {
    case "mic_blocked":
      return {
        title: "The microphone is blocked for this page.",
        body: "Tap the icon at the left of the address bar, open the site settings or permissions, and set Microphone to Allow. Then start recording again.",
      };
    case "no_mic":
      return { title: "No microphone was found.", body: "Plug in a microphone or headset, or open this page on a phone or tablet, then start recording again." };
    case "mic_busy":
      return { title: "Another app is using the microphone.", body: "Close the other app (a call or a voice recorder), then start recording again." };
    case "unsupported":
      return { title: "This browser cannot record audio.", body: "Open the app in Chrome, Edge or Safari, at its secure https address." };
    default:
      return {
        title: "The microphone could not be started.",
        body: "Check that a microphone is connected and allowed for this page, then start recording again.",
      };
  }
}

/** An empty ruler for the level meter: a tick each second, a longer one every five. */
function emptyTrace() {
  const perSecond = 12.5; // one point every 80 ms
  return Array.from({ length: TRACE_POINTS }, (_, i) => {
    const second = Math.floor((i + 1) / perSecond);
    const tick = second !== Math.floor(i / perSecond) ? (second % 5 === 0 ? 2 : 1) : 0;
    return { level: -1, tick };
  });
}

export default function Screen({ params }) {
  // The app frame can briefly render the previous screen with the next route's params while
  // the next screen loads. Render nothing (and load nothing) unless the address is ours.
  if (!/^#\/sessions\/[^/?]+\/record$/.test(location.hash.split("?")[0]) || !params?.id) return null;
  return html`<${RecordScreen} key=${params.id} id=${params.id} />`;
}

function RecordScreen({ id }) {
  const [session, setSession] = useState(null);
  const [loadError, setLoadError] = useState(null);
  // loading | ready | starting | recording | paused | stopped | finishing | stuck | writing | unwritten
  const [phase, setPhase] = useState("loading");
  const [mic, setMic] = useState(null); // { title, body } when the microphone would not start
  const [note, setNote] = useState(null); // { kind: "nothing" | "failed", message }
  const [interrupted, setInterrupted] = useState("");
  const [recovered, setRecovered] = useState(0); // parts found on this device from an earlier, cut-off recording
  const [assist, setAssist] = useState({ data: null, busy: false, error: "", at: null });
  const [, setTick] = useState(0);

  const recorder = useRef(null);
  const queue = useRef(null);
  const sessionRef = useRef(null);
  const alive = useRef(true);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const stopHandled = useRef(false);
  const assistRef = useRef({ busy: false, at: 0, lines: 0, blocked: false });
  const levels = useRef(null);
  if (!levels.current) levels.current = emptyTrace();
  const canvas = useRef(null);
  const scroller = useRef(null);
  const follow = useRef(true);
  const redraw = () => setTick((t) => t + 1);

  // ---- load the session and whatever was transcribed earlier
  useEffect(() => {
    alive.current = true;
    api
      .session(id)
      .then((s) => {
        if (!alive.current) return;
        if (s.status === "drafted" || s.status === "signed") {
          navigate("/sessions/" + id, { replace: true });
          return;
        }
        const q = new UploadQueue({
          onUpdate: onQueueUpdate,
          send: (item) =>
            api.transcribe(id, { seq: item.seq, start: item.start, duration: item.duration, wav: item.payload }).then(
              (answer) => {
                outbox.remove(id, item.seq); // the server has it
                return answer;
              },
              (err) => {
                throw forQueue(err);
              },
            ),
        });
        for (const seg of s.segments || []) {
          q.addDone({ seq: seg.seq, start: (Number(seg.start_ms) || 0) / 1000, duration: (Number(seg.dur_ms) || 0) / 1000, text: seg.text || "" });
        }
        queue.current = q;
        sessionRef.current = s;
        // Audio recorded here earlier that never reached the server: send it now.
        outbox.list(id).then((saved) => {
          if (!alive.current || queue.current !== q) return;
          const waiting = saved.filter((part) => part.wav && !q.items.has(part.seq));
          for (const part of saved) if (q.items.has(part.seq)) outbox.remove(id, part.seq);
          for (const part of waiting) q.add({ seq: part.seq, start: part.start, duration: part.duration, payload: part.wav });
          if (waiting.length) setRecovered(waiting.length);
        });
        if (s.assistant) {
          const upTo = Number(s.assistant.at_seq);
          assistRef.current.lines = (s.segments || []).filter((seg) => seg.text && (!Number.isFinite(upTo) || seg.seq <= upTo)).length;
          setAssist({ data: s.assistant, busy: false, error: "", at: null });
        }
        setSession(s);
        setPhase("ready");
      })
      .catch((err) => alive.current && setLoadError(err));
    return () => {
      alive.current = false;
      recorder.current?.stop();
      recorder.current = null;
    };
  }, [id]);

  // ---- clock, leave warning, automatic assistant refresh
  useEffect(() => {
    const clock = setInterval(() => {
      if (phaseRef.current === "recording") redraw();
    }, 250);
    const auto = setInterval(() => {
      const a = assistRef.current;
      if (phaseRef.current !== "recording" || sessionRef.current?.mode !== "live" || a.busy || a.blocked) return;
      if (Date.now() - a.at < ASSIST_EVERY_MS) return;
      if (lineCount() - a.lines < ASSIST_NEW_LINES) return;
      runAssist(true);
    }, 3000);
    const warn = (e) => {
      if (BUSY_PHASES.includes(phaseRef.current)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      clearInterval(clock);
      clearInterval(auto);
      window.removeEventListener("beforeunload", warn);
    };
  }, []);

  // Keep the newest line in view unless the practitioner has scrolled back to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  });

  useEffect(() => {
    drawTrace();
  }, [phase, session]);

  function lineCount() {
    let n = 0;
    for (const item of queue.current?.items.values() ?? []) if (item.status === "done" && item.text) n++;
    return n;
  }

  function totalSeconds() {
    if (recorder.current) return recorder.current.totalSeconds;
    const items = queue.current?.ordered ?? [];
    const last = items[items.length - 1];
    return Math.max(Number(sessionRef.current?.duration_seconds) || 0, last ? last.start + last.duration : 0);
  }

  function onQueueUpdate() {
    const q = queue.current;
    if (q?.fatalError && !stopHandled.current && ["starting", "recording", "paused"].includes(phaseRef.current)) {
      // Nothing more will be transcribed, so stop listening. What is captured stays.
      stopHandled.current = true;
      recorder.current?.stop();
      setInterrupted("");
      setPhase("stopped");
    }
    redraw();
  }

  // ---- level meter: bars on a ruled baseline, newest on the right
  function drawTrace() {
    const el = canvas.current;
    if (!el) return;
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(el.clientWidth * ratio);
    const h = Math.round(el.clientHeight * ratio);
    if (!w || !h) return;
    if (el.width !== w) el.width = w;
    if (el.height !== h) el.height = h;
    const g = el.getContext("2d");
    const style = getComputedStyle(el);
    const ink = style.color;
    const rule = style.getPropertyValue("--se-rule").trim() || "#cbd7da";
    const strong = style.getPropertyValue("--se-tick").trim() || rule;
    const base = h - Math.round(12 * ratio);
    const step = w / TRACE_POINTS;
    const data = levels.current;
    g.clearRect(0, 0, w, h);
    g.fillStyle = rule;
    g.fillRect(0, base, w, Math.max(1, Math.round(ratio)));
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      // No scrolling trace: one bar that shows how loud it is right now.
      const now = Math.max(0, data[data.length - 1].level);
      g.fillStyle = ink;
      g.fillRect(0, base - Math.round(10 * ratio), Math.round(w * now), Math.round(10 * ratio));
      return;
    }
    for (let i = 0; i < data.length; i++) {
      const x = w - (data.length - i) * step;
      const point = data[i];
      if (point.tick) {
        g.fillStyle = point.tick === 2 ? strong : rule;
        g.fillRect(Math.round(x), base, Math.max(1, Math.round(ratio)), Math.round((point.tick === 2 ? 10 : 5) * ratio));
      }
      if (point.level < 0) continue;
      const height = Math.max(Math.round(2 * ratio), Math.round(point.level * (base - 4 * ratio)));
      g.fillStyle = ink;
      g.fillRect(Math.round(x + step * 0.22), base - height, Math.max(1, Math.round(step * 0.56)), height);
    }
  }

  function newRecorder() {
    const q = queue.current;
    let lastDraw = 0;
    let lastSecond = -1;
    const rec = new Recorder({
      firstSeq: q.nextSeq,
      startOffset: totalSeconds(),
      onChunk: (c) => {
        if (!c.silent && c.wav) outbox.put(id, { seq: c.seq, start: c.start, duration: c.duration, wav: c.wav });
        q.add({ seq: c.seq, start: c.start, duration: c.duration, payload: c.wav, silent: c.silent });
      },
      onLevel: (peak) => {
        const now = performance.now();
        if (now - lastDraw < 80) return;
        lastDraw = now;
        // A ruler tick each second, a longer one every five.
        const second = Math.floor(rec.totalSeconds);
        const tick = second !== lastSecond ? (second % 5 === 0 ? 2 : 1) : 0;
        lastSecond = second;
        levels.current.push({ level: Math.min(1, Math.sqrt(peak) * 1.15), tick });
        if (levels.current.length > TRACE_POINTS) levels.current.shift();
        drawTrace();
      },
      onInterrupted: (reason) => {
        setInterrupted(reason);
        setPhase("paused");
      },
    });
    return rec;
  }

  async function start() {
    setMic(null);
    setNote(null);
    setInterrupted("");
    setPhase("starting");
    try {
      // On a restart, let the old recorder hand over its last chunk first, so the new
      // one continues the numbering and the clock from the right place.
      if (recorder.current) await recorder.current.stop();
      const next = newRecorder();
      recorder.current = next;
      await next.start();
      if (!alive.current) {
        next.stop();
        return;
      }
      follow.current = true;
      setPhase("recording");
    } catch (err) {
      setMic(explainMic(err));
      setPhase("ready");
    }
  }

  async function pause() {
    await recorder.current?.pause();
    if (phaseRef.current === "recording") setPhase("paused");
  }

  async function resume() {
    const wasInterrupted = Boolean(interrupted);
    setInterrupted("");
    const rec = recorder.current;
    try {
      // After an interruption the audio engine may be gone: start a fresh one that
      // carries on the numbering.
      if (!rec || !rec.running || wasInterrupted) return await start();
      await rec.resume();
      setPhase("recording");
    } catch (_) {
      await start();
    }
  }

  async function settle() {
    await queue.current.idle();
    if (!alive.current) return false;
    const counts = queue.current.counts;
    if (counts.failed || counts.queued) {
      setPhase("stuck");
      return false;
    }
    outbox.clear(id); // everything reached the server
    return true;
  }

  async function finish() {
    setNote(null);
    setMic(null);
    setInterrupted("");
    setPhase("finishing");
    try {
      await recorder.current?.stop();
    } catch (_) {
      // The microphone was already gone; what it captured is in the queue.
    }
    if (await settle()) await writeNote();
  }

  async function retryParts(thenWrite) {
    setPhase("finishing");
    stopHandled.current = true;
    queue.current.retryFailed();
    const clear = await settle();
    if (!alive.current) return;
    stopHandled.current = false;
    if (clear && thenWrite) await writeNote();
    else if (clear) setPhase("ready");
    else if (!thenWrite && queue.current.fatalError) setPhase("stopped");
  }

  async function writeNote() {
    setNote(null);
    setPhase("writing");
    try {
      await api.updateSession(id, { status: "recorded", duration_seconds: Math.round(totalSeconds()) });
      await api.writeNote(id);
      if (alive.current) navigate("/sessions/" + id, { replace: true });
    } catch (err) {
      if (!alive.current) return;
      if (err instanceof ApiError && err.code === "nothing_recorded") {
        setNote({
          kind: "nothing",
          message: "Nothing was transcribed, so there is no note to write yet. Check the microphone is picking you up, then keep recording.",
        });
        setPhase("ready");
      } else {
        setNote({ kind: "failed", message: errorMessage(err) });
        setPhase("unwritten");
      }
    }
  }

  async function runAssist(automatic) {
    const a = assistRef.current;
    if (a.busy) return;
    a.busy = true;
    a.at = Date.now();
    a.lines = lineCount();
    setAssist((s) => ({ ...s, busy: true, error: "" }));
    try {
      const data = await api.assist(id);
      if (alive.current) setAssist({ data, busy: false, error: "", at: new Date().toISOString() });
    } catch (err) {
      // Never let the assistant get in the way of the recording.
      const limit = err instanceof ApiError && (err.code === "daily_limit" || err.code === "credits_exhausted");
      if (limit) a.blocked = true;
      const message = limit
        ? errorMessage(err) + " Recording is not affected."
        : automatic
          ? "Suggestions did not update just now. Recording is not affected."
          : "Suggestions could not be fetched. Recording is not affected. Try again in a moment.";
      if (alive.current) setAssist((s) => ({ ...s, busy: false, error: message }));
    } finally {
      a.busy = false;
    }
  }

  // ---- render
  if (!session) {
    return html`<div class="page">
      <a class="back" href="#/">Today</a>
      ${loadError
        ? html`<${Notice} kind="bad">${errorMessage(loadError)} <a href="#/">Go back to today's sessions</a>.<//>`
        : html`<${Busy}>Opening the session<//>`}
    </div>`;
  }

  const q = queue.current;
  const items = q.ordered;
  const counts = q.counts;
  const fatal = q.fatalError;
  const lines = lineCount();
  const live = session.mode === "live";
  const seconds = totalSeconds();
  const recording = phase === "recording";
  const hasEarlier = items.length > 0;
  const waiting = counts.failed + (fatal ? counts.queued : 0);
  const stop = fatal ? explainStop(fatal, lines) : null;
  const patientName = session.patient?.name || "Patient";
  const word =
    phase === "recording"
      ? "Recording"
      : phase === "paused"
        ? "Paused"
        : phase === "starting"
          ? "Starting the microphone"
          : phase === "finishing"
            ? "Finishing the transcript"
            : phase === "writing"
              ? "Writing the note"
              : phase === "stopped" || phase === "stuck" || phase === "unwritten"
                ? "Stopped"
                : hasEarlier
                  ? "Ready to continue"
                  : live
                    ? "Ready to record"
                    : "Ready for dictation";

  const controls =
    phase === "ready" || phase === "starting"
      ? html`<button type="button" class="btn large" onClick=${start} disabled=${phase === "starting"}>
            ${phase === "starting" ? "Starting the microphone" : hasEarlier ? "Continue recording" : "Start recording"}
          </button>
          ${hasEarlier && lines > 0 && phase === "ready"
            ? html`<button type="button" class="btn large quiet" onClick=${finish}>Finish and write note</button>`
            : null}`
      : phase === "recording" || phase === "paused"
        ? html`${recording
              ? html`<button type="button" class="btn large quiet" onClick=${pause}>Pause</button>`
              : html`<button type="button" class="btn large quiet" onClick=${resume}>Resume</button>`}
            <button type="button" class="btn large" onClick=${finish}>Finish and write note</button>`
        : phase === "finishing"
          ? html`<${Busy}>Finishing the transcript. ${counts.queued + counts.sending} still uploading.<//>`
          : phase === "writing"
            ? html`<${Busy}>Writing the note. This takes about 20 seconds.<//>`
            : null;

  return html`<div class="page se-rec">
    <a class="back" href=${"#/patients/" + encodeURIComponent(session.patient?.id || "")}>${patientName}</a>
    <div class="page-head">
      <div class="stack tight">
        <h1>${live ? "Session with " + patientName : "Dictation for " + patientName}</h1>
        <p class="muted small">
          ${session.format_name || session.format?.name}, ${fmtDay(session.session_date)}.
          ${live && session.consent?.given
            ? " Consent given " + (session.consent.method === "written" ? "in writing" : "aloud") + (session.consent.at ? " at " + fmtTime(session.consent.at) : "") + "."
            : ""}
        </p>
      </div>
    </div>

    <div class=${"se-rec-grid" + (live ? "" : " se-rec-solo")}>
      <div class="se-rec-main">
        <section class="sheet se-deck" data-phase=${phase} aria-label="Recorder">
          <div class="se-deck-read">
            <div class="se-clock numeral" aria-label="Recorded time">${fmtDuration(seconds)}</div>
            <div class="se-state" role="status">${word}</div>
          </div>
          <canvas class="se-meter" ref=${canvas} aria-hidden="true"></canvas>

          ${recovered
            ? html`<${Notice} kind="good">
                ${recovered === 1 ? "1 part" : recovered + " parts"} of this recording had not been sent when the page was last closed. ${recovered === 1 ? "It was" : "They were"} kept
                on this device and ${recovered === 1 ? "is" : "are"} being sent now.
              <//>`
            : null}
          ${interrupted
            ? html`<${Notice} kind="warn"><strong>${interrupted}</strong> Nothing recorded so far is lost. Choose Resume to carry on.<//>`
            : null}
          ${mic
            ? html`<${Notice} kind="bad"><strong>${mic.title}</strong> ${mic.body}<//>`
            : null}
          ${note?.kind === "nothing" ? html`<${Notice} kind="warn">${note.message}<//>` : null}

          ${phase === "stopped" && stop
            ? html`<${Notice} kind="bad">
                <div class="stack tight">
                  <p><strong>${stop.title}</strong> ${stop.body}</p>
                  <div class="cluster">
                    ${stop.signed
                      ? html`<a class="btn" href=${"#/sessions/" + encodeURIComponent(id)}>Open the note</a>`
                      : html`<button type="button" class="btn quiet" onClick=${() => retryParts(false)}>Try again</button>
                          ${lines > 0 ? html`<button type="button" class="btn" onClick=${writeNote}>Write the note from what was captured</button>` : null}`}
                  </div>
                </div>
              <//>`
            : null}
          ${phase === "stuck"
            ? html`<${Notice} kind="bad">
                <div class="stack tight">
                  <p>
                    <strong>${waiting === 1 ? "1 part of the recording was not transcribed." : waiting + " parts of the recording were not transcribed."}</strong>
                    ${" "}${stop ? stop.body : "The connection may be weak. The audio for those parts is still on this device."}
                  </p>
                  <div class="cluster">
                    ${stop?.signed
                      ? html`<a class="btn" href=${"#/sessions/" + encodeURIComponent(id)}>Open the note</a>`
                      : html`<button type="button" class="btn" onClick=${() => retryParts(true)}>Try again</button>
                          <button type="button" class="btn quiet" onClick=${writeNote}>Write the note without the failed parts</button>`}
                  </div>
                </div>
              <//>`
            : null}
          ${phase === "unwritten"
            ? html`<${Notice} kind="bad">
                <div class="stack tight">
                  <p><strong>The note was not written.</strong> ${note?.message} The transcript is saved.</p>
                  <div class="cluster">
                    <button type="button" class="btn" onClick=${writeNote}>Try writing the note again</button>
                    <button type="button" class="btn quiet" onClick=${() => setPhase("ready")}>Keep recording</button>
                  </div>
                </div>
              <//>`
            : null}

          ${controls ? html`<div class="se-deck-controls">${controls}</div>` : null}

          <p class="muted small">
            ${recording || phase === "paused"
              ? "The screen stays on while you record. The audio is turned into text, and we do not store it."
              : phase === "ready" || phase === "starting"
                ? hasEarlier
                  ? fmtDuration(seconds) + " is already recorded. New audio is added to the same transcript."
                  : live
                    ? "Put the device between you and " + patientName.split(/\s+/)[0] + ". The audio is turned into text, and we do not store it."
                    : "Say what you would write, in any order. The audio is turned into text, and we do not store it."
                : "We do not store the audio. Only the text below is kept."}
          </p>
        </section>

        <section class="sheet se-tr" aria-label="Transcript">
          <div class="sheet-head">
            <h2>Transcript</h2>
            ${waiting && (phase === "recording" || phase === "paused" || phase === "ready")
              ? html`<span class="cluster">
                  <span class="small">${waiting === 1 ? "1 part did not upload" : waiting + " parts did not upload"}</span>
                  <button type="button" class="btn quiet" onClick=${() => queue.current.retryFailed()}>Retry</button>
                </span>`
              : counts.queued + counts.sending > 0 && !fatal
                ? html`<span class="muted small">${counts.queued + counts.sending} uploading</span>`
                : null}
          </div>
          ${items.some((i) => i.status !== "skipped" && (i.status !== "done" || i.text))
            ? html`<ol
                class="se-tr-lines"
                ref=${scroller}
                tabindex="0"
                aria-label="Transcript lines"
                onScroll=${(e) => {
                  const el = e.currentTarget;
                  follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
              >
                ${items.map((item) => {
                  if (item.status === "skipped" || (item.status === "done" && !item.text)) return null;
                  const parked = item.status === "failed" || (fatal && item.status === "queued");
                  return html`<li key=${item.seq} class=${item.status === "done" ? "" : "se-tr-wait"}>
                    <span class="se-tr-time numeral">${fmtDuration(item.start)}</span>
                    <span>${item.status === "done" ? item.text : parked ? "Not transcribed yet" : "Transcribing"}</span>
                  </li>`;
                })}
              </ol>`
            : html`<p class="muted">${recording ? "The first lines appear about fifteen seconds after you start speaking." : "The transcript appears here as you speak."}</p>`}
        </section>
      </div>

      <aside class="se-rec-side">
        ${live
          ? html`<section class="sheet se-assist" aria-label="Live assistant">
              <div class="sheet-head">
                <h2>Assistant</h2>
                <button type="button" class="btn quiet" onClick=${() => runAssist(false)} disabled=${assist.busy || lines === 0}>
                  ${assist.busy ? "Thinking" : "Suggest questions"}
                </button>
              </div>
              ${assist.error ? html`<p class="se-assist-quiet small" role="status">${assist.error}</p>` : null}
              ${assist.data ? html`<${Suggestions} data=${assist.data} at=${assist.at} />` : null}
              ${!assist.data
                ? html`<p class="muted small">
                    ${lines === 0
                      ? "Once there is some conversation, the assistant suggests questions worth asking and points out what the note is still missing."
                      : "Suggestions refresh by themselves every minute or two while you record, or ask now."}
                  </p>`
                : null}
            </section>`
          : html`<section class="sheet se-assist" aria-label="What to cover">
              <div class="sheet-head"><h2>What to cover</h2></div>
              <ul class="se-cover">
                ${(session.format?.sections || []).map(
                  (s) => html`<li key=${s.key}>
                    <span class="se-cover-head">${s.heading}</span>
                    ${s.guidance ? html`<span class="muted small">${s.guidance}</span>` : null}
                  </li>`,
                )}
              </ul>
            </section>`}
      </aside>
    </div>
  </div>`;
}

function Suggestions({ data, at }) {
  const groups = [
    ["Questions to ask", data.questions],
    ["Missing from the note so far", data.gaps],
    ["Goals heard", data.goals],
  ].filter(([, list]) => Array.isArray(list) && list.length);
  if (!groups.length) return html`<p class="muted small">Nothing to suggest yet. The conversation so far covers the note.</p>`;
  return html`<div class="se-assist-groups">
    ${groups.map(
      ([title, list]) => html`<div key=${title}>
        <h3>${title}</h3>
        <ul class="se-assist-list">
          ${list.map((text, i) => html`<li key=${i}>${text}</li>`)}
        </ul>
      </div>`,
    )}
    ${at ? html`<p class="muted tiny">Updated at ${fmtTime(at)}</p>` : null}
  </div>`;
}
