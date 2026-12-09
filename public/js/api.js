// Talks to the AI Scribe backend. Every call carries the clinic access code.

import { API_BASE } from "../config.js";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CODE_KEY = "scribe.accessCode";
const NAME_KEY = "scribe.clinician";

function read(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch (_) {
    return "";
  }
}

function write(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch (_) {
    // Private browsing can block storage; the session then lasts until the tab closes.
  }
}

export const session = {
  accessCode: read(CODE_KEY),
  clinician: read(NAME_KEY),
  set(code, clinician) {
    this.accessCode = code;
    this.clinician = clinician;
    write(CODE_KEY, code);
    write(NAME_KEY, clinician);
  },
  clear() {
    this.accessCode = "";
    write(CODE_KEY, "");
  },
};

async function request(method, path, { json, body, headers = {}, query, timeoutMs = 60000, code } = {}) {
  const url = new URL(API_BASE + path, typeof location !== "undefined" ? location.href : undefined);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const init = {
    method,
    headers: { "x-access-code": code ?? session.accessCode, ...headers },
    signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  };
  if (json !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ApiError(0, "timeout", "The server took too long to answer. Check the connection and try again.");
    }
    throw new ApiError(0, "network", "Cannot reach the server. Check the internet connection and try again.");
  }
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    throw new ApiError(res.status, data?.error?.code ?? "http_error", data?.error?.message ?? `The server returned an error (${res.status}).`);
  }
  return data ?? {};
}

export const api = {
  health: () => request("GET", "/health", { timeoutMs: 15000 }),
  login: (code) => request("POST", "/login", { json: {}, code, timeoutMs: 20000 }),
  consent: (lang) => request("GET", "/consent", { query: { lang } }),
  consentAudio: (lang) => request("POST", "/consent/audio", { query: { lang }, json: {} }),
  createEncounter: (payload) => request("POST", "/encounters", { json: payload }),
  listEncounters: () => request("GET", "/encounters"),
  getEncounter: (id) => request("GET", `/encounters/${id}`),
  updateEncounter: (id, patch) => request("PATCH", `/encounters/${id}`, { json: patch }),
  deleteEncounter: (id, reason) => request("DELETE", `/encounters/${id}`, { query: { reason } }),
  transcribe: (id, { seq, start, duration, wav, lang }) =>
    request("POST", `/encounters/${id}/transcribe`, {
      query: { seq, start: start.toFixed(2), dur: duration.toFixed(2), lang },
      headers: { "content-type": "audio/wav" },
      body: wav,
      timeoutMs: 90000,
    }),
  summarise: (id) => request("POST", `/encounters/${id}/summarise`, { json: {}, timeoutMs: 150000 }),
  patientSummary: (id, language, patientSummaryEn) =>
    request("POST", `/encounters/${id}/patient-summary`, {
      json: patientSummaryEn ? { language, patient_summary_en: patientSummaryEn } : { language },
      timeoutMs: 150000,
    }),
  tts: (text, language) => request("POST", "/tts", { json: { text, language }, timeoutMs: 90000 }),
};
