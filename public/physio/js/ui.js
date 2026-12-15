// Shared building blocks for the physio screens. Styles live in /physio/css/base.css.
import { html, useCallback, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { ApiError } from "/physio/js/api.js";

// ---------------------------------------------------------------- routing

/** Go to a route such as "/patients/123". */
export function navigate(to, { replace = false } = {}) {
  const hash = "#" + (to.startsWith("/") ? to : "/" + to);
  if (replace) location.replace(hash);
  else location.hash = hash;
}

/** The current route: { path: "/patients/123", query: { patient: "..." } }. */
export function parseRoute() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [path, search = ""] = raw.split("?");
  return { path: path.startsWith("/") ? path : "/" + path, query: Object.fromEntries(new URLSearchParams(search)) };
}

export function useRoute() {
  const [route, setRoute] = useState(parseRoute);
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

// ---------------------------------------------------------------- feedback

let pushToast = () => {};

/** Show a short confirmation at the bottom of the screen. */
export function toast(message) {
  pushToast(String(message));
}

export function ToastHost() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let timer;
    pushToast = (m) => {
      setMessage(m);
      clearTimeout(timer);
      timer = setTimeout(() => setMessage(""), 3200);
    };
    return () => clearTimeout(timer);
  }, []);
  return html`<div class="toast-host" role="status" aria-live="polite">${message ? html`<div class="toast">${message}</div>` : null}</div>`;
}

/** A sentence for the user from any thrown value. */
export function errorMessage(err) {
  if (err instanceof ApiError) return err.message;
  return "Something went wrong. Try again.";
}

export function Busy({ children }) {
  return html`<div class="busy" role="status">${children || "Loading"}</div>`;
}

/** kind: "" | "warn" | "bad" | "good" */
export function Notice({ kind = "", children }) {
  return html`<div class=${"notice " + kind} role=${kind === "bad" ? "alert" : null}>${children}</div>`;
}

export function Empty({ title, children }) {
  return html`<div class="empty"><h3>${title}</h3><div class="stack tight muted">${children}</div></div>`;
}

// ---------------------------------------------------------------- forms

let fieldCount = 0;

/**
 * A labelled form control. Pass the control as a function so it gets the id:
 *   <${Field} label="Name">${(id) => html`<input id=${id} class="input" />`}<//>
 */
export function Field({ label, hint, error, children }) {
  const ref = useRef(null);
  if (!ref.current) ref.current = "f" + ++fieldCount;
  const control = Array.isArray(children) ? children[0] : children;
  return html`<div class="field">
    <label for=${ref.current}>${label}</label>
    ${typeof control === "function" ? control(ref.current) : control}
    ${hint ? html`<span class="hint">${hint}</span>` : null}
    ${error ? html`<span class="error" role="alert">${error}</span>` : null}
  </div>`;
}

/** A textarea that grows with its text. */
export function AutoText({ value, onInput, placeholder, readOnly, label, rows = 1, id, className = "textarea" }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + 2 + "px";
  }, [value]);
  return html`<textarea
    ref=${ref}
    id=${id}
    class=${className}
    rows=${rows}
    aria-label=${label}
    placeholder=${placeholder}
    readonly=${readOnly}
    value=${value}
    onInput=${(e) => onInput && onInput(e.target.value)}
  ></textarea>`;
}

// ---------------------------------------------------------------- dialogs

export function Dialog({ open, title, children, actions, onClose }) {
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    const first = box.current?.querySelector("input, textarea, select, button");
    (first || box.current)?.focus();
    const onKey = (e) => {
      if (e.key === "Escape" && onClose) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (before && before.focus) before.focus();
    };
  }, [open]);
  if (!open) return null;
  return html`<div class="dialog-back no-print" onMouseDown=${(e) => e.target === e.currentTarget && onClose && onClose()}>
    <div class="dialog" role="dialog" aria-modal="true" aria-label=${title} tabindex="-1" ref=${box}>
      <h2>${title}</h2>
      <div class="stack">${children}</div>
      ${actions ? html`<div class="dialog-actions">${actions}</div>` : null}
    </div>
  </div>`;
}

export function Confirm({ open, title, children, confirmLabel, danger = false, busy = false, onConfirm, onCancel }) {
  return html`<${Dialog}
    open=${open}
    title=${title}
    onClose=${busy ? null : onCancel}
    actions=${html`<button class="btn quiet" onClick=${onCancel} disabled=${busy}>Cancel</button>
      <button class=${"btn" + (danger ? " danger" : "")} onClick=${onConfirm} disabled=${busy}>${confirmLabel}</button>`}
  >
    ${children}
  <//>`;
}

// ---------------------------------------------------------------- the two signature parts

/**
 * Progress drawn as a goniometer: a half circle with a tick every 30 degrees.
 * `value` out of `max` fills the arc. `read` is the big figure, `label` the line under it.
 */
export function Arc({ value = 0, max = 1, read, label, size = 168 }) {
  const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const r = 70;
  const length = Math.PI * r;
  const ticks = [];
  for (let deg = 0; deg <= 180; deg += 30) {
    const a = (Math.PI * (180 - deg)) / 180;
    const x1 = 90 + Math.cos(a) * (r + 9);
    const y1 = 86 - Math.sin(a) * (r + 9);
    const x2 = 90 + Math.cos(a) * (r + 15);
    const y2 = 86 - Math.sin(a) * (r + 15);
    ticks.push(html`<line class="arc-tick" x1=${x1} y1=${y1} x2=${x2} y2=${y2} />`);
  }
  return html`<div class="arc" style=${"--arc-size:" + size + "px"} role="img" aria-label=${(read ?? "") + " " + (label ?? "")}>
    <svg viewBox="0 0 180 92" aria-hidden="true">
      ${ticks}
      <path class="arc-track" d="M 20 86 A 70 70 0 0 1 160 86" />
      <path class="arc-fill" d="M 20 86 A 70 70 0 0 1 160 86" stroke-dasharray=${length} stroke-dashoffset=${length * (1 - share)} />
    </svg>
    <div class="arc-read">${read}</div>
    ${label ? html`<div class="arc-label">${label}</div>` : null}
  </div>`;
}

/** A resistance-band colour chip. `level` 1 (yellow, lightest) to 5 (black, heaviest). */
export function Band({ level = 1, children }) {
  const n = Math.max(1, Math.min(5, Number(level) || 1));
  return html`<span class="band" data-level=${n}>${children}</span>`;
}

/** Text with every "[?]" highlighted, so uncertain items stand out. */
export function Marked({ text }) {
  const parts = String(text ?? "").split("[?]");
  return html`${parts.map((part, i) => html`${part}${i < parts.length - 1 ? html`<span class="mark" title="Check this">[?]</span>` : null}`)}`;
}

// ---------------------------------------------------------------- data

/**
 * Run an async loader and keep its result.
 *   const { data, error, loading, reload, setData } = useAsync(() => api.patient(id), [id]);
 */
export function useAsync(loader, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const run = useRef(0);
  const load = useCallback(() => {
    const mine = ++run.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    Promise.resolve()
      .then(loader)
      .then((data) => mine === run.current && setState({ data, error: null, loading: false }))
      .catch((error) => mine === run.current && setState({ data: null, error, loading: false }));
  }, deps);
  useEffect(() => {
    load();
    return () => {
      run.current++;
    };
  }, [load]);
  const setData = useCallback((next) => setState((s) => ({ ...s, data: typeof next === "function" ? next(s.data) : next })), []);
  return { ...state, reload: load, setData };
}

// ---------------------------------------------------------------- dates and small helpers

/** Today's date in the user's own time zone, as YYYY-MM-DD. */
export function today() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

function asDate(value) {
  if (!value) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + "T12:00:00") : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "16 December 2026" */
export function fmtDate(value) {
  const d = asDate(value);
  return d ? d.toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" }) : "";
}

/** "Wed 16 Dec" */
export function fmtDay(value) {
  const d = asDate(value);
  return d ? d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }) : "";
}

/** "2:35 pm" */
export function fmtTime(value) {
  const d = asDate(value);
  return d ? d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" }) : "";
}

/** Age in whole years from a date of birth, or "" when unknown. */
export function ageFrom(dob) {
  const d = asDate(dob);
  if (!d) return "";
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) age--;
  return age >= 0 && age < 130 ? String(age) : "";
}

/** 754 -> "12:34" */
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, "0");
  return h ? h + ":" + String(m).padStart(2, "0") + ":" + rest : m + ":" + rest;
}

export const STATUS_WORDS = { open: "Not started", recording: "Recording", recorded: "Recorded", drafted: "Draft note", signed: "Signed" };

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    return false;
  }
}

/** A note as plain text, for copying into other software. */
export function noteToText(note) {
  if (!note?.sections) return "";
  return note.sections
    .filter((s) => s.lines?.length)
    .map((s) => s.heading + "\n" + s.lines.map((l) => "- " + l).join("\n"))
    .join("\n\n");
}
