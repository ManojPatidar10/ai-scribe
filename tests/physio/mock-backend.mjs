#!/usr/bin/env node
// An in-memory stand-in for the physio backend (docs/physio/SPEC.md, section 4).
//
// It answers every route of the contract with the shapes, status codes and rules of the
// real edge function (supabase/functions/physio/index.ts): bearer tokens, clinic tenancy
// (another clinic's record is a 404), consent for live sessions, signed notes that
// cannot change, publish semantics, share links, video limits and the two-step upload.
// Speech and writing are always canned. The canned text, the built-in note formats and
// the normalisers come from the real backend files (fake.ts, formats.ts, prompts.ts)
// when Node can import them, so the mock shows what a test clinic sees in fake mode.
//
//   node tests/physio/mock-backend.mjs --port 4720
//   API:  http://localhost:4720/functions/v1/physio
//   App:  http://localhost:4720/physio/        (static files from public/)
//
// Test hooks (latency, forced failures, /__state) are described in README.md.

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { API_PREFIX, MOCK_INVITE_CODE, MOCK_PORT, MOCK_SELFTEST_TOKEN, TINY_WEBM_BASE64, totp } from "./lib.mjs";
import { outcomeFields, outcomeScore, patientScores } from "../../supabase/functions/physio/outcomes.ts";
import {
  DEFAULT_SETTINGS, FRONT_DESK_PATIENT_FIELDS, frontDeskMay, googleName, INVITE_TOKEN_RE, VERIFIER_RE, inviteProblem, localDay, overlaps, RESET_MINUTES, seesPatient, settingsChange,
  twoStepSetupRoute, visitFields, visitRange, visitState,
} from "../../supabase/functions/physio/org.ts";

export { API_PREFIX, MOCK_INVITE_CODE, MOCK_SELFTEST_TOKEN };
export const DEFAULT_PORT = MOCK_PORT;

/** Deliberate bugs that can be switched on to prove that a test suite catches them. */
export const FAULTS = ["tenancy", "consent", "portal-leak", "publish", "share-rotation", "signed"];

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const DEFAULT_STATIC = join(REPO, "public");

// The same limits as index.ts.
const MAX_JSON_BYTES = 400 * 1024;
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const MAX_CHUNK_SECONDS = 31; // 30 seconds, plus a little for the recorder cutting at a pause
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_VIDEOS_PER_PATIENT = 12;
const MAX_PORTAL_VIDEOS = 6;
const MAX_CLINIC_FORMATS = 50;
const MAX_DOCUMENT_CHARS = 40_000;
const KEEP_VIDEO_BYTES = 8 * 1024 * 1024; // larger uploads are counted but not held in memory
const VIDEO_EXTENSIONS = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const DOCUMENT_TYPES = ["referral_letter", "imaging_request", "surgeon_letter", "gp_letter", "progress_letter", "work_capacity_letter", "insurer_report", "custom"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// As in the real backend: the app's own site and a developer's machine, no other origin.
const ALLOWED_ORIGIN_RE = /^(https:\/\/ai-scribe-alpha-nine\.vercel\.app|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?)$/;
const corsFor = (req) => {
  const origin = req?.headers?.origin;
  return { ...CORS, vary: "Origin", ...(origin && ALLOWED_ORIGIN_RE.test(origin) ? { "access-control-allow-origin": origin } : {}) };
};

const CORS = {
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-fake-ai, x-selftest-token, x-mock-latency, x-mock-fail",
  "access-control-max-age": "86400",
};

const STATIC_TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8", ".webm": "video/webm", ".mp4": "video/mp4", ".wav": "audio/wav",
};

// Served as the playback file for uploads that are not real video, so a <video> element
// in a browser test has something it can play.
const PLACEHOLDER_VIDEO = Buffer.from(TINY_WEBM_BASE64, "base64");

class HttpError extends Error {
  constructor(status, code, message, headers = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const bad = (message) => new HttpError(400, "bad_request", message);
const notFound = (what) => new HttpError(404, "not_found", `That ${what} does not exist. It may have been deleted.`);
const noRoute = () => new HttpError(404, "not_found", "There is nothing at this address.");
const alreadySigned = () => new HttpError(409, "already_signed", "This note is signed and can no longer be changed.");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);
const clone = (v) => (v === undefined || v === null ? v : structuredClone(v));
const randomToken = (bytes = 24) => randomBytes(bytes).toString("base64url");
const utcDay = (at = new Date()) => at.toISOString().slice(0, 10);
const dayOffset = (days) => utcDay(new Date(Date.now() + days * 86_400_000));

function isDate(v) {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
/** An optional text field: undefined when not sent, null when sent empty, otherwise trimmed. Over `max` is refused, not cut. */
function optText(body, key, max, label, multiline = false) {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw bad(`${label} must be text.`);
  const s = multiline ? v.replace(/\r\n?/g, "\n").trim() : v.replace(/\s+/g, " ").trim();
  if (s.length > max) throw bad(`${label} is too long. Keep it to ${max} characters or fewer.`);
  return s || null;
}
function reqText(body, key, max, label) {
  const v = optText(body, key, max, label);
  if (!v) throw bad(`${label} is needed.`);
  return v;
}
function joinCode() {
  let out = "";
  for (const b of randomBytes(10)) out += CODE_ALPHABET[b & 31];
  return out;
}
const normaliseJoinCode = (v) => (typeof v === "string" ? v.toUpperCase().replace(/[\s-]+/g, "").slice(0, 40) : "");
function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Check an audio chunk the way the backend does: a WAV file holding 16 kHz mono 16-bit
 * audio. Returns what was found, or throws an Error whose message a user can read.
 */
export function inspectWav(buf) {
  const unreadable = "That is not audio this app can read. Send 16 kHz mono 16-bit WAV.";
  if (buf.length < 44 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") throw new Error(unreadable);
  let offset = 12;
  let fmt = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("latin1", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      fmt = { encoding: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!fmt || fmt.sampleRate !== 16000 || fmt.channels !== 1 || fmt.bits !== 16) throw new Error(unreadable);
      const dataBytes = Math.min(size, buf.length - body);
      const seconds = dataBytes / 32000; // 16,000 samples a second, two bytes each
      if (!(seconds > 0)) throw new Error("The audio chunk is empty.");
      return { ...fmt, dataBytes, seconds, bytes: buf.length };
    }
    offset = body + size + (size % 2);
  }
  throw new Error(unreadable);
}

// ---------------------------------------------------------------- canned output and normalisers
//
// Taken from the real backend files when they can be imported (Node 22.18+ runs .ts
// files directly). The stand-ins below are only used in a checkout or a Node version
// where that fails; /__state says which were used.

const SOURCES = { formats: "stand-in", fake: "stand-in", prompts: "stand-in", problems: [] };

async function tryImport(file) {
  try {
    return await import(new URL(`../../supabase/functions/physio/${file}`, import.meta.url).href);
  } catch (err) {
    // A missing file is expected in a partial checkout; anything else deserves a mention.
    if (!["ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION"].includes(err?.code)) SOURCES.problems.push(`${file}: ${String(err?.message ?? err).slice(0, 200)}`);
    return null;
  }
}

const realFormats = await tryImport("formats.ts");
const realPrompts = await tryImport("prompts.ts");
const realFake = await tryImport("fake.ts");

const STANDIN_FORMATS = [
  { id: "initial", name: "Initial assessment", builtin: true, sections: [
    { key: "presenting_complaint", heading: "Presenting complaint and history", guidance: "Main problem in the patient's words, how it started and how it has changed." },
    { key: "objective", heading: "Objective findings", guidance: "Findings the practitioner stated, one per line with side and value." },
    { key: "assessment", heading: "Assessment", guidance: "The practitioner's impression, only if they said it." },
    { key: "treatment", heading: "Treatment given today", guidance: "What was done in this session and the response to it." },
    { key: "plan", heading: "Plan and home programme", guidance: "Home exercises, advice and the plan for coming sessions." },
  ] },
  { id: "followup", name: "Follow-up (SOAP)", builtin: true, sections: [
    { key: "subjective", heading: "Subjective", guidance: "What the patient reports since the last session." },
    { key: "objective", heading: "Objective", guidance: "Findings re-tested today, one per line with side and value." },
    { key: "treatment", heading: "Treatment", guidance: "What was done in this session and the response to it." },
    { key: "assessment", heading: "Assessment", guidance: "The practitioner's impression of progress as they said it." },
    { key: "plan", heading: "Plan", guidance: "Changes to the home programme, advice and the plan for the next session." },
  ] },
  { id: "progress", name: "Progress review", builtin: true, sections: [
    { key: "progress", heading: "Progress since last review", guidance: "The patient's report of change since the last review." },
    { key: "outcome_measures", heading: "Outcome measures and re-testing", guidance: "Measures re-tested today, one per line." },
    { key: "goals", heading: "Goals review", guidance: "Each goal discussed with its status." },
    { key: "plan", heading: "Plan", guidance: "Changes to the treatment plan and the next review date." },
  ] },
  { id: "discharge", name: "Discharge summary", builtin: true, sections: [
    { key: "diagnosis_episode", heading: "Diagnosis and episode of care", guidance: "Why the patient attended and the diagnosis as stated." },
    { key: "status_at_discharge", heading: "Status at discharge", guidance: "Current symptoms, function and measures at discharge." },
    { key: "self_management", heading: "Ongoing self-management", guidance: "The home programme to continue and what to do in a flare-up." },
    { key: "recommendations", heading: "Recommendations and follow-up", guidance: "When to come back, referral on and letters to send." },
  ] },
];

const BUILTIN_FORMATS = Array.isArray(realFormats?.BUILTIN_FORMATS) && realFormats.BUILTIN_FORMATS.length ? realFormats.BUILTIN_FORMATS : STANDIN_FORMATS;
if (BUILTIN_FORMATS !== STANDIN_FORMATS) SOURCES.formats = "supabase/functions/physio/formats.ts";
if (realPrompts) SOURCES.prompts = "supabase/functions/physio/prompts.ts";
if (realFake) SOURCES.fake = "supabase/functions/physio/fake.ts";

const line = (v, max = 600) => (typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim().slice(0, max) : "");
const lines = (v, maxItems = 30, max = 600) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/\r?\n/) : []).map((x) => line(x, max)).filter(Boolean).slice(0, maxItems);
const wholeOrNull = (v) => (typeof v === "number" && Number.isFinite(v) && Math.round(v) >= 1 ? Math.round(v) : null);

const standin = {
  validateSections(input) {
    if (!Array.isArray(input) || input.length < 1) throw bad("A note format needs at least one section.");
    if (input.length > 14) throw bad("A note format can have at most 14 sections.");
    const used = new Set();
    return input.map((item, i) => {
      const heading = line(typeof item === "string" ? item : isObject(item) ? item.heading : "", 200).replace(/\s+/g, " ");
      if (!heading) throw bad(`Section ${i + 1} needs a heading.`);
      if (heading.length > 60) throw bad(`The heading of section ${i + 1} is too long. Keep it to 60 characters or fewer.`);
      const guidance = isObject(item) && typeof item.guidance === "string" ? item.guidance.trim() : "";
      if (guidance.length > 400) throw bad(`The guidance for "${heading}" is too long. Keep it to 400 characters or fewer.`);
      const base = heading.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "section";
      let key = base;
      for (let k = 2; used.has(key); k++) key = `${base}_${k}`;
      used.add(key);
      return { key, heading, guidance };
    });
  },
  normaliseNote(raw, format) {
    const given = new Map((Array.isArray(raw?.sections) ? raw.sections : []).filter((s) => isObject(s) && typeof s.key === "string").map((s) => [s.key, s]));
    return { format_id: format?.id ?? "", sections: (format?.sections ?? []).map((s) => ({ key: s.key, heading: s.heading, lines: lines(given.get(s.key)?.lines, 80, 2000) })) };
  },
  isEmptyNote: (note) => !note || !Array.isArray(note.sections) || note.sections.every((s) => !s.lines?.length),
  normaliseMemory(raw, previous) {
    const m = isObject(raw) ? raw : {};
    const out = {
      summary: line(m.summary), history: lines(m.history, 8, 240), social: lines(m.social, 8, 240), goals: lines(m.goals, 8, 240), precautions: lines(m.precautions, 24, 240),
      progress: (Array.isArray(m.progress) ? m.progress : []).filter((p) => isObject(p) && line(p.note, 300)).map((p) => ({ date: isDate(p.date) ? p.date : "", note: line(p.note, 300) })),
    };
    if (previous) out.progress = [...(previous.progress ?? []), ...out.progress];
    out.progress = out.progress.slice(-10);
    return out;
  },
  normalisePlan(raw, previous = null) {
    const p = isObject(raw) ? raw : {};
    const view = isObject(p.patient_view) ? p.patient_view : {};
    const reserved = (list) => new Set((Array.isArray(list) ? list : []).map((x) => x?.id).filter(Boolean));
    const withIds = (items, prefix, keep, build, taken) => {
      const rows = (Array.isArray(items) ? items : []).filter((x) => isObject(x) && keep(x)).slice(0, 30);
      const used = new Set();
      const ids = rows.map((r) => {
        const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(r.id ?? "") && !used.has(r.id) ? r.id : "";
        if (id) used.add(id);
        return id;
      });
      const all = new Set([...used, ...taken]);
      const next = () => {
        let n = 1;
        while (all.has(`${prefix}${n}`)) n++;
        all.add(`${prefix}${n}`);
        return `${prefix}${n}`;
      };
      return rows.map((r, i) => build(r, ids[i] || next()));
    };
    const phases = withIds(p.phases, "p", (x) => line(x.name), (x, id) => ({ id, name: line(x.name, 100), weeks: line(x.weeks, 30), focus: line(x.focus, 400), treatments: lines(x.treatments, 12, 400), progress_when: lines(x.progress_when, 12, 400) }), reserved(previous?.phases));
    return {
      diagnosis: line(p.diagnosis, 300),
      goals: withIds(p.goals, "g", (x) => line(x.text), (x, id) => ({ id, text: line(x.text, 300), measure: line(x.measure, 240), target_weeks: wholeOrNull(x.target_weeks), status: ["active", "met", "dropped"].includes(x.status) ? x.status : "active" }), reserved(previous?.goals)),
      phases,
      current_phase: phases.some((ph) => ph.id === p.current_phase) ? p.current_phase : (phases[0]?.id ?? ""),
      frequency: line(p.frequency, 200),
      exit_criteria: lines(p.exit_criteria, 12, 400),
      exercises: withIds(p.exercises, "e", (x) => line(x.name), (x, id) => ({
        id, name: line(x.name, 120), sets: wholeOrNull(x.sets), reps: line(x.reps, 40), hold_seconds: wholeOrNull(x.hold_seconds), frequency: line(x.frequency, 120),
        instructions: lines(x.instructions, 12, 400), cautions: line(x.cautions, 400), video_id: typeof x.video_id === "string" && x.video_id ? x.video_id : null,
      }), reserved(previous?.exercises)),
      patient_view: { headline: line(view.headline, 240), what_is_going_on: line(view.what_is_going_on, 1200), what_we_are_doing: lines(view.what_we_are_doing, 12, 400), what_you_do: lines(view.what_you_do, 12, 400), dos: lines(view.dos, 12, 400), donts: lines(view.donts, 12, 400), contact_us_if: lines(view.contact_us_if, 12, 400) },
      needs_review: lines(p.needs_review, 30, 400),
    };
  },
  fakeTranscript: (seq) => ["How has the knee been since the last session? Better on the stairs, but it still aches after a long walk.", "Knee flexion is 120 degrees today, up from 110. Extension is full.", "Keep the sit to stands going, three sets of ten, twice a day, and come back in two weeks."][Math.abs(Math.trunc(Number(seq) || 0)) % 3],
  fakeNote: ({ format }) => ({
    note: { format_id: format.id, sections: format.sections.map((s) => ({ key: s.key, heading: s.heading, lines: [`Canned line for "${s.heading}". [?]`] })) },
    needs_review: ["This is canned text from the mock's stand-in. Check everything."],
    visit_summary: "We checked your knee, which is bending further than last time, and adjusted your exercises.",
  }),
  fakePlan: () => ({
    diagnosis: "", goals: [{ id: "g1", text: "Walk for 30 minutes without stopping", measure: "", target_weeks: null, status: "active" }],
    phases: [{ id: "p1", name: "Settle pain and swelling", weeks: "", focus: "Get the knee bending freely.", treatments: [], progress_when: [] }, { id: "p2", name: "Build strength", weeks: "", focus: "Strengthen the thigh.", treatments: [], progress_when: [] }],
    current_phase: "p1", frequency: "Every 2 weeks", exit_criteria: [],
    exercises: [{ id: "e1", name: "Sit to stand", sets: 3, reps: "10", hold_seconds: null, frequency: "Twice a day", instructions: ["Sit towards the front of a firm chair.", "Stand up without using your hands.", "Sit back down slowly."], cautions: "Stop if you feel sharp pain in the knee.", video_id: null }],
    patient_view: { headline: "Your knee is moving better and getting stronger.", what_is_going_on: "Your knee is sore on stairs because the thigh muscles are weak.", what_we_are_doing: ["Hands-on treatment", "Building up your exercises"], what_you_do: ["Sit to stand: 3 sets of 10, twice a day"], contact_us_if: ["Your knee becomes hot or very swollen"] },
    needs_review: [],
  }),
  fakeExercise: ({ name }) => ({ id: "e1", name, sets: 3, reps: "10", hold_seconds: null, frequency: "Twice a day", instructions: ["Move slowly and with control through the movement.", "Return slowly to the start, then repeat."], cautions: "Stop if you feel sharp pain or pins and needles.", video_id: null }),
  fakeDocument: ({ type, instructions, patient, practitioner_name, clinic_name, date }) => ({
    title: { referral_letter: "Referral letter", imaging_request: "Imaging request", surgeon_letter: "Letter to surgeon", gp_letter: "Letter to GP", progress_letter: "Progress update", work_capacity_letter: "Work capacity letter", insurer_report: "Report to insurer" }[type] ?? "Letter",
    body: [date, "Dear colleague,", `Re: ${patient.name}`, `I am writing about ${patient.name}, who is attending ${clinic_name} for physiotherapy.`, instructions ? `As requested: ${instructions}` : "", `Yours sincerely,\n${practitioner_name}\nPhysiotherapist\n${clinic_name}`].filter(Boolean).join("\n\n"),
  }),
  fakeAssist: () => ({ questions: ["Any pins and needles or numbness?", "Does the knee give way or lock?"], gaps: ["Plan not covered yet"], goals: [] }),
  fakeDaySummary: ({ sessions }) => ({
    headline: `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} today, ${sessions.filter((s) => s.status !== "signed").length} still to sign.`,
    sessions: sessions.map((s) => ({ patient_name: s.patient_name, one_line: s.note ? "Note written." : "No note written yet." })),
    outstanding: sessions.filter((s) => s.status !== "signed").map((s) => `${s.patient_name}: sign the note`),
  }),
  fakeMemory: ({ memory, date }) => ({ ...(memory ?? {}), summary: memory?.summary || "Knee pain easing on a home strengthening programme.", progress: [{ date, note: "Pain easing, knee bend improving. Home programme progressed." }] }),
};

/** The real export when there is one and it works, otherwise the stand-in. Which one answered is kept for /__state. */
const USED = {};
function real(module, name) {
  const fn = module?.[name];
  return (...args) => {
    if (typeof fn === "function") {
      try {
        USED[name] = "real";
        return fn(...args);
      } catch (err) {
        if (err?.status) throw new HttpError(err.status, err.code ?? "bad_request", err.message); // a validation answer, not a failure
        if (SOURCES.problems.length < 20) SOURCES.problems.push(`${name}() threw: ${String(err?.message ?? err).slice(0, 160)}`);
      }
    }
    USED[name] = "stand-in";
    return standin[name](...args);
  };
}

const validateSections = real(realFormats, "validateSections");
const normaliseNote = real(realPrompts, "normaliseNote");
const isEmptyNote = real(realPrompts, "isEmptyNote");
const normaliseMemory = real(realPrompts, "normaliseMemory");
const normalisePlan = real(realPrompts, "normalisePlan");
const fake = Object.fromEntries(["fakeTranscript", "fakeNote", "fakePlan", "fakeExercise", "fakeDocument", "fakeAssist", "fakeDaySummary", "fakeMemory"].map((n) => [n, real(realFake, n)]));
const FAKE_MODEL = typeof realFake?.FAKE_MODEL === "string" ? realFake.FAKE_MODEL : "fake";

const isEmptyPlan = (plan) => !isObject(plan) || Object.keys(plan).length === 0;
function exerciseIds(plan) {
  const ids = new Set();
  for (const e of Array.isArray(plan?.exercises) ? plan.exercises : []) if (e && typeof e.id === "string" && e.id) ids.add(e.id);
  return ids;
}

// ---------------------------------------------------------------- the server

function newState() {
  return {
    clinics: new Map(), practitioners: new Map(), tokens: new Map(), refreshTokens: new Map(), formats: new Map(),
    patients: new Map(), sessions: new Map(), plans: new Map(), documents: new Map(), videos: new Map(),
    progress: new Map(), usage: new Map(), daySummaries: new Map(), audit: [], feedback: [], closures: [],
    visits: new Map(), invites: new Map(), files: new Map(), resets: new Map(), outcomes: new Map(),
    googleNext: null,          // { email, name }: the Google account the next visit to /__auth/authorize signs in as
    googleCodes: new Map(),    // one-time codes handed back from the stand-in for Google
    calls: [],                 // the last 500 requests: { at, method, path, route, status, ms }
    callCounts: new Map(),     // "METHOD /pattern" -> how many times it was called
    chunks: [],                // the last 200 transcribe uploads, as inspected
    authAttempts: [],          // times of sign-ups and sign-ins, for the optional auth rate limit
    hooks: { latency: [], fail: [], drop: [] },
  };
}

/**
 * Start the mock.
 * @param {object} [options]
 * @param {number} [options.port] 0 (the default) picks a free port
 * @param {string|false} [options.staticDir] folder served for every non-API GET (default: the repository's public/); false serves none
 * @param {string[]} [options.faults] deliberate bugs to switch on (see FAULTS); default from PHYSIO_MOCK_FAULTS
 * @param {number} [options.failDelayMs] pause before a wrong code, password or admin token is refused (400, as the backend)
 * @param {number} [options.tokenTtlSeconds] lifetime of an access token (3600)
 * @param {{ audioSeconds?: number, generations?: number }|null} [options.caps] count usage and answer 429 `daily_limit` past these (off by default, as in fake mode)
 * @param {{ max: number, windowSeconds: number }|null} [options.authLimit] answer 429 to sign-ups and sign-ins beyond this rate (off by default)
 * @returns {Promise<{ url: string, apiBase: string, port: number, state: object, close: () => Promise<void> }>}
 */
export async function startMock(options = {}) {
  const config = {
    port: options.port ?? 0,
    host: options.host ?? "127.0.0.1",
    staticDir: options.staticDir === undefined ? DEFAULT_STATIC : options.staticDir ? resolve(options.staticDir) : null,
    inviteCode: options.inviteCode ?? MOCK_INVITE_CODE,
    selftestToken: options.selftestToken ?? MOCK_SELFTEST_TOKEN,
    failDelayMs: options.failDelayMs ?? 400,
    tokenTtlSeconds: options.tokenTtlSeconds ?? 3600,
    caps: options.caps ?? null,
    authLimit: options.authLimit ?? null,
    faults: new Set(options.faults ?? (process.env.PHYSIO_MOCK_FAULTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    inject: options.inject !== false,
  };
  for (const f of config.faults) if (!FAULTS.includes(f)) throw new Error(`Unknown fault "${f}". Known faults: ${FAULTS.join(", ")}.`);
  const fault = (name) => config.faults.has(name);
  const state = newState();
  const securityHeaders = await readSecurityHeaders();

  // ---- helpers over the state

  let auditSeq = 0;
  const audit = (who, action, entity, entityId, meta = null) => {
    state.audit.push({ id: ++auditSeq, at: nowIso(), clinic_id: who?.clinic_id ?? null, practitioner_id: who?.id ?? null, action, entity, entity_id: entityId ?? null, meta });
    if (state.audit.length > 2000) state.audit.splice(0, 1000);
  };

  /** A row of the caller's clinic, or 404. A row of another clinic looks exactly like one that does not exist. */
  const load = (map, what, clinicId, id) => {
    const row = isUuid(id) ? map.get(id.toLowerCase()) : null;
    if (!row || (row.clinic_id !== clinicId && !fault("tenancy"))) throw notFound(what);
    return row;
  };
  // As in the real backend: a therapist limited to their own patients gets 404 for anyone else's.
  const sees = (who, patient) => seesPatient({ id: who.id, role: who.role, clinic: { settings: state.clinics.get(who.clinic_id)?.settings ?? DEFAULT_SETTINGS } }, patient?.practitioner_id ?? null);
  const loadSeen = (map, what, who, id) => {
    const row = load(map, what, who.clinic_id, id);
    const patient = map === state.patients ? row : state.patients.get(row.patient_id);
    if (who.id && !sees(who, patient)) throw notFound(what);
    return row;
  };
  const loadPatient = (who, id) => loadSeen(state.patients, "patient", who, id);
  const loadSession = (who, id) => loadSeen(state.sessions, "session", who, id);
  const loadDocument = (who, id) => loadSeen(state.documents, "document", who, id);
  const loadVideo = (who, id) => loadSeen(state.videos, "video", who, id);
  const loadFormat = (who, id) => load(state.formats, "note format", who.clinic_id, id);
  const unsigned = (session) => {
    if (session.status === "signed" && !fault("signed")) throw alreadySigned();
    return session;
  };
  const touchPatient = (id) => {
    const p = state.patients.get(id);
    if (p) p.updated_at = nowIso();
  };

  // Usage is not counted in fake mode, and the mock is always in fake mode. `caps` turns
  // counting on, to stage what a practitioner of a paying clinic meets at the daily cap.
  const usageOf = (who) => {
    const key = `${who.id}|${utcDay()}`;
    if (!state.usage.has(key)) state.usage.set(key, { audio_seconds: 0, generations: 0 });
    return state.usage.get(key);
  };
  function countGeneration(who) {
    if (!config.caps) return;
    if (++usageOf(who).generations > (config.caps.generations ?? 400)) throw new HttpError(429, "daily_limit", "You have reached today's limit for drafting (400 a day). It resets at midnight.");
  }
  function countAudio(who, seconds) {
    if (!config.caps) return;
    const row = usageOf(who);
    if (row.audio_seconds >= (config.caps.audioSeconds ?? 8 * 3600)) throw new HttpError(429, "daily_limit", "You have reached today's limit for recorded audio (8 hours). It resets at midnight.");
    row.audio_seconds += seconds;
  }
  /** Supabase Auth allows about 30 sign-ups plus sign-ins per five minutes from the backend's address. */
  function authAttempt() {
    if (!config.authLimit) return;
    const since = Date.now() - config.authLimit.windowSeconds * 1000;
    state.authAttempts = state.authAttempts.filter((t) => t > since);
    if (state.authAttempts.length >= config.authLimit.max) {
      const wait = Math.max(1, Math.ceil((state.authAttempts[0] + config.authLimit.windowSeconds * 1000 - Date.now()) / 1000));
      throw new HttpError(429, "rate_limited", "Too many sign-in attempts. Wait a minute, then try again.", { "retry-after": String(wait) });
    }
    state.authAttempts.push(Date.now());
  }

  const formatShape = (row) => ({ id: row.id, name: row.name, builtin: false, sections: clone(row.sections) });
  /** A built-in id, or the id of one of this clinic's formats. Returns the snapshot stored on the session. */
  function resolveFormat(who, formatId) {
    const id = typeof formatId === "string" ? formatId.trim() : "";
    if (!id) throw bad("Choose a note format.");
    const builtin = BUILTIN_FORMATS.find((f) => f.id === id);
    if (builtin) return clone({ id: builtin.id, name: builtin.name, builtin: true, sections: builtin.sections });
    const row = isUuid(id) ? state.formats.get(id.toLowerCase()) : null;
    if (!row || (row.clinic_id !== who.clinic_id && !fault("tenancy"))) throw bad("That note format does not exist. Choose another.");
    return formatShape(row);
  }

  const practitionerAnswer = (p) => {
    const clinic = state.clinics.get(p.clinic_id);
    return { id: p.id, name: p.name, email: p.email, role: p.role, two_step: Boolean(p.two_step), google: Boolean(p.google), clinic: { id: clinic.id, name: clinic.name, join_code: p.role === "owner" ? clinic.join_code : null, settings: clinic.settings } };
  };
  /** `full` is false for the session the password step gives someone with two-step sign-in: it opens nothing until the code is given. */
  function newTokens(practitioner, full = !practitioner.two_step) {
    const access = `mock-at-${randomToken()}`;
    const refresh = `mock-rt-${randomToken()}`;
    const expires_at = Math.floor(Date.now() / 1000) + config.tokenTtlSeconds;
    state.tokens.set(access, { practitioner_id: practitioner.id, expires_at, full });
    (state.refreshFull ??= new Map()).set(refresh, full);
    state.refreshTokens.set(refresh, practitioner.id);
    return { access_token: access, refresh_token: refresh, expires_at };
  }
  function createClinic(name, isTest) {
    const clinic = { id: randomUUID(), name, join_code: joinCode(), is_test: isTest, created_at: nowIso(), settings: { ...DEFAULT_SETTINGS } };
    state.clinics.set(clinic.id, clinic);
    return clinic;
  }
  function createAccount({ name, email, password, clinic, role }) {
    const p = { id: randomUUID(), clinic_id: clinic.id, email, name, role, password, created_at: nowIso(), suspended_at: null, two_step: false, factor: null, google: false, last_login_at: nowIso() };
    state.practitioners.set(p.id, p);
    return p;
  }
  function removeSession(id) {
    state.sessions.delete(id);
    for (const d of state.documents.values()) if (d.session_id === id) d.session_id = null;
  }
  function removePatient(id) {
    state.patients.delete(id);
    state.plans.delete(id);
    for (const s of [...state.sessions.values()]) if (s.patient_id === id) removeSession(s.id);
    for (const d of [...state.documents.values()]) if (d.patient_id === id) state.documents.delete(d.id);
    for (const v of [...state.videos.values()]) if (v.patient_id === id) state.videos.delete(v.id);
    for (const [k, p] of [...state.progress]) if (p.patient_id === id) state.progress.delete(k);
    for (const v of [...state.visits.values()]) if (v.patient_id === id) state.visits.delete(v.id);
    for (const f of [...state.files.values()]) if (f.patient_id === id) state.files.delete(f.id);
    for (const o of [...state.outcomes.values()]) if (o.patient_id === id) state.outcomes.delete(o.id);
  }
  function removeClinic(id) {
    for (const p of [...state.patients.values()]) if (p.clinic_id === id) removePatient(p.id);
    for (const f of [...state.formats.values()]) if (f.clinic_id === id) state.formats.delete(f.id);
    for (const i of [...state.invites.values()]) if (i.clinic_id === id) state.invites.delete(i.id);
    for (const [k, r] of [...state.resets]) if (r.clinic_id === id) state.resets.delete(k);
    for (const p of [...state.practitioners.values()]) {
      if (p.clinic_id !== id) continue;
      state.practitioners.delete(p.id);
      for (const [t, v] of [...state.tokens]) if (v.practitioner_id === p.id) state.tokens.delete(t);
      for (const [t, v] of [...state.refreshTokens]) if (v === p.id) state.refreshTokens.delete(t);
      for (const k of [...state.usage.keys()]) if (k.startsWith(p.id)) state.usage.delete(k);
      for (const k of [...state.daySummaries.keys()]) if (k.startsWith(p.id)) state.daySummaries.delete(k);
    }
    state.clinics.delete(id);
  }

  // ---- answer shapes (the same keys as index.ts)

  const patientShape = (p) => ({
    id: p.id, name: p.name, dob: p.dob, sex: p.sex, phone: p.phone, email: p.email, condition: p.condition,
    memory: normaliseMemory(p.memory), share_token: p.share_token, share_expires_at: p.share_token ? p.share_expires_at ?? null : null,
    practitioner_id: p.practitioner_id ?? null, archived: Boolean(p.archived_at), sample: Boolean(p.is_sample), created_at: p.created_at,
  });
  /** What the front desk gets back: who the patient is and how to reach them, nothing clinical. */
  const contactShape = (p) => ({ id: p.id, name: p.name, dob: p.dob ?? null, sex: p.sex ?? null, phone: p.phone ?? null, email: p.email ?? null, practitioner_id: p.practitioner_id ?? null });
  const settingsOf = (who) => state.clinics.get(who.clinic_id)?.settings ?? DEFAULT_SETTINGS;
  /** Someone who can be a patient's therapist: an owner or therapist of this clinic whose access is on. */
  const requireTherapist = (clinicId, id) => {
    const t = isUuid(id) ? state.practitioners.get(id.toLowerCase()) : null;
    if (!t || t.clinic_id !== clinicId || t.suspended_at || t.role === "front_desk") throw bad("Choose a therapist who works at this clinic.");
    return t;
  };
  const endSessions = (practitionerId) => {
    for (const [t, v] of [...state.tokens]) if (v.practitioner_id === practitionerId) state.tokens.delete(t);
    for (const [t, v] of [...state.refreshTokens]) if (v === practitionerId) state.refreshTokens.delete(t);
  };
  function ageOf(dob) {
    if (!isDate(dob)) return null;
    const born = new Date(`${dob}T00:00:00Z`);
    const now = new Date();
    let years = now.getUTCFullYear() - born.getUTCFullYear();
    if (now.getUTCMonth() < born.getUTCMonth() || (now.getUTCMonth() === born.getUTCMonth() && now.getUTCDate() < born.getUTCDate())) years--;
    return years >= 0 && years < 130 ? String(years) : null;
  }
  const briefOf = (p) => ({ name: p.name, age: ageOf(p.dob), sex: p.sex, condition: p.condition, memory: normaliseMemory(p.memory) });
  const sessionsOf = (patientId) => [...state.sessions.values()].filter((s) => s.patient_id === patientId);
  const newestFirst = (a, b) => b.session_date.localeCompare(a.session_date) || b.created_at.localeCompare(a.created_at);
  const oldestCreated = (a, b) => a.created_at.localeCompare(b.created_at);

  const summaryShape = (s) => ({
    id: s.id, patient: { id: s.patient_id, name: state.patients.get(s.patient_id)?.name ?? "" }, mode: s.mode, format_id: s.format_id,
    format_name: typeof s.format?.name === "string" ? s.format.name : "", status: s.status, session_date: s.session_date,
    duration_seconds: Number(s.duration_seconds ?? 0), needs_review_count: s.needs_review.length, visit_summary: s.visit_summary ?? "", created_at: s.created_at,
  });
  const segmentsOf = (s) => [...s.segments.values()].sort((a, b) => a.seq - b.seq);
  const transcriptOf = (s) => segmentsOf(s).map((g) => String(g.text ?? "").trim()).filter(Boolean).join("\n");
  const sessionAnswer = (s) => ({
    ...summaryShape(s),
    practitioner: { id: s.practitioner_id, name: state.practitioners.get(s.practitioner_id)?.name ?? "" },
    format: clone(s.format), consent: clone(s.consent),
    segments: segmentsOf(s).map((g) => ({ seq: g.seq, start_ms: g.start_ms, dur_ms: g.dur_ms, text: g.text ?? "" })),
    note: clone(s.note), needs_review: [...s.needs_review], assistant: clone(s.assistant),
    llm_provider: s.llm_provider ?? "", llm_model: s.llm_model ?? "", stt_provider: s.stt_provider ?? "", signed_at: s.signed_at,
  });
  const notedSessions = (patientId, limit) => sessionsOf(patientId).filter((s) => isObject(s.note)).sort(newestFirst).slice(0, limit).reverse();

  const planRow = (patient) => state.plans.get(patient.id) ?? null;
  const planAnswer = (row) => ({
    plan: row && !isEmptyPlan(row.plan) ? clone(row.plan) : null,
    published: row?.published === true,
    published_at: row?.published === true ? (row.published_at ?? null) : null,
    // Not in SPEC section 4; the backend adds it so the plan screen can spot an unpublished edit.
    plan_updated_at: row && !isEmptyPlan(row.plan) ? (row.updated_at ?? null) : null,
  });
  function savePlan(patient, plan, who) {
    // Only the draft is written, so what is published stays exactly as it was.
    // An exercise new to the saved plan never takes an id this patient used before
    // (published plan, videos, progress), so old videos and ticks cannot reappear under it.
    const before = planRow(patient);
    const kept = exerciseIds(before?.plan);
    const used = exerciseIds(before?.published_plan);
    for (const v of state.videos.values()) if (v.patient_id === patient.id) used.add(v.exercise_id);
    for (const g of state.progress.values()) if (g.patient_id === patient.id) used.add(g.exercise_id);
    const taken = new Set([...used, ...(plan.exercises ?? []).map((e) => e.id)]);
    for (const e of plan.exercises ?? []) {
      if (kept.has(e.id) || !used.has(e.id)) continue;
      let fresh = "";
      while (!fresh || taken.has(fresh)) fresh = `e${randomBytes(4).toString("hex")}`;
      taken.add(fresh);
      Object.assign(e, { id: fresh, video_id: null });
    }
    for (const e of plan.exercises ?? []) if (e.video_id && state.videos.get(e.video_id)?.patient_id !== patient.id) e.video_id = null;
    const row = planRow(patient) ?? { patient_id: patient.id, clinic_id: patient.clinic_id, plan: {}, published: false, published_plan: null, published_at: null };
    Object.assign(row, { plan, updated_by: who.id, updated_at: nowIso() });
    state.plans.set(patient.id, row);
    return row;
  }
  /** The plan the practitioner published, or null. Nothing else about the patient may reach the portal. */
  function publishedPlan(patient) {
    const row = planRow(patient);
    if (!row || row.published !== true) return null;
    const plan = fault("publish") ? row.plan : row.published_plan; // the fault shows the working draft
    return isEmptyPlan(plan) ? null : plan;
  }

  const videoUrl = (v, origin) => `${origin}/__storage/video/${v.id}?token=${v.play_token}`;
  const videoShape = (v, origin) => ({ id: v.id, exercise_id: v.exercise_id, title: v.title ?? "", uploaded_by: v.uploaded_by, url: videoUrl(v, origin), created_at: v.created_at });
  const readyVideos = (patientId) => [...state.videos.values()].filter((v) => v.patient_id === patientId && v.status === "ready").sort(oldestCreated);
  const progressSince = (patientId, from) => [...state.progress.values()].filter((g) => g.patient_id === patientId && g.day >= from).sort((a, b) => b.day.localeCompare(a.day) || a.exercise_id.localeCompare(b.exercise_id));
  const documentShape = (d) => ({
    id: d.id, patient_id: d.patient_id, patient: { id: d.patient_id, name: state.patients.get(d.patient_id)?.name ?? "" }, session_id: d.session_id ?? null,
    type: d.type, title: d.title ?? "", body: d.body ?? "", created_at: d.created_at, updated_at: d.updated_at,
  });

  function patientFields(body, creating) {
    const out = {};
    if (creating || body.name !== undefined) out.name = reqText(body, "name", 120, "The patient's name");
    if (body.dob !== undefined) {
      if (body.dob === null || body.dob === "") out.dob = null;
      else if (!isDate(body.dob) || body.dob < "1900-01-01" || body.dob > dayOffset(1)) throw bad("Enter the date of birth as YYYY-MM-DD.");
      else out.dob = body.dob;
    }
    const sex = optText(body, "sex", 30, "Sex");
    if (sex !== undefined) out.sex = sex;
    const phone = optText(body, "phone", 40, "The phone number");
    if (phone !== undefined) out.phone = phone;
    const email = optText(body, "email", 254, "The email address");
    if (email !== undefined) {
      if (email !== null && !EMAIL_RE.test(email)) throw bad("Enter a valid email address for the patient, or leave it empty.");
      out.email = email === null ? null : email.toLowerCase();
    }
    const condition = optText(body, "condition", 300, "The condition");
    if (condition !== undefined) out.condition = condition;
    return out;
  }

  /** Shared by the practitioner route and the portal route. `allowed` is the set of exercise ids a video may attach to. */
  function createVideoSlot(patient, body, by, allowed, origin) {
    const exerciseId = reqText(body, "exercise_id", 80, "The exercise");
    if (!allowed.has(exerciseId)) throw bad(by === "patient" ? "That exercise is not in your programme." : "That exercise is not in the saved plan. Save the plan, then add the video.");
    const title = optText(body, "title", 120, "The title") ?? "";
    const contentType = typeof body.content_type === "string" ? body.content_type.trim().toLowerCase().split(";")[0].trim() : "";
    const ext = VIDEO_EXTENSIONS[contentType];
    if (!ext) throw bad("Videos must be MP4, MOV or WebM files.");
    const size = Number(body.size_bytes);
    if (!Number.isInteger(size) || size < 1) throw bad("size_bytes must be the size of the file in bytes.");
    if (size > MAX_VIDEO_BYTES) throw new HttpError(413, "too_large", "That video is larger than 40 MB. Film a shorter clip, or lower the camera quality, and try again.");
    const existing = [...state.videos.values()].filter((v) => v.patient_id === patient.id);
    if (existing.length >= MAX_VIDEOS_PER_PATIENT) throw new HttpError(409, "video_limit", `There are already ${MAX_VIDEOS_PER_PATIENT} videos for this programme. Delete one to add another.`);
    if (by === "patient" && existing.filter((v) => v.uploaded_by === "patient").length >= MAX_PORTAL_VIDEOS) {
      throw new HttpError(409, "video_limit", `You have already sent ${MAX_PORTAL_VIDEOS} videos. Ask your physiotherapist to remove one first.`);
    }
    const id = randomUUID();
    const v = {
      id, clinic_id: patient.clinic_id, patient_id: patient.id, exercise_id: exerciseId, title, content_type: contentType, size_bytes: size,
      storage_path: `${patient.clinic_id}/${patient.id}/${id}.${ext}`, uploaded_by: by, status: "pending", created_at: nowIso(),
      upload_token: randomToken(), play_token: randomToken(), uploaded: false, bytes: null,
    };
    state.videos.set(id, v);
    return { video: { id }, upload: { url: `${origin}/__storage/upload/${id}?token=${v.upload_token}` } };
  }
  /** Marks a video `ready` once its file has arrived. Safe to call twice. */
  function markVideoReady(v) {
    if (v.status === "ready") return v;
    if (!v.uploaded) throw bad("The video file has not arrived yet. Send the file to the upload address first.");
    v.status = "ready";
    return v;
  }

  async function portalPatient(token) {
    const missing = () => new HttpError(404, "link_not_found", "This link is no longer active. Ask your physiotherapist for a new one.");
    if (typeof token !== "string" || !SHARE_TOKEN_RE.test(token)) throw missing();
    const patient = [...state.patients.values()].find((p) => p.share_token && sameText(p.share_token, token));
    // A link past its end date answers exactly like one that never existed.
    if (!patient || (patient.share_expires_at && Date.parse(patient.share_expires_at) <= Date.now())) {
      await sleep(Math.min(250, config.failDelayMs));
      throw missing();
    }
    return patient;
  }

  // ---- routes

  const routes = [];
  const route = (method, pattern, auth, handler, extra = {}) => routes.push({ method, pattern, parts: pattern.split("/").filter(Boolean), auth, handler, key: `${method} ${pattern}`, ...extra });

  route("GET", "/health", "public", () => ({ ok: true, version: "mock", speech_provider: "sarvam", speech_ready: true, writing_provider: "anthropic", errors_last_hour: 0, mock: true }));

  // -- accounts (the same checks, in the same order, as auth.ts)

  /** Where a new person belongs: a personal invite, a clinic's join code, or the app's invite code for a new clinic. */
  async function placeNew(body, email, name) {
    const invite = typeof body.invite_code === "string" ? body.invite_code.trim().slice(0, 200) : "";
    const join = normaliseJoinCode(body.join_code);
    const personal = typeof body.invite_token === "string" ? body.invite_token.trim() : "";
    if (!invite && !join && !personal) throw bad("Enter an invite code to start a clinic, or a join code to join one.");
    if ([invite, join, personal].filter(Boolean).length > 1) throw bad("Enter an invite code or a join code, not both.");
    let clinic = null;
    let clinicName = "";
    let invited = null;
    if (personal) {
      invited = [...(state.invites ??= new Map()).values()].find((i) => i.token === personal) ?? null;
      const problem = invited ? inviteProblem(invited, email) : "used";
      if (problem === "email") throw new HttpError(403, "invite_email", "This invite was made for a different email address. Sign up with the address it was sent to.");
      if (problem) {
        await sleep(config.failDelayMs);
        throw new HttpError(403, "bad_invite", "This invite link no longer works. Ask the clinic owner for a new one.");
      }
      clinic = state.clinics.get(invited.clinic_id);
    } else if (join) {
      clinic = [...state.clinics.values()].find((cl) => sameText(cl.join_code, join)) ?? null;
      if (!clinic) {
        await sleep(config.failDelayMs); // slows down guessing
        throw new HttpError(403, "bad_join_code", "That join code is not correct. Ask your clinic owner for the current one.");
      }
      if (!clinic.settings.join_code_on) {
        await sleep(config.failDelayMs);
        throw new HttpError(403, "join_code_off", "This clinic does not use a join code. Ask the clinic owner for an invite link.");
      }
    } else {
      if (!sameText(invite, config.inviteCode)) {
        await sleep(config.failDelayMs);
        throw new HttpError(403, "bad_invite_code", "That invite code is not correct.");
      }
      clinicName = typeof body.clinic_name === "string" ? body.clinic_name.replace(/\s+/g, " ").trim() : "";
      if (clinicName.length > 120) throw bad("That clinic name is too long. Use 120 characters or fewer.");
      if (!clinicName) clinicName = `${name}'s clinic`.slice(0, 120);
    }
    return { clinic, clinicName, invited };
  }

  route("POST", "/auth/signup", "public", async (c) => {
    const body = c.json();
    const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
    if (!name) throw bad("Enter your name.");
    if (name.length > 120) throw bad("That name is too long. Use 120 characters or fewer.");
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw bad("Enter a valid email address.");
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 10) throw bad("Use a password of at least 10 characters.");
    if (password.length > 72) throw bad("Use a password of 72 characters or fewer.");
    const { clinic, clinicName, invited } = await placeNew(body, email, name);
    if ([...state.practitioners.values()].some((p) => p.email === email)) throw new HttpError(409, "email_taken", "An account with this email address already exists. Sign in instead.");
    authAttempt();
    const p = createAccount({ name, email, password, clinic: clinic ?? createClinic(clinicName, false), role: clinic ? (invited?.role ?? "member") : "owner" });
    if (invited) invited.used_at = nowIso();
    audit(p, "signup", "practitioner", p.id);
    return { session: newTokens(p), practitioner: practitionerAnswer(p) };
  });

  route("POST", "/auth/login", "public", async (c) => {
    const body = c.json();
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const wrong = new HttpError(401, "bad_login", "That email address and password do not match an account.");
    if (!email || email.length > 254 || !password || password.length > 200) {
      await sleep(config.failDelayMs);
      throw wrong;
    }
    authAttempt();
    const p = [...state.practitioners.values()].find((x) => x.email === email);
    // A person whose access is off is refused like a wrong password, as the real sign-in service does.
    if (!p || !sameText(p.password, password) || p.suspended_at) {
      await sleep(config.failDelayMs);
      throw wrong;
    }
    p.last_login_at = nowIso();
    audit(p, "login", "practitioner", p.id);
    if (p.two_step) return { session: newTokens(p, false), practitioner: practitionerAnswer(p), mfa_required: true };
    return { session: newTokens(p), practitioner: practitionerAnswer(p) };
  });

  // ---- Google sign-in. /__auth/authorize stands in for the sign-in service and Google together.

  const challengeOf = (verifier) => createHash("sha256").update(verifier).digest("base64url");
  /** Exchanges a one-time code and the browser's secret for the Google identity. A code works once, for five minutes. */
  const googleIdentity = async (body) => {
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const verifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";
    const held = state.googleCodes.get(code);
    state.googleCodes.delete(code);
    if (!held || Date.now() - held.at > 5 * 60_000 || !VERIFIER_RE.test(verifier) || challengeOf(verifier) !== held.challenge) {
      await sleep(config.failDelayMs);
      throw new HttpError(400, "google_failed", "The Google sign-in did not finish, or took too long. Start again.");
    }
    return held;
  };
  route("GET", "/auth/providers", "public", (c) => ({ google: config.google !== false, authorize_url: `${c.origin}/__auth/authorize` }));
  /** Makes the account of a person who came through Google, in a clinic that invited them or in a new one of their own. */
  const makeGooglePerson = (who, { invite = null, clinicName = "", name = "" } = {}) => {
    const shown = (String(name).replace(/\s+/g, " ").trim() || googleName({ email: who.email, user_metadata: { full_name: who.name } })).slice(0, 120);
    const clinic = invite ? state.clinics.get(invite.clinic_id) : createClinic((String(clinicName).replace(/\s+/g, " ").trim() || `${shown}'s clinic`).slice(0, 120), false);
    const p = createAccount({ name: shown, email: who.email, password: randomToken(24), clinic, role: invite ? invite.role : "owner" });
    p.google = true;
    if (invite) invite.used_at = nowIso();
    audit(p, "signup", "practitioner", p.id, { via: "google", invited: Boolean(invite) });
    return p;
  };
  /** An invite for this address that can still be used. */
  const usableInvite = async (invite, email) => {
    const problem = invite ? inviteProblem(invite, email) : "used";
    if (problem === "email") throw new HttpError(403, "invite_email", "This invite was made for a different email address. Choose the Google account for the address it was sent to.");
    if (problem) {
      await sleep(config.failDelayMs);
      throw new HttpError(403, "bad_invite", "This invite no longer works. Ask the clinic owner for a new one.");
    }
    return invite;
  };
  route("POST", "/auth/google", "public", async (c) => {
    const body = c.json();
    const who = await googleIdentity(body);
    let p = [...state.practitioners.values()].find((x) => x.email === who.email);
    if (p && !p.google) {
      throw new HttpError(403, "google_not_connected", "This email address already has an account with a password. Sign in with the password, then connect Google under Your profile.");
    }
    if (!p) {
      const token = typeof body.invite_token === "string" ? body.invite_token.trim() : "";
      if (!token) {
        // No invite link in hand: nothing is made until the person chooses, at /auth/google/finish.
        const access = `mock-google-${randomToken()}`;
        (state.googlePending ??= new Map()).set(access, who);
        const open = [...state.invites.values()].filter((i) => i.email === who.email && !i.used_at && Date.parse(i.expires_at) > Date.now()).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 3);
        return {
          new_person: true,
          session: { access_token: access, refresh_token: `mock-rt-${randomToken()}`, expires_at: Math.floor(Date.now() / 1000) + config.tokenTtlSeconds },
          email: who.email,
          name: googleName({ email: who.email, user_metadata: { full_name: who.name } }),
          invites: open.map((i) => ({ id: i.id, clinic_name: state.clinics.get(i.clinic_id)?.name ?? "", role: i.role })),
        };
      }
      p = makeGooglePerson(who, { invite: await usableInvite([...state.invites.values()].find((i) => i.token === token) ?? null, who.email) });
    }
    if (p.suspended_at) throw new HttpError(403, "suspended", "Your access to this clinic has been turned off. Ask the clinic owner.");
    p.last_login_at = nowIso();
    audit(p, "login", "practitioner", p.id, { via: "google" });
    if (p.two_step) return { session: newTokens(p, false), practitioner: practitionerAnswer(p), mfa_required: true };
    return { session: newTokens(p), practitioner: practitionerAnswer(p) };
  });
  route("POST", "/auth/google/finish", "public", async (c) => {
    const access = /^Bearer\s+(\S+)\s*$/i.exec(String(c.headers.authorization ?? ""))?.[1] ?? "";
    const who = state.googlePending?.get(access);
    if (!who) {
      // A signed-in person already has an account; anyone else has not come from Google.
      if (state.tokens.has(access)) throw new HttpError(409, "email_taken", "This address already has an account. Sign in instead.");
      throw new HttpError(401, "unauthorised", "Sign in to continue.");
    }
    if ([...state.practitioners.values()].some((x) => x.email === who.email)) throw new HttpError(409, "email_taken", "This address already has an account. Sign in instead.");
    const body = c.json();
    const inviteId = typeof body.invite_id === "string" ? body.invite_id.trim() : "";
    const p = makeGooglePerson(who, {
      invite: inviteId ? await usableInvite(state.invites.get(inviteId) ?? null, who.email) : null,
      clinicName: typeof body.clinic_name === "string" ? body.clinic_name : "",
      name: typeof body.name === "string" ? body.name : "",
    });
    state.googlePending.delete(access);
    // The session the person already holds becomes a working one.
    state.tokens.set(access, { practitioner_id: p.id, expires_at: Math.floor(Date.now() / 1000) + config.tokenTtlSeconds, full: true });
    return { practitioner: practitionerAnswer(p) };
  });
  route("POST", "/me/google", "user", async (c) => {
    const who = await googleIdentity(c.json());
    if (who.email !== c.who.email) throw new HttpError(409, "google_other_account", `That Google account is for a different email address. Choose the Google account for ${c.who.email}.`);
    c.who.google = true;
    audit(c.who, "google.connect", "practitioner", c.who.id);
    return { practitioner: practitionerAnswer(c.who) };
  });
  route("DELETE", "/me/google", "user", (c) => {
    c.who.google = false;
    audit(c.who, "google.disconnect", "practitioner", c.who.id);
    return { practitioner: practitionerAnswer(c.who) };
  });

  // ---- two-step sign-in and passwords

  const sixDigits = (v) => {
    const code = typeof v === "string" ? v.replace(/\s+/g, "") : "";
    if (!/^\d{6}$/.test(code)) throw bad("Enter the 6-digit code from your authenticator app.");
    return code;
  };
  /** A code is good for its 30 seconds (and the 30 either side), and only once. */
  const checkCode = (factor, code) => {
    const wrong = new HttpError(403, "bad_code", "That code is not right. Codes change every 30 seconds; enter the one showing now.");
    if (!factor) throw new HttpError(403, "bad_code", "That code could not be checked. Start again.");
    const step = Math.floor(Date.now() / 30_000);
    const hit = [step, step - 1, step + 1].find((n) => totp(factor.secret, n * 30_000) === code);
    if (hit === undefined || factor.used.has(hit)) throw wrong;
    factor.used.add(hit);
  };
  const newPassword = (v) => {
    const password = typeof v === "string" ? v : "";
    if (password.length < 10) throw bad("Use a password of at least 10 characters.");
    if (password.length > 72) throw bad("Use a password of 72 characters or fewer.");
    return password;
  };
  const base32 = (bytes) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const b of bytes) bits += b.toString(2).padStart(8, "0");
    return bits.match(/.{5}/g).map((five) => alphabet[parseInt(five, 2)]).join("");
  };

  route("POST", "/auth/mfa/verify", "half", (c) => {
    const code = sixDigits(c.json().code);
    if (!c.who.two_step || !c.who.factor) throw bad("Two-step sign-in is not set up for this account.");
    checkCode(c.who.factor, code);
    return { session: newTokens(c.who, true), practitioner: practitionerAnswer(c.who) };
  });
  route("POST", "/me/two-step", "user", (c) => {
    if (c.who.two_step) throw new HttpError(409, "already_on", "Two-step sign-in is already on.");
    c.who.factor = { id: randomUUID(), secret: base32(randomBytes(20)), used: new Set() };
    const uri = `otpauth://totp/AI%20Scribe%20Physio:${encodeURIComponent(c.who.email)}?secret=${c.who.factor.secret}&issuer=AI%20Scribe%20Physio`;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#fff"/><path d="M1 1h2v2H1zM5 1h2v2H5zM1 5h2v2H1zM4 4h1v1H4zM6 6h1v1H6z"/></svg>';
    return { factor_id: c.who.factor.id, secret: c.who.factor.secret, uri, qr: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg) };
  });
  route("POST", "/me/two-step/confirm", "user", (c) => {
    const body = c.json();
    const code = sixDigits(body.code);
    if (typeof body.factor_id !== "string" || !body.factor_id) throw bad("Start setting up two-step sign-in again.");
    checkCode(c.who.factor && c.who.factor.id === body.factor_id ? c.who.factor : null, code);
    c.who.two_step = true;
    // Sessions that have not given a code stop working, as with the real sign-in service.
    for (const v of state.tokens.values()) if (v.practitioner_id === c.who.id) v.full = false;
    audit(c.who, "two_step.on", "practitioner", c.who.id);
    return { session: newTokens(c.who, true), practitioner: practitionerAnswer(c.who) };
  });
  route("DELETE", "/me/two-step", "user", (c) => {
    c.who.two_step = false;
    c.who.factor = null;
    audit(c.who, "two_step.off", "practitioner", c.who.id);
    return { practitioner: practitionerAnswer(c.who) };
  });
  route("PATCH", "/me/password", "user", async (c) => {
    const body = c.json();
    const current = typeof body.current_password === "string" ? body.current_password : "";
    const password = newPassword(body.new_password);
    if (!current || !sameText(c.who.password, current)) {
      await sleep(config.failDelayMs);
      throw new HttpError(403, "bad_password", "Your current password is not correct.");
    }
    c.who.password = password;
    endSessions(c.who.id); // a new password ends every open session
    audit(c.who, "password.change", "practitioner", c.who.id);
    return { ok: true };
  });
  route("POST", "/auth/reset", "public", async (c) => {
    const body = c.json();
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const row = INVITE_TOKEN_RE.test(token) ? state.resets.get(token) : null;
    if (!row || row.used_at || !(Date.parse(row.expires_at) > Date.now())) {
      await sleep(config.failDelayMs);
      throw new HttpError(403, "bad_reset", "This link no longer works. Ask the clinic owner for a new one.");
    }
    const password = newPassword(body.password);
    const person = state.practitioners.get(row.practitioner_id);
    row.used_at = nowIso();
    if (person) {
      person.password = password;
      endSessions(person.id);
      audit(person, "password.reset", "practitioner", person.id);
    }
    return { ok: true };
  });

  route("POST", "/auth/refresh", "public", (c) => {
    const body = c.json();
    const given = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
    if (!given || given.length > 2000) throw bad("A refresh token is needed.");
    const p = state.practitioners.get(state.refreshTokens.get(given));
    if (!p) throw new HttpError(401, "unauthorised", "Your session has ended. Sign in again.");
    state.refreshTokens.delete(given); // a refresh token works once
    return { session: newTokens(p, state.refreshFull?.get(given) ?? !p.two_step) };
  });

  route("GET", "/me", "user", (c) => ({ practitioner: practitionerAnswer(c.who) }));
  route("PATCH", "/me", "user", (c) => {
    c.who.name = reqText(c.json(), "name", 120, "Your name");
    return { practitioner: practitionerAnswer(c.who) };
  });

  const clinicAnswer = (who) => ({
    clinic: practitionerAnswer(who).clinic,
    members: [...state.practitioners.values()].filter((p) => p.clinic_id === who.clinic_id).sort(oldestCreated).map((p) => ({
      id: p.id, name: p.name, email: p.email, role: p.role, suspended: Boolean(p.suspended_at), two_step: Boolean(p.two_step),
      // Only the owner sees how much work each person has and when they last signed in.
      ...(who.role === "owner"
        ? {
            last_login_at: p.last_login_at ?? null,
            patients: [...state.patients.values()].filter((x) => x.practitioner_id === p.id && !x.archived_at).length,
            to_sign: [...state.sessions.values()].filter((x) => x.practitioner_id === p.id && (x.status === "recorded" || x.status === "drafted")).length,
          }
        : {}),
    })),
  });
  route("GET", "/clinic", "user", (c) => clinicAnswer(c.who));
  const loadMember = (c) => {
    const member = isUuid(c.params.id) ? state.practitioners.get(c.params.id.toLowerCase()) : null;
    if (!member || member.clinic_id !== c.who.clinic_id) throw notFound("person");
    return member;
  };
  route("PATCH", "/clinic/members/:id", "owner", (c) => {
    const member = loadMember(c);
    const body = c.json();
    const patch = {};
    if (body.role !== undefined) {
      if (!["owner", "member", "front_desk"].includes(body.role)) throw bad("The role must be owner, member or front_desk.");
      if (body.role !== member.role) patch.role = body.role;
    }
    if (body.suspended !== undefined) {
      if (typeof body.suspended !== "boolean") throw bad("suspended must be true or false.");
      if (body.suspended !== Boolean(member.suspended_at)) patch.suspended_at = body.suspended ? nowIso() : null;
    }
    if (!Object.keys(patch).length) return clinicAnswer(c.who);
    if (member.id === c.who.id) throw new HttpError(409, "own_access", "You cannot change your own role or turn off your own access. Ask another owner to do it.");
    if (patch.role === "front_desk" && [...state.patients.values()].some((x) => x.practitioner_id === member.id)) {
      throw new HttpError(409, "has_patients", "This person still has patients. Hand them to another therapist first.");
    }
    Object.assign(member, patch);
    audit(c.who, "member.update", "practitioner", member.id, { ...(patch.role ? { role: patch.role } : {}), ...("suspended_at" in patch ? { suspended: Boolean(patch.suspended_at) } : {}) });
    return clinicAnswer(c.who);
  });
  route("POST", "/clinic/members/:id/handover", "owner", (c) => {
    const member = loadMember(c);
    const to = requireTherapist(c.who.clinic_id, c.json().to);
    if (to.id === member.id) throw bad("Choose a different therapist to hand the patients to.");
    let moved = 0;
    for (const x of state.patients.values()) {
      if (x.practitioner_id !== member.id) continue;
      x.practitioner_id = to.id;
      moved++;
    }
    for (const v of state.visits.values()) if (v.practitioner_id === member.id && v.status === "booked" && Date.parse(v.starts_at) > Date.now()) v.practitioner_id = to.id;
    audit(c.who, "member.handover", "practitioner", member.id, { to: to.id, patients: moved });
    return { moved };
  });
  route("POST", "/clinic/members/:id/reset", "owner", (c) => {
    const member = loadMember(c);
    if (member.id === c.who.id) throw bad("To change your own password, use Your profile.");
    for (const [k, r] of [...state.resets]) if (r.practitioner_id === member.id && !r.used_at) state.resets.delete(k); // only the newest link works
    const token = randomToken(24);
    const expires = new Date(Date.now() + RESET_MINUTES * 60_000).toISOString();
    state.resets.set(token, { clinic_id: c.who.clinic_id, practitioner_id: member.id, expires_at: expires, used_at: null });
    audit(c.who, "member.reset_link", "practitioner", member.id);
    return { token, expires_at: expires };
  });
  route("POST", "/clinic/members/:id/two-step-off", "owner", (c) => {
    const member = loadMember(c);
    member.two_step = false;
    member.factor = null;
    audit(c.who, "two_step.off", "practitioner", member.id);
    return { ok: true };
  });
  route("PATCH", "/clinic", "owner", (c) => {
    const body = c.json();
    if (body.name !== undefined || body.settings === undefined) c.clinic.name = reqText(body, "name", 120, "The clinic name");
    if (body.settings !== undefined) {
      let change;
      try {
        change = settingsChange(body.settings);
      } catch (err) {
        throw bad(err.message);
      }
      // The owner cannot lock the clinic behind a step they have not taken themselves.
      if (change.require_two_step === true && !c.who.two_step) throw new HttpError(409, "two_step_first", "Set up two-step sign-in for yourself first. Then you can require it of everyone.");
      c.clinic.settings = { ...c.clinic.settings, ...change };
      audit(c.who, "clinic.settings", "clinic", c.clinic.id, { changed: Object.keys(change) });
    }
    return { clinic: practitionerAnswer(c.who).clinic };
  });

  // ---- organisation and schedule: the same rules as the real backend, over the in-memory state.
  const visitShape = (v) => ({
    id: v.id, starts_at: v.starts_at, minutes: v.minutes, kind: v.kind, note: v.note ?? null, status: v.status,
    state: visitState(v.status, v.session_id ? state.sessions.get(v.session_id)?.status ?? null : null),
    patient: { id: v.patient_id, name: state.patients.get(v.patient_id)?.name ?? "" },
    practitioner: { id: v.practitioner_id, name: state.practitioners.get(v.practitioner_id)?.name ?? "" },
    session_id: v.session_id ?? null,
  });
  /** `who` is a person's id, or "all" for the whole clinic. */
  const visitsBetween = (clinicId, from, to, who) =>
    [...state.visits.values()]
      .filter((v) => v.clinic_id === clinicId && v.starts_at >= from && v.starts_at < to && (who === "all" || v.practitioner_id === who))
      .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const checked = (fn) => {
    try {
      return fn();
    } catch (err) {
      throw bad(err.message);
    }
  };
  /** Whose diary a request is for: a therapist's own, or anyone's ("all" for everyone) for the owner and the front desk. */
  const diaryOf = (who, asked) => {
    if (who.role === "member") {
      if (asked && asked !== who.id) throw new HttpError(403, "forbidden", "A therapist sees only their own diary.");
      return who.id;
    }
    if (!asked) return who.role === "front_desk" ? "all" : who.id;
    if (asked !== "all" && !isUuid(asked)) throw bad("Choose whose diary to show.");
    return asked;
  };
  const refuseClash = (clinicId, therapistId, startsAt, minutes, except) => {
    const start = Date.parse(startsAt);
    const clash = [...state.visits.values()].some(
      (v) => v.clinic_id === clinicId && v.practitioner_id === therapistId && v.id !== except && v.status === "booked" && overlaps(start, minutes, Date.parse(v.starts_at), Number(v.minutes)),
    );
    if (clash) throw new HttpError(409, "slot_taken", "That therapist already has a visit at that time.");
  };
  const inviteShape = (i) => ({ id: i.id, email: i.email, role: i.role, created_at: i.created_at, expires_at: i.expires_at });
  const openInvites = (c) => [...state.invites.values()].filter((i) => i.clinic_id === c.who.clinic_id && !i.used_at && Date.parse(i.expires_at) > Date.now());
  route("GET", "/clinic/invites", "owner", (c) => ({ invites: openInvites(c).map(inviteShape) }));
  route("POST", "/clinic/invites", "owner", (c) => {
    const body = c.json();
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || !EMAIL_RE.test(email)) throw bad("Enter the email address of the person to invite.");
    const role = body.role === undefined ? "member" : body.role;
    if (!["owner", "member", "front_desk"].includes(role)) throw bad("The role must be owner, member or front_desk.");
    if ([...state.practitioners.values()].some((p) => p.email === email)) throw new HttpError(409, "email_taken", "Someone with this email address already has an account.");
    for (const i of openInvites(c)) if (i.email === email) state.invites.delete(i.id);
    const invite = { id: randomUUID(), clinic_id: c.who.clinic_id, email, role, token: randomToken(24), created_at: nowIso(), expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(), used_at: null };
    state.invites.set(invite.id, invite);
    audit(c.who, "invite.create", "invite", invite.id);
    return { invite: inviteShape(invite), token: invite.token };
  });
  route("DELETE", "/clinic/invites/:id", "owner", (c) => {
    const invite = state.invites.get(c.params.id);
    if (!invite || invite.clinic_id !== c.who.clinic_id) throw notFound("invite");
    state.invites.delete(invite.id);
    return { ok: true };
  });
  route("GET", "/clinic/activity", "owner", (c) => {
    const before = Number(c.query.get("before")) || null;
    const rows = state.audit.filter((a) => a.clinic_id === c.who.clinic_id && (!before || a.id < before)).sort((a, b) => b.id - a.id).slice(0, 50);
    const person = (id) => state.practitioners.get(id)?.name ?? null;
    return {
      entries: rows.map((r) => ({
        id: r.id, at: r.at, who: person(r.practitioner_id), action: r.action, entity: r.entity ?? null,
        subject: r.entity === "patient" ? state.patients.get(r.entity_id)?.name ?? null : r.entity === "practitioner" ? person(r.entity_id) : null,
        meta: r.meta ?? null,
      })),
      next_before: rows.length === 50 ? rows[rows.length - 1].id : null,
    };
  });
  route("GET", "/appointments", "user", (c) => {
    const { from, to } = checked(() => visitRange(c.url.searchParams.get("from"), c.url.searchParams.get("to")));
    return { visits: visitsBetween(c.who.clinic_id, from, to, diaryOf(c.who, c.url.searchParams.get("practitioner"))).map(visitShape) };
  });
  route("POST", "/appointments", "user", (c) => {
    const fields = checked(() => visitFields(c.json(), true));
    let therapistId = fields.practitioner_id;
    if (c.who.role === "member") {
      if (therapistId && therapistId !== c.who.id) throw new HttpError(403, "forbidden", "A therapist books visits in their own diary.");
      therapistId = c.who.id;
    } else if (!therapistId) {
      if (c.who.role === "front_desk") throw bad("Choose the therapist for this visit.");
      therapistId = c.who.id;
    }
    requireTherapist(c.who.clinic_id, therapistId);
    // The front desk books for any patient; a therapist only for a patient they may open.
    const patient = c.who.role === "front_desk" ? load(state.patients, "patient", c.who.clinic_id, fields.patient_id) : loadPatient(c.who, fields.patient_id);
    refuseClash(c.who.clinic_id, therapistId, fields.starts_at, fields.minutes);
    const visit = { id: randomUUID(), clinic_id: c.who.clinic_id, kind: "follow_up", note: null, status: "booked", session_id: null, ...fields, practitioner_id: therapistId };
    state.visits.set(visit.id, visit);
    if (!patient.practitioner_id) patient.practitioner_id = therapistId; // a patient nobody looks after yet becomes this therapist's
    audit(c.who, "visit.create", "patient", patient.id, { visit: visit.id });
    return { visit: visitShape(visit) };
  });
  /** A visit a therapist may not see answers as if it did not exist. */
  const loadVisit = (c) => {
    const visit = state.visits.get(c.params.id);
    if (!visit || visit.clinic_id !== c.who.clinic_id || (c.who.role === "member" && visit.practitioner_id !== c.who.id)) throw notFound("visit");
    return visit;
  };
  route("PATCH", "/appointments/:id", "user", (c) => {
    const visit = loadVisit(c);
    const patch = checked(() => visitFields(c.json(), false));
    if (patch.practitioner_id !== undefined && patch.practitioner_id !== visit.practitioner_id) {
      if (c.who.role === "member") throw new HttpError(403, "forbidden", "Only the owner or the front desk can move a visit to another therapist.");
      requireTherapist(c.who.clinic_id, patch.practitioner_id);
    }
    const next = { ...visit, ...patch };
    const moved = ["starts_at", "minutes", "practitioner_id", "status"].some((key) => patch[key] !== undefined && patch[key] !== visit[key]);
    if (moved && next.status === "booked") refuseClash(c.who.clinic_id, next.practitioner_id, next.starts_at, Number(next.minutes), visit.id);
    Object.assign(visit, patch);
    return { visit: visitShape(visit) };
  });
  route("DELETE", "/appointments/:id", "user", (c) => {
    const visit = loadVisit(c);
    state.visits.delete(visit.id);
    audit(c.who, "visit.delete", "patient", visit.patient_id, { visit: visit.id });
    return { ok: true };
  });
  route("GET", "/today", "user", (c) => {
    const { from, to } = checked(() => visitRange(c.url.searchParams.get("from"), c.url.searchParams.get("to")));
    const visits = visitsBetween(c.who.clinic_id, from, to, c.who.role === "front_desk" ? "all" : c.who.id).map(visitShape);
    // The front desk gets everyone's visits and nothing clinical.
    if (c.who.role === "front_desk") return { visits, counts: null, to_sign: [], next: null };
    const unsigned = [...state.sessions.values()].filter((s) => s.practitioner_id === c.who.id && (s.status === "recorded" || s.status === "drafted")).sort((a, b) => a.session_date.localeCompare(b.session_date));
    // The next visit that has not been recorded yet, with what the therapist should know before it.
    const coming = visits.find((v) => v.state === "booked" && Date.parse(v.starts_at) + Number(v.minutes) * 60_000 > Date.now());
    let next = null;
    const patient = coming ? state.patients.get(coming.patient.id) : null;
    if (patient && sees(c.who, patient)) {
      const last = sessionsOf(patient.id).sort(newestFirst)[0];
      const memory = normaliseMemory(patient.memory);
      next = {
        visit_id: coming.id, starts_at: coming.starts_at, kind: coming.kind, note: coming.note,
        patient: { id: patient.id, name: patient.name, condition: patient.condition ?? null, age: ageOf(patient.dob) },
        personal: memory.social, precautions: memory.precautions,
        last_visit: last ? { date: last.session_date, summary: last.visit_summary || null } : null,
      };
    }
    return {
      visits,
      counts: {
        visits: visits.filter((v) => v.status === "booked").length,
        notes_to_sign: unsigned.length,
        plans_to_share: [...state.plans.values()].filter((row) => row.updated_by === c.who.id && row.published !== true).length,
      },
      to_sign: unsigned.slice(0, 5).map((s) => ({ session_id: s.id, patient_id: s.patient_id, patient_name: state.patients.get(s.patient_id)?.name ?? "", session_date: s.session_date, status: s.status })),
      next,
    };
  });

  // ---- files on a patient's record

  const FILE_EXTENSIONS = {
    "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  };
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const MAX_FILES_PER_PATIENT = 30;
  const fileShape = (f, origin) => ({ id: f.id, name: f.name, content_type: f.content_type, size_bytes: f.size_bytes, url: `${origin}/__storage/file/${f.id}?token=${f.read_token}`, created_at: f.created_at });
  const readyFiles = (patientId, origin) =>
    [...state.files.values()].filter((f) => f.patient_id === patientId && f.status === "ready").sort(oldestCreated).map((f) => fileShape(f, origin));
  const loadFile = (who, id) => loadSeen(state.files, "file", who, id);
  route("POST", "/patients/:id/files", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const body = c.json();
    const name = reqText(body, "name", 160, "The file's name").replace(/[\\/]/g, " ");
    const type = typeof body.content_type === "string" ? body.content_type.trim().toLowerCase().split(";")[0].trim() : "";
    if (!FILE_EXTENSIONS[type]) throw bad("Files must be PDF, Word (.docx), JPEG, PNG or WebP.");
    const size = Number(body.size_bytes);
    if (!Number.isInteger(size) || size < 1) throw bad("size_bytes must be the size of the file in bytes.");
    if (size > MAX_FILE_BYTES) throw new HttpError(413, "too_large", "That file is larger than 15 MB.");
    if ([...state.files.values()].filter((f) => f.patient_id === patient.id).length >= MAX_FILES_PER_PATIENT) {
      throw new HttpError(409, "file_limit", `This record already has ${MAX_FILES_PER_PATIENT} files. Delete one to add another.`);
    }
    const file = {
      id: randomUUID(), clinic_id: c.who.clinic_id, patient_id: patient.id, name, content_type: type, size_bytes: size, status: "pending",
      uploaded: false, bytes: null, upload_token: randomToken(18), read_token: randomToken(18), created_at: nowIso(),
    };
    state.files.set(file.id, file);
    return { file: { id: file.id, upload_url: `${c.origin}/__storage/file-upload/${file.id}?token=${file.upload_token}` } };
  });
  route("POST", "/files/:id/ready", "user", (c) => {
    const file = loadFile(c.who, c.params.id);
    if (file.status !== "ready") {
      if (!file.uploaded) throw bad("The file has not arrived yet. Send it to the upload address first.");
      file.status = "ready";
      audit(c.who, "file.create", "patient", file.patient_id, { file: file.id });
    }
    return { files: readyFiles(file.patient_id, c.origin) };
  });
  route("DELETE", "/files/:id", "user", (c) => {
    const file = loadFile(c.who, c.params.id);
    state.files.delete(file.id);
    audit(c.who, "file.delete", "patient", file.patient_id, { file: file.id });
    return { ok: true };
  });

  // ---- outcome measures

  const outcomeShape = (o) => ({ id: o.id, measure: o.measure, items: clone(o.items), score: o.score, recorded_on: o.recorded_on, source: o.source });
  const outcomesOf = (patientId) =>
    [...state.outcomes.values()].filter((o) => o.patient_id === patientId).sort((a, b) => a.recorded_on.localeCompare(b.recorded_on) || a.created_at.localeCompare(b.created_at)).map(outcomeShape);
  const activityLabels = (patientId) => {
    const rows = [...state.outcomes.values()].filter((o) => o.patient_id === patientId && o.measure === "activities" && o.source === "clinic");
    rows.sort((a, b) => b.recorded_on.localeCompare(a.recorded_on) || b.created_at.localeCompare(a.created_at));
    return rows[0] ? rows[0].items.map((item) => item.label) : [];
  };
  let outcomeSeq = 0;
  const stamp = () => nowIso() + String(++outcomeSeq).padStart(6, "0"); // keeps the order of records made in the same millisecond
  route("POST", "/patients/:id/outcomes", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const body = c.json();
    const fields = checked(() => outcomeFields(body));
    let day = localDay(settingsOf(c.who).timezone);
    if (body.recorded_on !== undefined && body.recorded_on !== null && body.recorded_on !== "") {
      if (!isDate(body.recorded_on) || body.recorded_on > dayOffset(1) || body.recorded_on < "2000-01-01") throw bad("Enter the date as YYYY-MM-DD, today or earlier.");
      day = body.recorded_on;
    }
    const row = { id: randomUUID(), clinic_id: c.who.clinic_id, patient_id: patient.id, ...fields, recorded_on: day, source: "clinic", recorded_by: c.who.id, created_at: stamp() };
    state.outcomes.set(row.id, row);
    audit(c.who, "outcome.create", "patient", patient.id, { outcome: row.id, measure: row.measure });
    return { outcomes: outcomesOf(patient.id) };
  });
  route("DELETE", "/outcomes/:id", "user", (c) => {
    const row = loadSeen(state.outcomes, "outcome record", c.who, c.params.id);
    state.outcomes.delete(row.id);
    audit(c.who, "outcome.delete", "patient", row.patient_id, { outcome: row.id });
    return { ok: true };
  });

  // ---- a patient's whole record as one document

  route("GET", "/patients/:id/export", "user", (c) => exportOf(c, loadPatient(c.who, c.params.id), false));
  function exportOf(c, patient, quiet) {
    const person = (id) => state.practitioners.get(id)?.name ?? null;
    const row = planRow(patient);
    if (!quiet) audit(c.who, "patient.export", "patient", patient.id);
    return {
      exported_at: nowIso(),
      exported_by: c.who.name,
      clinic: c.clinic.name,
      patient: { ...patientShape(patient), share_token: undefined, therapist: person(patient.practitioner_id) },
      sessions: sessionsOf(patient.id).sort(oldestCreated).map((x) => ({
        id: x.id, date: x.session_date, mode: x.mode, status: x.status, format: x.format?.name ?? x.format_id, practitioner: person(x.practitioner_id),
        consent: x.consent ?? null, duration_seconds: Number(x.duration_seconds ?? 0), note: x.note ?? null, needs_review: x.needs_review ?? [],
        visit_summary: x.visit_summary ?? null, signed_at: x.signed_at ?? null, transcript: transcriptOf(x),
      })),
      plan: row?.plan ?? null,
      published_plan: row?.published ? row.published_plan ?? null : null,
      documents: [...state.documents.values()].filter((d) => d.patient_id === patient.id).sort(oldestCreated).map((d) => ({ id: d.id, type: d.type, title: d.title ?? null, body: d.body, session_id: d.session_id ?? null, created_at: d.created_at, updated_at: d.updated_at })),
      videos: readyVideos(patient.id).map((v) => ({ id: v.id, exercise_id: v.exercise_id, title: v.title ?? null, uploaded_by: v.uploaded_by ?? null, created_at: v.created_at })),
      files: [...state.files.values()].filter((f) => f.patient_id === patient.id && f.status === "ready").map((f) => ({ id: f.id, name: f.name, content_type: f.content_type, size_bytes: f.size_bytes, created_at: f.created_at })),
      exercise_progress: progressSince(patient.id, "0000-00-00").map((g) => ({ exercise_id: g.exercise_id, day: g.day, done: g.done === true, pain: g.pain ?? null, comment: g.comment ?? "" })),
      outcomes: outcomesOf(patient.id),
      visits: [...state.visits.values()].filter((v) => v.patient_id === patient.id).sort((a, b) => a.starts_at.localeCompare(b.starts_at)).map((v) => ({ starts_at: v.starts_at, minutes: v.minutes, kind: v.kind, status: v.status, practitioner: person(v.practitioner_id) })),
    };
  }

  // ---- practice patient, feedback, whole-clinic export and closing
  route("POST", "/patients/sample", "user", (c) => {
    const mine = [...state.patients.values()].find((x) => x.clinic_id === c.who.clinic_id && x.practitioner_id === c.who.id && x.is_sample);
    if (mine) return { patient: patientShape(mine), session_id: sessionsOf(mine.id).sort(oldestCreated).at(-1)?.id ?? null, created: false };
    const p = {
      id: randomUUID(), clinic_id: c.who.clinic_id, name: "Sample Patient", dob: null, sex: null, phone: null, email: null,
      condition: "Left knee pain (invented record for practice)", memory: normaliseMemory(null), share_token: null, archived_at: null, is_sample: true,
      created_by: c.who.id, practitioner_id: c.who.id, created_at: nowIso(), updated_at: nowIso(),
    };
    state.patients.set(p.id, p);
    const format = resolveFormat(c.who, "followup");
    const transcript = (realFake?.FAKE_TRANSCRIPT_LINES ?? ["Knee is a bit better this week."]).join(" ");
    const draft = fake.fakeNote({ format, transcript, patient: briefOf(p), mode: "dictation" });
    const s = {
      id: randomUUID(), clinic_id: c.who.clinic_id, patient_id: p.id, practitioner_id: c.who.id, mode: "dictation", format_id: format.id, format,
      status: "drafted", consent: null, session_date: localDay(settingsOf(c.who).timezone), duration_seconds: 0, note: normaliseNote(draft.note, format),
      needs_review: draft.needs_review, visit_summary: draft.visit_summary, assistant: null,
      llm_provider: "fake", llm_model: "sample", stt_provider: null, signed_at: null, created_at: nowIso(), updated_at: nowIso(), segments: new Map(),
    };
    s.segments.set(0, { seq: 0, start_ms: 0, dur_ms: 0, text: transcript, provider: "fake" });
    state.sessions.set(s.id, s);
    audit(c.who, "patient.create", "patient", p.id, { sample: true });
    return { patient: patientShape(p), session_id: s.id, created: true };
  });
  route("POST", "/feedback", "user", (c) => {
    const body = c.json();
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
    if (text.length < 3) throw bad("Write a few words first.");
    const page = typeof body.page === "string" ? body.page.replace(/[^a-z/_-]/gi, "").slice(0, 60) : "";
    const since = Date.now() - 86_400_000;
    if (state.feedback.filter((f) => f.practitioner_id === c.who.id && Date.parse(f.created_at) >= since).length >= 20) {
      throw new HttpError(429, "daily_limit", "Thank you, that is the limit for one day. Please send the rest tomorrow.");
    }
    state.feedback.push({ clinic_id: c.who.clinic_id, practitioner_id: c.who.id, role: c.who.role, page, body: text, created_at: nowIso() });
    return { ok: true };
  });
  route("GET", "/clinic/export", "owner", (c) => {
    const PAGE = 20;
    const offset = Math.max(0, Math.floor(Number(c.query.get("offset") ?? 0)) || 0);
    const all = [...state.patients.values()].filter((x) => x.clinic_id === c.who.clinic_id).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const patients = all.slice(offset, offset + PAGE).map((x) => exportOf(c, x, true));
    const answer = { total: all.length, offset, next_offset: offset + patients.length < all.length && patients.length > 0 ? offset + patients.length : null, patients };
    if (offset === 0) {
      answer.exported_at = nowIso();
      answer.exported_by = c.who.name;
      answer.clinic = { name: c.clinic.name, settings: c.clinic.settings };
      answer.people = [...state.practitioners.values()].filter((m) => m.clinic_id === c.who.clinic_id).sort(oldestCreated)
        .map((m) => ({ name: m.name, email: m.email, role: m.role, access_off: Boolean(m.suspended_at), joined: m.created_at }));
      audit(c.who, "clinic.export", "clinic", c.clinic.id, { patients: all.length });
    }
    return answer;
  });
  route("POST", "/clinic/close", "owner", (c) => {
    const same = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().toLowerCase() : "");
    const typed = same(c.json().confirm);
    if (!typed || typed !== same(c.clinic.name)) throw bad("Type the clinic's name exactly as it is shown to confirm.");
    state.closures.push({ clinic_id: c.clinic.id, clinic_name: c.clinic.name, closed_at: nowIso() });
    const id = c.clinic.id;
    removeClinic(id);
    state.audit = state.audit.filter((a) => a.clinic_id !== id);
    return { ok: true, closed: true };
  });
  route("POST", "/clinic/join-code", "owner", (c) => {
    c.clinic.join_code = joinCode();
    audit(c.who, "clinic.join_code", "clinic", c.clinic.id);
    return { join_code: c.clinic.join_code };
  });

  // -- note formats

  const refuseBuiltin = (id) => {
    if (BUILTIN_FORMATS.some((f) => f.id === id)) throw new HttpError(404, "not_found", "Built-in note formats cannot be changed or deleted. Make your own format instead.");
  };
  const clinicFormats = (who) => [...state.formats.values()].filter((f) => f.clinic_id === who.clinic_id).sort(oldestCreated);
  route("GET", "/formats", "user", (c) => ({
    formats: [...BUILTIN_FORMATS.map((f) => clone({ id: f.id, name: f.name, builtin: true, sections: f.sections })), ...clinicFormats(c.who).slice(0, MAX_CLINIC_FORMATS).map(formatShape)],
  }));
  route("POST", "/formats", "user", (c) => {
    const body = c.json();
    const name = reqText(body, "name", 80, "The format name");
    const sections = validateSections(body.sections);
    if (clinicFormats(c.who).length >= MAX_CLINIC_FORMATS) throw bad(`A clinic can keep ${MAX_CLINIC_FORMATS} note formats of its own. Delete one to add another.`);
    const row = { id: randomUUID(), clinic_id: c.who.clinic_id, name, sections, created_by: c.who.id, created_at: nowIso() };
    state.formats.set(row.id, row);
    return { format: formatShape(row) };
  });
  route("PATCH", "/formats/:id", "user", (c) => {
    refuseBuiltin(c.params.id);
    const row = loadFormat(c.who, c.params.id);
    const body = c.json();
    const patch = {};
    if (body.name !== undefined) patch.name = reqText(body, "name", 80, "The format name");
    if (body.sections !== undefined) patch.sections = validateSections(body.sections);
    Object.assign(row, patch);
    return { format: formatShape(row) };
  });
  route("DELETE", "/formats/:id", "user", (c) => {
    refuseBuiltin(c.params.id);
    // Sessions keep their own snapshot of the format, so past notes are unaffected.
    state.formats.delete(loadFormat(c.who, c.params.id).id);
    return { ok: true };
  });

  // -- patients

  route("GET", "/patients", "user", (c) => {
    const q = (c.query.get("q") ?? "").replace(/[%_*\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80).toLowerCase();
    const withArchived = c.query.get("archived") === "1";
    // A therapist limited to their own patients gets only those. The owner and the front desk may narrow to one therapist.
    const therapist = c.query.get("therapist");
    const frontDesk = c.who.role === "front_desk";
    const ownOnly = c.who.role === "member" && settingsOf(c.who).own_patients_only;
    if (!ownOnly && therapist && !isUuid(therapist)) throw bad("Choose a therapist to list patients for.");
    const rows = [...state.patients.values()]
      .filter((p) => p.clinic_id === c.who.clinic_id || fault("tenancy"))
      .filter((p) => frontDesk || sees(c.who, p) || fault("tenancy"))
      .filter((p) => ownOnly || !therapist || p.practitioner_id === therapist)
      .filter((p) => withArchived || !p.archived_at)
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 200);
    return {
      patients: rows.map((p) => {
        // The front desk sees who the patients are, not what they are treated for.
        const sessions = frontDesk ? [] : sessionsOf(p.id);
        const last = sessions.reduce((max, s) => (s.session_date > max ? s.session_date : max), "");
        return { id: p.id, name: p.name, dob: p.dob, condition: frontDesk ? null : p.condition, practitioner_id: p.practitioner_id ?? null, sessions_count: sessions.length, last_session_date: last || null, archived: Boolean(p.archived_at) };
      }),
    };
  });
  route("POST", "/patients", "user", (c) => {
    const body = c.json();
    const fields = patientFields(body, true);
    if (c.who.role === "front_desk") delete fields.condition;
    // A therapist's new patient is their own. The owner may name another therapist; the front desk must name one.
    let therapistId = c.who.id;
    if (c.who.role !== "member" && body.practitioner_id !== undefined && body.practitioner_id !== null) therapistId = requireTherapist(c.who.clinic_id, body.practitioner_id).id;
    else if (c.who.role === "front_desk") throw bad("Choose the therapist for this patient.");
    const p = {
      id: randomUUID(), clinic_id: c.who.clinic_id, name: fields.name, dob: fields.dob ?? null, sex: fields.sex ?? null, phone: fields.phone ?? null,
      email: fields.email ?? null, condition: fields.condition ?? null, memory: normaliseMemory(null), share_token: null, archived_at: null,
      created_by: c.who.id, practitioner_id: therapistId, created_at: nowIso(), updated_at: nowIso(),
    };
    state.patients.set(p.id, p);
    audit(c.who, "patient.create", "patient", p.id);
    return { patient: c.who.role === "front_desk" ? contactShape(p) : patientShape(p) };
  });
  route("GET", "/patients/:id", "user", (c) => {
    const p = loadPatient(c.who, c.params.id);
    audit(c.who, "patient.view", "patient", p.id);
    return {
      patient: patientShape(p),
      sessions: sessionsOf(p.id).sort(newestFirst).slice(0, 200).map(summaryShape),
      ...planAnswer(planRow(p)),
      documents: [...state.documents.values()].filter((d) => d.patient_id === p.id).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((d) => ({ id: d.id, type: d.type, title: d.title ?? "", created_at: d.created_at })),
      videos: readyVideos(p.id).map((v) => videoShape(v, c.origin)),
      files: readyFiles(p.id, c.origin),
      outcomes: outcomesOf(p.id),
      progress: progressSince(p.id, dayOffset(-27)).map((g) => ({ exercise_id: g.exercise_id, day: g.day, done: g.done === true, pain: g.pain ?? null, comment: g.comment ?? "" })),
    };
  });
  route("PATCH", "/patients/:id", "user", (c) => {
    const frontDesk = c.who.role === "front_desk";
    // The front desk reaches any patient of the clinic, but only their contact details.
    const p = frontDesk ? load(state.patients, "patient", c.who.clinic_id, c.params.id) : loadPatient(c.who, c.params.id);
    const body = c.json();
    if (frontDesk && Object.keys(body).some((key) => !FRONT_DESK_PATIENT_FIELDS.includes(key))) {
      throw new HttpError(403, "forbidden", "The front desk can change a patient's name, contact details and therapist only.");
    }
    const patch = patientFields(body, false);
    if (body.practitioner_id !== undefined && body.practitioner_id !== p.practitioner_id) {
      if (c.who.role === "member") throw new HttpError(403, "forbidden", "Only the owner or the front desk can move a patient to another therapist.");
      patch.practitioner_id = requireTherapist(c.who.clinic_id, body.practitioner_id).id;
    }
    if (body.memory !== undefined) {
      if (!isObject(body.memory)) throw bad("memory must be an object.");
      patch.memory = normaliseMemory(body.memory);
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== "boolean") throw bad("archived must be true or false.");
      if (body.archived !== Boolean(p.archived_at)) patch.archived_at = body.archived ? nowIso() : null;
    }
    if (Object.keys(patch).length) {
      Object.assign(p, patch, { updated_at: nowIso() });
      audit(c.who, "patient.update", "patient", p.id, { fields: Object.keys(patch) });
    }
    return { patient: frontDesk ? contactShape(p) : patientShape(p) };
  });
  route("DELETE", "/patients/:id", "user", (c) => {
    const p = loadPatient(c.who, c.params.id);
    removePatient(p.id); // sessions, plan, documents, videos and progress go with the patient
    audit(c.who, "patient.delete", "patient", p.id);
    return { ok: true };
  });

  // -- patient link

  route("POST", "/patients/:id/share", "user", (c) => {
    const p = loadPatient(c.who, c.params.id);
    if (!(fault("share-rotation") && p.share_token)) p.share_token = randomToken(24); // 32 URL-safe characters
    p.share_expires_at = new Date(Date.now() + settingsOf(c.who).link_days * 86_400_000).toISOString();
    audit(c.who, "share.create", "patient", p.id);
    return { share_token: p.share_token, share_expires_at: p.share_expires_at };
  });
  route("DELETE", "/patients/:id/share", "user", (c) => {
    const p = loadPatient(c.who, c.params.id);
    p.share_token = null;
    p.share_expires_at = null;
    audit(c.who, "share.revoke", "patient", p.id);
    return { ok: true };
  });

  // -- sessions

  route("GET", "/sessions", "user", (c) => {
    const date = c.query.get("date") || localDay(settingsOf(c.who).timezone);
    if (!isDate(date)) throw bad("Enter the date as YYYY-MM-DD.");
    const mine = (s) => (s.clinic_id === c.who.clinic_id && s.practitioner_id === c.who.id) || fault("tenancy");
    return { sessions: [...state.sessions.values()].filter((s) => mine(s) && s.session_date === date).sort(oldestCreated).slice(0, 200).map(summaryShape) };
  });
  route("POST", "/sessions", "user", (c) => {
    const body = c.json();
    const mode = body.mode;
    if (mode !== "live" && mode !== "dictation") throw bad("mode must be live or dictation.");
    let sessionDate = localDay(settingsOf(c.who).timezone);
    if (body.session_date !== undefined && body.session_date !== null && body.session_date !== "") {
      if (!isDate(body.session_date)) throw bad("Enter the session date as YYYY-MM-DD.");
      sessionDate = body.session_date;
    }
    const given = isObject(body.consent) ? body.consent : null;
    // A live session records the patient, so it cannot exist without their recorded consent.
    if (mode === "live" && given?.given !== true && !fault("consent")) {
      throw new HttpError(403, "consent_required", "A live session can only be recorded after the patient has agreed. Record their consent first.");
    }
    if (!isUuid(body.patient_id)) throw notFound("patient");
    const patient = loadPatient(c.who, body.patient_id);
    const format = resolveFormat(c.who, body.format_id);
    let consent = null;
    if (given?.given === true) {
      const method = typeof given.method === "string" ? given.method.replace(/\s+/g, " ").trim().slice(0, 40) : "";
      consent = { given: true, method: method || "verbal", at: nowIso() };
    }
    const s = {
      id: randomUUID(), clinic_id: c.who.clinic_id, patient_id: patient.id, practitioner_id: c.who.id, mode, format_id: format.id, format,
      status: "open", consent, session_date: sessionDate, duration_seconds: 0, note: null, needs_review: [], visit_summary: "", assistant: null,
      llm_provider: null, llm_model: null, stt_provider: null, signed_at: null, created_at: nowIso(), updated_at: nowIso(), segments: new Map(),
    };
    state.sessions.set(s.id, s);
    touchPatient(patient.id);
    // Ties the session to the visit it is for, when the visit is this therapist's and for this patient.
    const visit = isUuid(body.appointment_id) ? state.visits.get(body.appointment_id.toLowerCase()) : null;
    if (visit && visit.clinic_id === c.who.clinic_id && visit.practitioner_id === c.who.id && visit.patient_id === patient.id) visit.session_id = s.id;
    audit(c.who, "session.create", "session", s.id);
    return { session: sessionAnswer(s) };
  });
  route("GET", "/sessions/:id", "user", (c) => ({ session: sessionAnswer(loadSession(c.who, c.params.id)) }));
  route("PATCH", "/sessions/:id", "user", (c) => {
    const s = unsigned(loadSession(c.who, c.params.id));
    const body = c.json();
    const patch = {};
    let format = s.format;
    if (body.format_id !== undefined && body.format_id !== null && body.format_id !== s.format_id) {
      format = resolveFormat(c.who, body.format_id);
      Object.assign(patch, { format_id: format.id, format });
    }
    if (body.note !== undefined) {
      if (!isObject(body.note)) throw bad("note must be an object with sections.");
      patch.note = normaliseNote(body.note, format);
    }
    if (body.needs_review !== undefined) {
      if (!Array.isArray(body.needs_review)) throw bad("needs_review must be a list.");
      patch.needs_review = body.needs_review.map((x) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, 600) : "")).filter(Boolean).slice(0, 40);
    }
    if (body.visit_summary !== undefined) {
      if (body.visit_summary !== null && typeof body.visit_summary !== "string") throw bad("The visit summary must be text.");
      patch.visit_summary = String(body.visit_summary ?? "").replace(/\s+/g, " ").trim().slice(0, 1200);
    }
    if (body.status !== undefined) {
      // `drafted` is set by /note and `signed` by /sign, never from here.
      if (body.status !== "recording" && body.status !== "recorded") throw bad("status can only be set to recording or recorded.");
      patch.status = body.status;
    }
    if (body.duration_seconds !== undefined) {
      const seconds = Number(body.duration_seconds);
      if (typeof body.duration_seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 24 * 3600) throw bad("duration_seconds must be a number of seconds.");
      patch.duration_seconds = Math.round(seconds * 10) / 10;
    }
    if (Object.keys(patch).length) Object.assign(s, patch, { updated_at: nowIso() });
    return { session: sessionAnswer(s) };
  });
  route("DELETE", "/sessions/:id", "user", (c) => {
    const s = loadSession(c.who, c.params.id);
    removeSession(s.id);
    audit(c.who, "session.delete", "session", s.id);
    return { ok: true };
  });

  route("POST", "/sessions/:id/transcribe", "user", (c) => {
    const s = unsigned(loadSession(c.who, c.params.id));
    const number = (name) => {
      const raw = c.query.get(name);
      if (raw === null || raw.trim() === "") return null;
      if (!Number.isFinite(Number(raw))) throw bad(`${name} must be a number.`);
      return Number(raw);
    };
    const seq = number("seq");
    if (seq === null || !Number.isInteger(seq) || seq < 0 || seq > 100_000) throw bad("seq must be a whole number, starting at 0.");
    const start = number("start") ?? 0;
    if (start < 0 || start > 24 * 3600) throw bad("start must be the number of seconds into the session.");
    const tooLong = () => bad("An audio chunk can be at most 30 seconds long.");
    const stated = number("dur");
    if (stated !== null && stated > MAX_CHUNK_SECONDS) throw tooLong();
    if (stated !== null && !(stated > 0)) throw bad("dur must be the length of the chunk in seconds.");

    const record = { session: s.id, seq, start, dur: stated, content_type: c.headers["content-type"] ?? "", bytes: c.rawSize, ok: false };
    state.chunks.push(record);
    if (state.chunks.length > 200) state.chunks.shift();
    let wav;
    try {
      if (c.tooLarge) throw new HttpError(413, "too_large", "This audio chunk is too large. Send at most 30 seconds at a time.");
      try {
        wav = inspectWav(c.raw);
      } catch (err) {
        throw new HttpError(400, "bad_audio", err.message);
      }
      if (wav.seconds > MAX_CHUNK_SECONDS) throw tooLong();
    } catch (err) {
      record.error = err.message;
      throw err;
    }
    Object.assign(record, { ok: true, seconds: wav.seconds });
    countAudio(c.who, wav.seconds);
    const text = fake.fakeTranscript(seq);
    const duration = stated ?? wav.seconds;
    s.segments.set(seq, { seq, start_ms: Math.round(start * 1000), dur_ms: Math.round(duration * 1000), text, provider: "fake" });
    if (s.status === "open") s.status = "recording";
    const end = Math.round((start + duration) * 10) / 10;
    if (end > Number(s.duration_seconds ?? 0)) s.duration_seconds = end;
    Object.assign(s, { stt_provider: "fake", updated_at: nowIso() });
    return { seq, text, provider: "fake" };
  }, { raw: true, limit: MAX_AUDIO_BYTES });

  route("POST", "/sessions/:id/assist", "user", (c) => {
    const s = unsigned(loadSession(c.who, c.params.id));
    const segments = segmentsOf(s);
    const transcript = transcriptOf(s);
    if (!transcript) throw new HttpError(400, "nothing_recorded", "Nothing has been transcribed for this session yet, so there is nothing to suggest.");
    const atSeq = segments[segments.length - 1].seq;
    // Nothing new since the last look: the stored answer still stands.
    if (isObject(s.assistant) && s.assistant.at_seq === atSeq) return { assistant: clone(s.assistant) };
    countGeneration(c.who);
    const out = fake.fakeAssist({ transcript, patient: briefOf(state.patients.get(s.patient_id)), format: s.format });
    s.assistant = { questions: Array.isArray(out?.questions) ? out.questions : [], gaps: Array.isArray(out?.gaps) ? out.gaps : [], goals: Array.isArray(out?.goals) ? out.goals : [], at_seq: atSeq };
    return { assistant: clone(s.assistant) };
  });

  route("POST", "/sessions/:id/note", "user", (c) => {
    const s = unsigned(loadSession(c.who, c.params.id));
    const body = c.json();
    if (body.format_id !== undefined && body.format_id !== null && body.format_id !== "" && body.format_id !== s.format_id) {
      const format = resolveFormat(c.who, body.format_id);
      Object.assign(s, { format_id: format.id, format });
    }
    const transcript = transcriptOf(s);
    if (!transcript) throw new HttpError(400, "nothing_recorded", "Nothing has been transcribed for this session yet, so there is no note to write. Record or dictate first.");
    const patient = state.patients.get(s.patient_id);
    countGeneration(c.who);
    const out = fake.fakeNote({ format: s.format, transcript, patient: briefOf(patient), mode: s.mode });
    Object.assign(s, {
      note: normaliseNote(out.note, s.format), needs_review: Array.isArray(out.needs_review) ? out.needs_review : [],
      visit_summary: typeof out.visit_summary === "string" ? out.visit_summary : "", status: "drafted", llm_provider: "fake", llm_model: FAKE_MODEL, updated_at: nowIso(),
    });
    touchPatient(patient.id);
    return { session: sessionAnswer(s) };
  });

  route("POST", "/sessions/:id/sign", "user", (c) => {
    const s = unsigned(loadSession(c.who, c.params.id));
    if (!isObject(s.note) || isEmptyNote(s.note)) throw new HttpError(400, "no_note", "There is no note to sign yet. Write the note first.");
    Object.assign(s, { status: "signed", signed_at: nowIso(), updated_at: nowIso() });
    // The signed note feeds the patient's running memory.
    const patient = state.patients.get(s.patient_id);
    const before = normaliseMemory(patient.memory);
    // The memory update is a model call and counts against the cap; past the cap the note is still signed.
    let underCap = true;
    try {
      countGeneration(c.who);
    } catch (_) {
      underCap = false;
    }
    if (underCap) patient.memory = normaliseMemory(fake.fakeMemory({ memory: before, note: clone(s.note), date: s.session_date, patient: briefOf(patient) }), before);
    audit(c.who, "session.sign", "session", s.id);
    return { session: sessionAnswer(s) };
  });

  // -- plan and exercises

  route("POST", "/patients/:id/plan/generate", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const noted = notedSessions(patient.id, 12);
    if (!noted.length) throw new HttpError(400, "no_notes", "Write at least one session note for this patient first. The plan is drafted from the notes.");
    const current = planRow(patient);
    countGeneration(c.who);
    const out = fake.fakePlan({ patient: briefOf(patient), sessions: noted.map((s) => ({ date: s.session_date, note: clone(s.note) })), current_plan: current && !isEmptyPlan(current.plan) ? clone(current.plan) : null });
    return planAnswer(savePlan(patient, normalisePlan(out), c.who));
  });
  route("PUT", "/patients/:id/plan", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const body = c.json();
    if (!isObject(body.plan)) throw bad("plan must be an object.");
    // The stored plan is passed as "previous" so that an item sent without an id never takes
    // an id the plan already used: videos and the patient's progress hang off those ids.
    const current = planRow(patient);
    return planAnswer(savePlan(patient, normalisePlan(body.plan, current && !isEmptyPlan(current.plan) ? clone(current.plan) : null), c.who));
  });
  route("POST", "/patients/:id/plan/publish", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const body = c.json();
    const publish = body.published !== undefined ? body.published : body.publish;
    if (typeof publish !== "boolean") throw bad("published must be true or false.");
    const row = planRow(patient);
    if (!publish && !row) return planAnswer(null);
    if (publish && (!row || isEmptyPlan(row.plan))) throw bad("There is no plan to publish yet. Write or generate the plan first.");
    if (publish) Object.assign(row, { published: true, published_plan: clone(row.plan), published_at: nowIso() });
    else Object.assign(row, { published: false, published_plan: null, published_at: null });
    audit(c.who, publish ? "plan.publish" : "plan.unpublish", "patient", patient.id);
    return planAnswer(row);
  });
  route("POST", "/patients/:id/exercises/describe", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const name = reqText(c.json(), "name", 120, "The exercise name");
    countGeneration(c.who);
    const out = fake.fakeExercise({ name, patient: briefOf(patient) });
    // Not saved: the client adds it to the plan and saves the plan. It gets an id this
    // patient has never used, so no earlier video or progress can attach to it.
    const row = planRow(patient);
    const used = new Set([...exerciseIds(row?.plan), ...exerciseIds(row?.published_plan)]);
    for (const v of state.videos.values()) if (v.patient_id === patient.id) used.add(v.exercise_id);
    for (const g of state.progress.values()) if (g.patient_id === patient.id) used.add(g.exercise_id);
    let exerciseId = typeof out?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(out.id) ? out.id : "";
    while (!exerciseId || used.has(exerciseId)) exerciseId = `e${randomBytes(4).toString("hex")}`;
    return { exercise: { ...out, name: out?.name || name, id: exerciseId, video_id: null } };
  });

  // -- documents

  route("POST", "/patients/:id/documents", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    const body = c.json();
    const type = body.type;
    if (typeof type !== "string" || !DOCUMENT_TYPES.includes(type)) throw bad(`type must be one of: ${DOCUMENT_TYPES.join(", ")}.`);
    const instructions = optText(body, "instructions", 2000, "The instructions", true) ?? "";
    if (type === "custom" && !instructions) throw bad("Say what the document should be. A custom document needs instructions.");
    let session = null;
    if (body.session_id !== undefined && body.session_id !== null && body.session_id !== "") {
      if (!isUuid(body.session_id)) throw notFound("session");
      session = loadSession(c.who, body.session_id);
      if (session.patient_id !== patient.id) throw bad("That session belongs to a different patient.");
    }
    // Written from that session's note when one is named, otherwise from the latest notes.
    const noted = session ? (session.note ? [session] : []) : notedSessions(patient.id, 6);
    const row = planRow(patient);
    countGeneration(c.who);
    const out = fake.fakeDocument({
      type, instructions, patient: briefOf(patient), sessions: noted.map((s) => ({ date: s.session_date, note: clone(s.note) })),
      plan: row && !isEmptyPlan(row.plan) ? clone(row.plan) : null, practitioner_name: c.who.name, clinic_name: c.clinic.name, date: localDay(settingsOf(c.who).timezone),
    });
    const d = {
      id: randomUUID(), clinic_id: c.who.clinic_id, patient_id: patient.id, session_id: session?.id ?? null, type,
      title: String(out?.title ?? "").trim().slice(0, 200), body: String(out?.body ?? ""), created_by: c.who.id, created_at: nowIso(), updated_at: nowIso(),
    };
    state.documents.set(d.id, d);
    audit(c.who, "document.create", "document", d.id);
    return { document: documentShape(d) };
  });
  route("GET", "/documents/:id", "user", (c) => ({ document: documentShape(loadDocument(c.who, c.params.id)) }));
  route("PATCH", "/documents/:id", "user", (c) => {
    const d = loadDocument(c.who, c.params.id);
    const body = c.json();
    const patch = {};
    if (body.title !== undefined) patch.title = reqText(body, "title", 200, "The title");
    if (body.body !== undefined) {
      // Kept exactly as typed: the layout of a letter is part of it.
      if (typeof body.body !== "string") throw bad("The document must be text.");
      if (body.body.length > MAX_DOCUMENT_CHARS) throw bad("That document is too long to save. Shorten it and try again.");
      patch.body = body.body;
    }
    if (Object.keys(patch).length) Object.assign(d, patch, { updated_at: nowIso() });
    return { document: documentShape(d) };
  });
  route("DELETE", "/documents/:id", "user", (c) => {
    const d = loadDocument(c.who, c.params.id);
    state.documents.delete(d.id);
    audit(c.who, "document.delete", "document", d.id);
    return { ok: true };
  });

  // -- videos

  route("POST", "/patients/:id/videos", "user", (c) => {
    const patient = loadPatient(c.who, c.params.id);
    return createVideoSlot(patient, c.json(), "practitioner", exerciseIds(planRow(patient)?.plan), c.origin);
  });
  route("POST", "/videos/:id/ready", "user", (c) => ({ video: videoShape(markVideoReady(loadVideo(c.who, c.params.id)), c.origin) }));
  route("DELETE", "/videos/:id", "user", (c) => {
    const v = loadVideo(c.who, c.params.id);
    state.videos.delete(v.id);
    // Clear `video_id` wherever a plan (saved or published) still points at the deleted video.
    const row = state.plans.get(v.patient_id);
    for (const plan of [row?.plan, row?.published_plan]) for (const e of plan?.exercises ?? []) if (e.video_id === v.id) e.video_id = null;
    audit(c.who, "video.delete", "video", v.id);
    return { ok: true };
  });

  // -- end-of-day summary

  route("POST", "/day-summary", "user", (c) => {
    const body = c.json();
    const date = body.date === undefined || body.date === null || body.date === "" ? localDay(settingsOf(c.who).timezone) : body.date;
    if (!isDate(date)) throw bad("Enter the date as YYYY-MM-DD.");
    const rows = [...state.sessions.values()].filter((s) => s.clinic_id === c.who.clinic_id && s.practitioner_id === c.who.id && s.session_date === date).sort(oldestCreated).slice(0, 100);
    if (!rows.length) return { date, summary: { headline: "No sessions on this day.", sessions: [], outstanding: [] }, sessions_count: 0 };
    countGeneration(c.who);
    const summary = fake.fakeDaySummary({
      date, sessions: rows.map((s) => ({ patient_name: state.patients.get(s.patient_id)?.name ?? "", status: s.status, note: clone(s.note), needs_review: [...s.needs_review] })),
    });
    state.daySummaries.set(`${c.who.id}|${date}`, summary);
    return { date, summary: clone(summary), sessions_count: rows.length };
  });

  // -- portal: the patient's link, no sign-in. Only what was published, never the clinical record.

  const str = (v) => (typeof v === "string" ? v : "");
  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim() !== "") : []);
  const objects = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

  route("GET", "/portal/:token", "public", async (c) => {
    const patient = await portalPatient(c.params.token);
    const lastSession = sessionsOf(patient.id).sort(newestFirst)[0];
    const owner = [...state.practitioners.values()].filter((p) => p.clinic_id === patient.clinic_id && p.role === "owner").sort(oldestCreated)[0];
    const answer = {
      patient_first_name: String(patient.name ?? "").trim().split(/\s+/)[0] ?? "",
      clinic_name: state.clinics.get(patient.clinic_id)?.name ?? "",
      practitioner_name: state.practitioners.get(lastSession?.practitioner_id)?.name ?? owner?.name ?? "",
      plan: null, exercises: [], timeline: [], progress: [],
      activities: { labels: [], history: [] },
    };
    const plan = publishedPlan(patient);
    if (fault("portal-leak")) {
      // The bug this fault stages: the clinical record reaching the patient's page.
      const all = sessionsOf(patient.id).sort(newestFirst);
      answer.timeline = all.map((s) => ({ date: s.session_date, summary: s.visit_summary, note: clone(s.note) }));
      answer.needs_review = all[0]?.needs_review ?? [];
      answer.memory = normaliseMemory(patient.memory);
      if (!plan) return answer;
    }
    // Nothing reaches the patient until the practitioner publishes.
    if (!plan) return answer;
    const labels = activityLabels(patient.id);
    if (labels.length) {
      answer.activities = { labels, history: outcomesOf(patient.id).filter((o) => o.measure === "activities").slice(-12).map((o) => ({ recorded_on: o.recorded_on, score: o.score, source: o.source })) };
    }
    const exercises = objects(plan.exercises).filter((e) => typeof e.id === "string" && e.id);
    const shown = new Set(exercises.map((e) => e.id));
    const videos = readyVideos(patient.id).filter((v) => shown.has(v.exercise_id));
    const view = isObject(plan.patient_view) ? plan.patient_view : {};
    answer.plan = {
      headline: str(view.headline), what_is_going_on: str(view.what_is_going_on), what_we_are_doing: strList(view.what_we_are_doing),
      what_you_do: strList(view.what_you_do), dos: strList(view.dos), donts: strList(view.donts), contact_us_if: strList(view.contact_us_if),
      goals: objects(plan.goals).filter((g) => str(g.text).trim()).map((g) => ({ text: str(g.text), status: str(g.status) || "active" })),
      phases: objects(plan.phases).map((ph) => ({ id: str(ph.id), name: str(ph.name), weeks: str(ph.weeks) })),
      current_phase: str(plan.current_phase),
    };
    answer.exercises = exercises.map((e) => ({
      id: e.id, name: str(e.name), sets: typeof e.sets === "number" ? e.sets : null, reps: typeof e.reps === "number" ? String(e.reps) : str(e.reps),
      hold_seconds: typeof e.hold_seconds === "number" ? e.hold_seconds : null, frequency: str(e.frequency), instructions: strList(e.instructions), cautions: str(e.cautions),
      videos: videos.filter((v) => v.exercise_id === e.id).map((v) => ({ id: v.id, url: videoUrl(v, c.origin), uploaded_by: v.uploaded_by })),
    }));
    if (!fault("portal-leak")) {
      answer.timeline = sessionsOf(patient.id).filter((s) => s.status === "signed" && str(s.visit_summary).trim()).sort(newestFirst).slice(0, 60)
        .map((s) => ({ date: s.session_date, summary: str(s.visit_summary).trim() }));
    }
    answer.progress = progressSince(patient.id, dayOffset(-13)).filter((g) => shown.has(g.exercise_id)).map((g) => ({ exercise_id: g.exercise_id, day: g.day, done: g.done === true, pain: g.pain ?? null }));
    return answer;
  });
  route("POST", "/portal/:token/outcomes", "public", async (c) => {
    const patient = await portalPatient(c.params.token);
    if (!publishedPlan(patient)) throw bad("There is nothing to score yet.");
    const body = c.json();
    const items = checked(() => patientScores(activityLabels(patient.id), body.scores));
    // Dated by the clinic's own day, not the patient's device.
    const day = localDay((state.clinics.get(patient.clinic_id)?.settings ?? DEFAULT_SETTINGS).timezone);
    const score = outcomeScore(items);
    const existing = [...state.outcomes.values()].find((o) => o.patient_id === patient.id && o.measure === "activities" && o.source === "patient" && o.recorded_on === day);
    if (existing) Object.assign(existing, { items, score });
    else {
      const row = { id: randomUUID(), clinic_id: patient.clinic_id, patient_id: patient.id, measure: "activities", items, score, recorded_on: day, source: "patient", recorded_by: null, created_at: stamp() };
      state.outcomes.set(row.id, row);
    }
    return { ok: true, score };
  });
  route("POST", "/portal/:token/progress", "public", async (c) => {
    const patient = await portalPatient(c.params.token);
    const body = c.json();
    const exerciseId = reqText(body, "exercise_id", 80, "The exercise");
    if (!exerciseIds(publishedPlan(patient)).has(exerciseId)) throw bad("That exercise is not in your programme.");
    // The patient's own "today" can be a day ahead of UTC, so one day of slack is allowed.
    if (!isDate(body.day) || body.day > dayOffset(1) || body.day < dayOffset(-7)) throw bad("day must be a date in the last 7 days, as YYYY-MM-DD.");
    if (typeof body.done !== "boolean") throw bad("done must be true or false.");
    let pain = null;
    if (body.pain !== undefined && body.pain !== null && body.pain !== "") {
      if (typeof body.pain !== "number" || !Number.isInteger(body.pain) || body.pain < 0 || body.pain > 10) throw bad("pain must be a whole number from 0 to 10.");
      pain = body.pain;
    }
    const comment = optText(body, "comment", 500, "The comment", true) ?? null;
    state.progress.set(`${patient.id}|${exerciseId}|${body.day}`, { patient_id: patient.id, clinic_id: patient.clinic_id, exercise_id: exerciseId, day: body.day, done: body.done, pain, comment, created_at: nowIso() });
    return { ok: true };
  });
  route("POST", "/portal/:token/videos", "public", async (c) => {
    const patient = await portalPatient(c.params.token);
    return createVideoSlot(patient, c.json(), "patient", exerciseIds(publishedPlan(patient)), c.origin);
  });
  route("POST", "/portal/:token/videos/:id/ready", "public", async (c) => {
    const patient = await portalPatient(c.params.token);
    // The patient can only confirm a video that they sent themselves, for their own record.
    const v = isUuid(c.params.id) ? state.videos.get(c.params.id.toLowerCase()) : null;
    if (!v || v.patient_id !== patient.id || v.uploaded_by !== "patient") throw notFound("video");
    markVideoReady(v);
    return { ok: true };
  });

  // -- admin. The mock cannot check a GitHub identity token, so it never accepts one.

  route("POST", "/admin/keys/check", "oidc", () => ({}));
  route("POST", "/admin/keys", "oidc", () => ({}));
  route("POST", "/admin/test-account", "admin", () => {
    authAttempt();
    const password = randomToken(18); // 24 characters
    const clinic = createClinic(`Test clinic ${randomBytes(3).toString("hex")}`, true);
    const p = createAccount({ name: "Test practitioner", email: `physio-test-${randomBytes(8).toString("hex")}@example.test`, password, clinic, role: "owner" });
    audit(p, "test_account.create", "clinic", clinic.id);
    return { email: p.email, password, clinic_id: clinic.id };
  });
  route("POST", "/admin/test-cleanup", "admin", (c) => {
    const body = c.json();
    let minutes = 60;
    if (body.older_than_minutes !== undefined && body.older_than_minutes !== null) {
      minutes = Number(body.older_than_minutes);
      if (typeof body.older_than_minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) throw bad("older_than_minutes must be a number, 0 or more.");
    }
    const before = Date.now() - minutes * 60_000;
    let deleted = 0;
    for (const clinic of [...state.clinics.values()]) {
      if (!clinic.is_test || (minutes > 0 && Date.parse(clinic.created_at) >= before)) continue;
      removeClinic(clinic.id);
      deleted++;
    }
    return { deleted_clinics: deleted };
  });

  function matchRoute(method, path) {
    const parts = path.split("/").filter(Boolean);
    for (const r of routes) {
      if (r.method !== method || r.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length && ok; i++) {
        if (!r.parts[i].startsWith(":")) ok = r.parts[i] === parts[i];
        else {
          try {
            params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
          } catch (_) {
            params[r.parts[i].slice(1)] = parts[i];
          }
        }
      }
      if (ok) return { route: r, params };
    }
    return null;
  }

  async function authenticate(req, kind, method = "GET", path = "/") {
    if (kind === "public") return null;
    if (kind === "oidc" || kind === "admin") {
      const given = String(req.headers["x-selftest-token"] ?? "").trim();
      if (kind === "admin" && given && sameText(given, config.selftestToken)) return null;
      await sleep(config.failDelayMs);
      throw new HttpError(401, "unauthorised", "This route needs an admin token.");
    }
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
    const entry = bearer ? state.tokens.get(bearer) : null;
    const who = entry && entry.expires_at > Date.now() / 1000 ? state.practitioners.get(entry.practitioner_id) : null;
    if (!who) throw new HttpError(401, "unauthorised", "Sign in to continue.");
    if (who.suspended_at) throw new HttpError(403, "suspended", "Your access to this clinic has been turned off. Ask the clinic owner.");
    if (kind === "half") return who; // the second step of signing in, with the session the password step gave
    if (who.two_step && !entry.full) throw new HttpError(401, "mfa_required", "Enter the code from your authenticator app to finish signing in.");
    // The same order as the real backend: what the role may reach, then the clinic's two-step rule, then owner-only routes.
    const segments = path.split("/").filter(Boolean);
    if (who.role === "front_desk" && !frontDeskMay(method, segments)) throw new HttpError(403, "forbidden", "The front desk cannot open clinical records.");
    if (settingsOf(who).require_two_step && !who.two_step && !twoStepSetupRoute(method, segments)) {
      throw new HttpError(403, "two_step_needed", "Your clinic requires two-step sign-in. Set it up in your profile to continue.");
    }
    if (kind === "owner" && who.role !== "owner") throw new HttpError(403, "forbidden", "Only the clinic owner can do this.");
    return who;
  }

  // ---- test hooks

  /** Does a hook written as "POST /sessions/:id/note", "/sessions/:id/note" or "*" cover this request? */
  function hookCovers(spec, method, pattern, path) {
    const m = /^(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\S+)$/i.exec(String(spec).trim());
    if (!m || (m[1] && m[1].toUpperCase() !== method)) return false;
    return m[2] === "*" || m[2] === pattern || m[2] === path;
  }
  const DEFAULT_CODES = { 400: "bad_request", 401: "unauthorised", 402: "credits_exhausted", 403: "forbidden", 404: "not_found", 409: "already_signed", 413: "too_large", 429: "daily_limit", 500: "server_error", 502: "upstream_error", 503: "upstream_error", 504: "upstream_timeout" };
  function forcedError(status, code, message, retryAfter) {
    const s = Number(status);
    if (!Number.isInteger(s) || s < 400 || s > 599) return null;
    return new HttpError(s, code || DEFAULT_CODES[s] || "server_error", message || `The mock was told to fail this request with ${s}.`, retryAfter ? { "retry-after": String(retryAfter) } : null);
  }

  function stateReport() {
    return {
      mock: true,
      canned: { ...SOURCES, used: { ...USED } },
      faults: [...config.faults],
      counts: {
        clinics: state.clinics.size, test_clinics: [...state.clinics.values()].filter((c) => c.is_test).length, practitioners: state.practitioners.size,
        tokens: state.tokens.size, formats: state.formats.size, patients: state.patients.size, sessions: state.sessions.size,
        segments: [...state.sessions.values()].reduce((n, s) => n + s.segments.size, 0),
        signed_sessions: [...state.sessions.values()].filter((s) => s.status === "signed").length, plans: state.plans.size,
        published_plans: [...state.plans.values()].filter((p) => p.published).length, documents: state.documents.size, videos: state.videos.size,
        ready_videos: [...state.videos.values()].filter((v) => v.status === "ready").length, progress: state.progress.size, audit: state.audit.length,
      },
      calls: Object.fromEntries([...state.callCounts].sort()),
      requests: state.calls.slice(-50),
      chunks: state.chunks.slice(-20),
      usage: Object.fromEntries(state.usage),
      hooks: { latency: state.hooks.latency, fail: state.hooks.fail, drop: state.hooks.drop },
    };
  }

  function control(name, url) {
    const q = url.searchParams;
    if (name === "state") return stateReport();
    if (name === "latency") {
      const spec = q.get("route") ?? "*";
      const ms = Number(q.get("ms") ?? 0);
      if (!Number.isFinite(ms) || ms < 0) throw bad("ms must be a number of milliseconds.");
      state.hooks.latency = state.hooks.latency.filter((h) => h.route !== spec);
      if (ms > 0) state.hooks.latency.push({ route: spec, ms: Math.min(ms, 60_000), times: q.has("times") ? Math.max(1, Number(q.get("times")) || 1) : null });
      return { ok: true, latency: state.hooks.latency };
    }
    if (name === "fail") {
      const status = Number(q.get("status") ?? 500);
      if (!forcedError(status)) throw bad("status must be an HTTP error status, 400 to 599.");
      state.hooks.fail.push({ route: q.get("route") ?? "*", status, code: q.get("code") ?? "", message: q.get("message") ?? "", retry_after: q.get("retry_after") ?? "", times: Math.max(1, Number(q.get("times") ?? 1) || 1) });
      return { ok: true, fail: state.hooks.fail };
    }
    if (name === "drop") {
      // Lose the answer: a bare 503 before the request is carried out, or (when=after) a cut-off answer once it has been.
      state.hooks.drop.push({ route: q.get("route") ?? "*", after: q.get("when") === "after", times: Math.max(1, Number(q.get("times") ?? 1) || 1) });
      return { ok: true, drop: state.hooks.drop };
    }
    // reset
    state.hooks.latency = [];
    state.hooks.fail = [];
    state.hooks.drop = [];
    if (q.get("data") === "1") Object.assign(state, newState());
    return { ok: true };
  }

  // ---- HTTP plumbing

  function send(res, status, body, headers = {}) {
    if (res.headersSent) return;
    const payload = body === null || body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { ...corsFor(res.req), "cache-control": "no-store", ...(payload ? { "content-type": "application/json; charset=utf-8" } : {}), ...headers });
    res.end(payload);
  }
  function sendError(res, err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.code, message: err.message }, err.headers ?? {});
    console.error("mock backend error:", err);
    return send(res, 500, { error: "server_error", message: "Something went wrong in the mock backend. This is a bug in the mock." });
  }

  /** Read a request body up to `limit` bytes. Past the limit the rest is read and thrown away, so the caller still gets its answer. */
  function readBody(req, limit) {
    return new Promise((done, failed) => {
      const parts = [];
      let size = 0;
      let finished = false;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size <= limit) parts.push(chunk);
        else parts.length = 0;
        if (size > 4 * MAX_VIDEO_BYTES) req.destroy();
      });
      req.on("end", () => {
        finished = true;
        done({ bytes: size <= limit ? Buffer.concat(parts) : Buffer.alloc(0), size, tooLarge: size > limit });
      });
      req.on("error", failed);
      req.on("close", () => {
        if (!finished) failed(bad("The request was cut off before it finished."));
      });
    });
  }

  async function api(req, res, url, path) {
    const method = req.method.toUpperCase();
    const started = performance.now();
    const match = matchRoute(method, path);
    const key = match?.route.key ?? `${method} (no route)`;
    let status = 200;
    try {
      const body = await readBody(req, match?.route.limit ?? MAX_JSON_BYTES);
      if (!match) throw noRoute();

      // Test hooks: latency first, then a forced failure, so a slow failure can be staged.
      const pattern = match.route.pattern;
      let delay = Number(req.headers["x-mock-latency"] ?? url.searchParams.get("__latency") ?? 0) || 0;
      for (const h of [...state.hooks.latency]) {
        if (!hookCovers(h.route, method, pattern, path)) continue;
        delay = Math.max(delay, h.ms);
        if (h.times !== null && --h.times <= 0) state.hooks.latency.splice(state.hooks.latency.indexOf(h), 1);
      }
      if (delay > 0) await sleep(Math.min(delay, 60_000));
      const inline = String(req.headers["x-mock-fail"] ?? url.searchParams.get("__fail") ?? "");
      if (inline) {
        const [s, code] = inline.split(":");
        const forced = forcedError(s, code);
        if (forced) throw forced;
      }
      const cut = state.hooks.drop.find((h) => hookCovers(h.route, method, pattern, path));
      if (cut && --cut.times <= 0) state.hooks.drop.splice(state.hooks.drop.indexOf(cut), 1);
      if (cut && !cut.after) {
        // What the hosting platform sends when it answers in the app's place: an error with no JSON from the app.
        status = 503;
        res.writeHead(503, { ...CORS, "content-type": "text/plain" });
        return res.end("upstream connect error");
      }
      const armed = state.hooks.fail.find((h) => hookCovers(h.route, method, pattern, path));
      if (armed) {
        if (--armed.times <= 0) state.hooks.fail.splice(state.hooks.fail.indexOf(armed), 1);
        throw forcedError(armed.status, armed.code, armed.message, armed.retry_after);
      }

      const who = await authenticate(req, match.route.auth, method, path);
      let parsed;
      const context = {
        method, path, url, query: url.searchParams, params: match.params, headers: req.headers, origin: `http://${req.headers.host}`,
        who, clinic: who ? state.clinics.get(who.clinic_id) : null, raw: body.bytes, rawSize: body.size, tooLarge: body.tooLarge,
        /** The JSON object in the body. No body at all is {}; anything that is not a JSON object is a 400. */
        json() {
          if (parsed !== undefined) return parsed;
          if (body.tooLarge) throw new HttpError(413, "too_large", "That request is too large. Send less at once.");
          const source = body.bytes.toString("utf8").trim();
          if (!source) return (parsed = {});
          let value;
          try {
            value = JSON.parse(source);
          } catch (_) {
            throw bad("The request body must be JSON.");
          }
          if (!isObject(value)) throw bad("The request body must be a JSON object.");
          return (parsed = value);
        },
      };
      const answer = await match.route.handler(context);
      if (cut?.after) {
        // Carried out, but the answer is cut off part-way. (A connection closed before any answer is
        // not used here: the browser quietly sends such a request again by itself, even a POST.)
        status = 0;
        res.writeHead(200, { ...CORS, "content-type": "application/json", "content-length": 4096 });
        res.write("{");
        return void setTimeout(() => req.socket.destroy(), 30);
      }
      send(res, 200, answer);
    } catch (err) {
      status = err instanceof HttpError ? err.status : 500;
      sendError(res, err);
    } finally {
      state.callCounts.set(key, (state.callCounts.get(key) ?? 0) + 1);
      state.calls.push({ at: nowIso(), method, path, route: key, status, ms: Math.round(performance.now() - started) });
      if (state.calls.length > 500) state.calls.splice(0, 100);
    }
  }

  function sendBytes(req, res, bytes, type) {
    const base = { ...CORS, "content-type": type, "accept-ranges": "bytes", "cache-control": "no-store" };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
      const end = Math.min(range[1] && range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
      if (start > end || start >= bytes.length) {
        res.writeHead(416, { ...base, "content-range": `bytes */${bytes.length}` });
        return res.end();
      }
      res.writeHead(206, { ...base, "content-range": `bytes ${start}-${end}/${bytes.length}`, "content-length": end - start + 1 });
      return res.end(req.method === "HEAD" ? undefined : bytes.subarray(start, end + 1));
    }
    res.writeHead(200, { ...base, "content-length": bytes.length });
    return res.end(req.method === "HEAD" ? undefined : bytes);
  }

  /** Stand-in for Supabase Storage: the upload address and the playback address of a video. */
  async function storage(req, res, url) {
    const [, , action, id] = url.pathname.split("/");
    const v = isUuid(id) ? state.videos.get(id.toLowerCase()) : null;
    const given = url.searchParams.get("token") ?? "";
    const f = isUuid(id) ? state.files.get(id.toLowerCase()) : null;
    if (action === "file-upload" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readBody(req, 15 * 1024 * 1024);
      if (!f || !sameText(f.upload_token, given)) return send(res, 400, { error: "invalid_upload", message: "This upload address is not valid, or the file was deleted." });
      if (body.tooLarge) return send(res, 413, { error: "too_large", message: "That file is larger than 15 MB." });
      if (!body.size) return send(res, 400, { error: "bad_request", message: "The upload was empty." });
      Object.assign(f, { uploaded: true, size_bytes: body.size, bytes: body.size <= 2 * 1024 * 1024 ? body.bytes : Buffer.alloc(0) });
      return send(res, 200, { Key: `physio-files/${f.clinic_id}/${f.patient_id}/${f.id}` });
    }
    if (action === "file" && (req.method === "GET" || req.method === "HEAD")) {
      if (!f || f.status !== "ready" || !sameText(f.read_token, given)) return send(res, 404, { error: "not_found", message: "That file does not exist. It may have been deleted." });
      return sendBytes(req, res, f.bytes ?? Buffer.alloc(0), f.content_type);
    }
    if (action === "upload" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readBody(req, MAX_VIDEO_BYTES);
      if (!v || !sameText(v.upload_token, given)) return send(res, 400, { error: "invalid_upload", message: "This upload address is not valid, or the video was deleted." });
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (!VIDEO_EXTENSIONS[type]) return send(res, 415, { error: "invalid_mime_type", message: "Videos must be MP4, MOV or WebM files. Send the file with its content-type header." });
      if (body.tooLarge) return send(res, 413, { error: "too_large", message: "That video is larger than 40 MB." });
      if (!body.size) return send(res, 400, { error: "bad_request", message: "The upload was empty." });
      Object.assign(v, { uploaded: true, size_bytes: body.size, content_type: type, bytes: body.size <= KEEP_VIDEO_BYTES ? body.bytes : null });
      return send(res, 200, { Key: `physio-videos/${v.storage_path}` });
    }
    if (action === "video" && (req.method === "GET" || req.method === "HEAD")) {
      if (!v || v.status !== "ready" || !sameText(v.play_token, given)) return send(res, 404, { error: "not_found", message: "That video does not exist. It may have been deleted." });
      // A real video is played back as it was sent; anything else gets the playable placeholder.
      const b = v.bytes;
      const isVideo = b && b.length > 12 && (b.toString("latin1", 4, 8) === "ftyp" || b.readUInt32BE(0) === 0x1a45dfa3);
      return isVideo ? sendBytes(req, res, b, v.content_type) : sendBytes(req, res, PLACEHOLDER_VIDEO, "video/webm");
    }
    return send(res, 404, { error: "not_found", message: "There is nothing at this storage address." });
  }

  async function staticFile(req, res, url) {
    if (!config.staticDir || (req.method !== "GET" && req.method !== "HEAD")) return sendError(res, noRoute());
    const root = config.staticDir.endsWith(sep) ? config.staticDir : config.staticDir + sep;
    try {
      let file = join(root, normalize(decodeURIComponent(url.pathname)));
      if (!(file + sep).startsWith(root)) return sendError(res, noRoute());
      // A folder answers with its index.html, and /about with about.html, as on the live site.
      const info = await stat(file).catch(() => null);
      if (info?.isDirectory()) file = join(file, "index.html");
      else if (!info && !extname(file)) file += ".html";
      let data = await readFile(file);
      const ext = extname(file).toLowerCase();
      if (ext === ".html" && config.inject && /^\/physio(\/|$)/.test(url.pathname)) {
        // Point the physio app at this mock with a same-origin script, which the site's Content-Security-Policy allows.
        data = Buffer.from(data.toString("utf8").replace(/<head>/i, '<head>\n    <script src="/__physio-mock.js"></script>'));
      }
      res.writeHead(200, { ...securityHeaders, "content-type": STATIC_TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store", "content-length": data.length });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (err) {
      const missing = ["ENOENT", "EISDIR", "ENOTDIR"].includes(err?.code) || err instanceof URIError;
      res.writeHead(missing ? 404 : 500, { "content-type": "text/plain; charset=utf-8" });
      res.end(missing ? "Not found" : "The mock could not read that file.");
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    try {
      if (req.method === "OPTIONS") return send(res, 204, null);
      const inApi = path === API_PREFIX || path.startsWith(API_PREFIX + "/");
      const local = inApi ? path.slice(API_PREFIX.length) || "/" : path;
      if (local === "/__physio-mock.js") {
        res.writeHead(200, { "content-type": STATIC_TYPES[".js"], "cache-control": "no-store" });
        return res.end(`window.__PHYSIO_API_BASE__ = location.origin + ${JSON.stringify(API_PREFIX)};\n`);
      }
      if (/^\/__(state|latency|fail|drop|reset)$/.test(local)) {
        await readBody(req, MAX_JSON_BYTES);
        return send(res, 200, control(local.slice(3), url));
      }
      if (path === "/__auth/authorize") {
        // The real one shows Google's page; this one signs in at once as the account the test chose.
        const back = new URL(url.searchParams.get("redirect_to") || "/physio/", `http://${req.headers.host}`);
        const who = state.googleNext;
        if (url.searchParams.get("provider") !== "google" || !who || !url.searchParams.get("code_challenge") || url.searchParams.get("code_challenge_method") !== "s256") {
          back.searchParams.set("error", "access_denied");
          back.searchParams.set("error_description", "The sign-in was cancelled");
        } else {
          const code = randomToken(18);
          state.googleCodes.set(code, { email: String(who.email).toLowerCase(), name: who.name ?? "", challenge: url.searchParams.get("code_challenge"), at: Date.now() });
          back.searchParams.set("code", code);
        }
        res.writeHead(302, { location: back.toString(), "cache-control": "no-store" });
        return res.end();
      }
      if (path.startsWith("/__storage/")) return await storage(req, res, url);
      if (inApi) return await api(req, res, url, local);
      return await staticFile(req, res, url);
    } catch (err) {
      sendError(res, err);
    }
  }

  const servers = [http.createServer(handle)];
  await new Promise((ready, failed) => {
    servers[0].once("error", failed);
    servers[0].listen(config.port, config.host, ready);
  });
  const port = servers[0].address().port;
  if (config.host === "127.0.0.1") {
    // Also answer on the IPv6 loopback, so "localhost" works whichever way it resolves.
    const six = http.createServer(handle);
    const ok = await new Promise((done) => {
      six.once("error", () => done(false));
      six.listen(port, "::1", () => done(true));
    });
    if (ok) servers.push(six);
  }
  const url = `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${port}`;
  return {
    url,
    apiBase: url + API_PREFIX,
    port,
    state,
    config,
    canned: SOURCES,
    close: () => Promise.all(servers.map((s) => new Promise((done) => {
      s.close(() => done());
      s.closeAllConnections?.();
    }))).then(() => undefined),
  };
}

async function readSecurityHeaders() {
  // The same headers as production (vercel.json), so a Content-Security-Policy that
  // would break the live site breaks a browser test first.
  try {
    const vercel = JSON.parse(await readFile(join(REPO, "vercel.json"), "utf8"));
    const all = vercel.headers?.find((h) => h.source === "/(.*)")?.headers ?? [];
    return Object.fromEntries(all.map((h) => [h.key.toLowerCase(), h.value]));
  } catch (_) {
    return {};
  }
}

// ---------------------------------------------------------------- command line

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (i === -1) return undefined;
    return args[i].includes("=") ? args[i].slice(args[i].indexOf("=") + 1) : (args[i + 1] ?? "");
  };
  if (args.includes("--help") || args.includes("-h")) {
    console.log("node tests/physio/mock-backend.mjs [--port 4720] [--static <folder> | --no-static] [--faults tenancy,consent] [--auth-limit 30]\nSee tests/physio/README.md.");
    process.exit(0);
  }
  const authLimit = Number(flag("auth-limit") ?? process.env.PHYSIO_MOCK_AUTH_LIMIT ?? 0);
  let mock;
  try {
    mock = await startMock({
      port: Number(flag("port") ?? process.env.PORT ?? DEFAULT_PORT),
      staticDir: args.includes("--no-static") ? false : flag("static"),
      faults: flag("faults")?.split(",").map((s) => s.trim()).filter(Boolean),
      authLimit: authLimit > 0 ? { max: authLimit, windowSeconds: 300 } : null,
    });
  } catch (err) {
    console.error(err?.code === "EADDRINUSE" ? "That port is already in use. Is another mock running? Choose another with --port." : `The mock did not start: ${err.message}`);
    process.exit(1);
  }
  console.log(`Physio mock backend: ${mock.apiBase}`);
  if (mock.config.staticDir) console.log(`Physio app on the mock: ${mock.url}/physio/`);
  console.log(`Invite code ${MOCK_INVITE_CODE}; admin header x-selftest-token: ${MOCK_SELFTEST_TOKEN}`);
  console.log(`Canned output: formats from ${SOURCES.formats}; writing from ${SOURCES.fake}; normalisers from ${SOURCES.prompts}`);
  for (const p of SOURCES.problems) console.log(`  note: ${p}`);
  if (mock.config.faults.size) console.log(`DELIBERATE FAULTS ON: ${[...mock.config.faults].join(", ")}`);
  const stop = () => mock.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
