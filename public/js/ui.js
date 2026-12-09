// Shared interface pieces used by every screen.

import { html, useEffect, useRef, useState } from "../vendor/preact-htm.js";
import { getLanguage, LANGUAGES } from "./lib/languages.js";
import { formatFull } from "./lib/format.js";

// ---------------------------------------------------------------- navigation

export function navigate(to, { replace = false } = {}) {
  const hash = "#/" + String(to).replace(/^\/+/, "");
  if (replace) location.replace(hash);
  else location.hash = hash;
}

export function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = raw.split("?");
  return { parts: path.split("/").filter(Boolean), query: new URLSearchParams(query) };
}

export function useRoute() {
  const [route, setRoute] = useState(parseRoute());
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

// ---------------------------------------------------------------- toast

let showToast = () => {};

export function toast(message) {
  showToast(message);
}

export function ToastHost() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let timer;
    showToast = (m) => {
      setMessage(m);
      clearTimeout(timer);
      timer = setTimeout(() => setMessage(""), 3200);
    };
    return () => clearTimeout(timer);
  }, []);
  return message ? html`<div class="toast" role="status">${message}</div>` : null;
}

// ---------------------------------------------------------------- frame

export function Mark() {
  // A stamp ring holding a small sound trace: recording, with consent.
  return html`<svg viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round">
    <circle cx="16" cy="16" r="14" stroke-width="2.5" />
    <circle cx="16" cy="16" r="10.25" stroke-width="1" />
    <path d="M10.5 14v4M13.25 11.5v9M16 13v6M18.75 10.5v11M21.5 14v4" stroke-width="2" />
  </svg>`;
}

export function Frame({ children, clinician, onSignOut }) {
  return html`
    <header class="bar">
      <a class="wordmark" href="#/"><${Mark} /> AI Scribe</a>
      ${onSignOut &&
      html`<div class="bar-side">
        <span>${clinician}</span>
        <button class="btn-link" type="button" onClick=${onSignOut}>Sign out</button>
      </div>`}
    </header>
    <main class="page">${children}</main>
  `;
}

export function Back({ to = "", label = "Back to consultations" }) {
  return html`<button class="back" type="button" onClick=${() => navigate(to)}>${label}</button>`;
}

export function Notice({ kind = "", children }) {
  return html`<div class=${"notice " + (kind ? "notice-" + kind : "")} role=${kind === "error" ? "alert" : "note"}>${children}</div>`;
}

export function Busy({ children }) {
  return html`<span class="spinner" aria-hidden="true"></span> ${children}`;
}

// ---------------------------------------------------------------- consent stamp

let stampCount = 0;

/** The violet rubber stamp that marks a consultation as recorded with consent. */
export function Stamp({ at, method, large = false, press = false }) {
  const id = useRef(`stamp-${++stampCount}`).current;
  const d = new Date(at);
  const date = d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }).toUpperCase();
  const time = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true }).toUpperCase();
  const how = method === "patient_tapped" ? "PATIENT TAPPED YES" : "VERBAL CONSENT CONFIRMED";
  const label = `Consent recorded ${formatFull(at)}. ${method === "patient_tapped" ? "The patient tapped yes." : "Verbal consent confirmed by the doctor."}`;
  return html`<svg class=${"stamp" + (large ? " stamp-large" : "") + (press ? " stamp-press" : "")} viewBox="0 0 200 200" role="img" aria-label=${label}>
    <defs>
      <path id=${id + "-top"} d="M 30,100 A 70,70 0 0,1 170,100" />
      <path id=${id + "-bottom"} d="M 15,100 A 85,85 0 0,0 185,100" />
      <filter id=${id + "-ink"} x="-5%" y="-5%" width="110%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" result="grain" />
        <feDisplacementMap in="SourceGraphic" in2="grain" scale="2.4" />
      </filter>
    </defs>
    <g filter=${`url(#${id}-ink)`}>
      <g fill="none" stroke="currentColor">
        <circle cx="100" cy="100" r="95" stroke-width="5" />
        <circle cx="100" cy="100" r="60" stroke-width="2" />
      </g>
      <g fill="currentColor" font-weight="800">
        <text font-size="17" letter-spacing="2.5"><textPath href=${`#${id}-top`} startOffset="50%" text-anchor="middle">CONSENT RECORDED</textPath></text>
        <text font-size="11.5" letter-spacing="1.2"><textPath href=${`#${id}-bottom`} startOffset="50%" text-anchor="middle">${how}</textPath></text>
        <text x="100" y="96" text-anchor="middle" font-size="17.5">${date}</text>
        <text x="100" y="119" text-anchor="middle" font-size="16">${time}</text>
      </g>
    </g>
  </svg>`;
}

// ---------------------------------------------------------------- language picker

const COMMON = ["hi-IN", "en-IN", "bn-IN", "mr-IN", "te-IN", "ta-IN", "gu-IN", "kn-IN"];

export function LanguagePicker({ name, value, onChange }) {
  const [all, setAll] = useState(!COMMON.includes(value));
  const shown = all ? LANGUAGES : LANGUAGES.filter((l) => COMMON.includes(l.code)).sort((a, b) => COMMON.indexOf(a.code) - COMMON.indexOf(b.code));
  return html`
    <div class="languages">
      ${shown.map(
        (l) => html`<label class="choice" key=${l.code}>
          <input type="radio" name=${name} value=${l.code} checked=${value === l.code} onChange=${() => onChange(l.code)} />
          <span><span class="native" lang=${l.code.split("-")[0]}>${l.native}</span>${l.native !== l.name && html`<span class="latin">${l.name}</span>`}</span>
        </label>`,
      )}
    </div>
    ${!all && html`<button class="btn-link" type="button" onClick=${() => setAll(true)}>Show all 23 languages</button>`}
  `;
}

/** Attributes for text written in a given language (script line height, direction). */
export function scriptProps(code) {
  const l = getLanguage(code);
  return { lang: (code || "en").split("-")[0], dir: l?.rtl ? "rtl" : "ltr" };
}

// ---------------------------------------------------------------- inputs

/** A textarea that grows with its content, like writing on a ruled page. */
export function Write({ value, onInput, placeholder, readOnly, label, rows = 1 }) {
  const ref = useRef(null);
  const fit = () => {
    const el = ref.current;
    if (!el || CSS.supports?.("field-sizing", "content")) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + 2 + "px";
  };
  useEffect(fit, [value]);
  return html`<textarea
    ref=${ref}
    class="write"
    rows=${rows}
    value=${value ?? ""}
    placeholder=${readOnly ? "" : placeholder}
    readOnly=${readOnly}
    aria-label=${label}
    onInput=${(e) => {
      onInput?.(e.target.value);
      fit();
    }}
  ></textarea>`;
}

// ---------------------------------------------------------------- dialog

export function Confirm({ open, title, children, confirmLabel, danger = false, busy = false, onConfirm, onCancel }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return html`<dialog ref=${ref} onCancel=${(e) => { e.preventDefault(); onCancel(); }}>
    <h2>${title}</h2>
    <div>${children}</div>
    <div class="btn-row">
      <button class="btn" type="button" onClick=${onCancel} disabled=${busy}>Cancel</button>
      <button class=${"btn " + (danger ? "btn-danger" : "btn-primary")} type="button" onClick=${onConfirm} disabled=${busy}>
        ${busy ? html`<${Busy}>Working</${Busy}>` : confirmLabel}
      </button>
    </div>
  </dialog>`;
}

// ---------------------------------------------------------------- audio playback

/** Play a list of base64 audio parts one after another. Returns a stop() function. */
export function playAudioParts(parts, onEnd) {
  let index = 0;
  let stopped = false;
  const audio = new Audio();
  const next = () => {
    if (stopped || index >= parts.length) {
      onEnd?.();
      return;
    }
    const part = parts[index++];
    audio.src = `data:${part.mime || "audio/mpeg"};base64,${part.audio_base64}`;
    audio.play().catch(() => onEnd?.());
  };
  audio.onended = next;
  audio.onerror = () => onEnd?.();
  next();
  return () => {
    stopped = true;
    audio.pause();
    onEnd?.();
  };
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch (_) {
    toast("Could not copy. Select the text and copy it by hand.");
  }
}
