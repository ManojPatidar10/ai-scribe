#!/usr/bin/env node
// An in-memory stand-in for the physio backend (docs/physio/SPEC.md, section 4).
//
// It answers every route of the contract with the same shapes, status codes and rules
// as the real edge function: bearer tokens, clinic tenancy (another clinic's record is
// a 404), consent for live sessions, signed sessions that cannot change, publish
// semantics, share links, video limits and the two-step upload. Speech and writing are
// always canned, taken from the real fake mode (supabase/functions/physio/fake.ts and
// formats.ts) when those files can be imported, so the mock shows what a test clinic
// sees on the deployed backend.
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
import { randomBytes, randomUUID } from "node:crypto";

export const API_PREFIX = "/functions/v1/physio";
export const DEFAULT_PORT = 4720;
export const MOCK_INVITE_CODE = "TEST-INVITE-0001";
export const MOCK_SELFTEST_TOKEN = "mock-selftest-token";

/** Deliberate bugs that can be switched on to prove a test suite catches them. */
export const FAULTS = ["tenancy", "consent", "portal-leak", "publish", "share-rotation", "signed"];

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const DEFAULT_STATIC = join(REPO, "public");

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const MAX_CHUNK_SECONDS = 31; // the contract says 30; one second of slack for rounding in the recorder
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_VIDEOS_PER_PATIENT = 12;
const MAX_PORTAL_VIDEOS = 6;
const KEEP_VIDEO_BYTES = 8 * 1024 * 1024; // larger uploads are counted but not held in memory
const VIDEO_TYPES = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const DOCUMENT_TYPES = ["referral_letter", "imaging_request", "surgeon_letter", "gp_letter", "custom"];
const SESSION_STATUSES = ["open", "recording", "recorded", "drafted", "signed"];
const PORTAL_PROGRESS_DAYS = 14;
const DETAIL_PROGRESS_DAYS = 28;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const CORS = {
  "access-control-allow-origin": "*",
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

// One second of a dark 32 x 32 frame as WebM (VP8), 571 bytes. Served as the playback
// file for uploads that are not real video, so a <video> element in a browser test plays.
const PLACEHOLDER_VIDEO = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAILEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggH17AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECPQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYhDsq8UHzo8iZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhB3NZQDgibCBILqBIJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYhDsq8UHzo8iWfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuMDAwMDAwMDAwAB9DtnXR54EAo7WBAACAkAIAnQEqIAAgAABHCIWFiIWEiAICAnWqAgf5AYvA/v8VD30fXCLIy//IMeSnoazXAKOVgQH0ALEBAAEQEAAYABhYL/QACHAAHFO7a5G7j7OBALeK94EB8YIBn/CBAw==",
  "base64",
);

class HttpError extends Error {
  constructor(status, code, message, headers = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const bad = (message) => new HttpError(400, "bad_request", message);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const token = (bytes = 24) => randomBytes(bytes).toString("base64url");

function text(v, max = 600) {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return typeof v === "string" ? v.replace(/[ \t]+/g, " ").trim().slice(0, max) : "";
}
function textList(v, maxItems = 40, max = 600) {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/\n+/) : [];
  return items.map((x) => text(x, max)).filter(Boolean).slice(0, maxItems);
}
function optional(v, max, what) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw bad(`${what} must be text.`);
  const s = v.trim();
  if (s.length > max) throw bad(`${what} is too long. Use ${max} characters or fewer.`);
  return s || null;
}
function isDate(v) {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
const utcDay = (at = new Date()) => at.toISOString().slice(0, 10);
function addDays(day, n) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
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

/** Check an audio chunk the way the backend does. Returns what was found or throws a readable Error. */
export function inspectWav(buf) {
  if (buf.length < 1000) throw new Error("The audio chunk is empty.");
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") throw new Error("The audio must be a WAV file.");
  let offset = 12;
  let fmt = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("latin1", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      fmt = { encoding: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!fmt) throw new Error("The WAV file does not say what format its audio is in.");
      const dataBytes = Math.min(size, buf.length - body);
      if (fmt.encoding !== 1 || fmt.bits !== 16) throw new Error("The audio must be 16-bit PCM.");
      if (fmt.channels !== 1) throw new Error("The audio must be mono (one channel).");
      if (fmt.sampleRate !== 16000) throw new Error(`The audio must be sampled at 16 kHz. This chunk is ${fmt.sampleRate} Hz.`);
      const seconds = dataBytes / 32000;
      if (!(seconds > 0)) throw new Error("The audio chunk is empty.");
      if (seconds > MAX_CHUNK_SECONDS) throw new Error(`The audio chunk is ${seconds.toFixed(1)} seconds long. Chunks must be 30 seconds or shorter.`);
      return { ...fmt, dataBytes, seconds, bytes: buf.length };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("The WAV file has no audio in it.");
}

// ---------------------------------------------------------------- canned speech and writing
//
// The real fake mode is the source of truth. Each function below is replaced by the
// export of fake.ts with the same job when that file can be imported; the versions here
// are the stand-in for a checkout where it cannot.

const FALLBACK_FORMATS = [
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

const FALLBACK_TRANSCRIPT = [
  "How has the right knee been since the last session? It is better on the stairs, but it still aches after a long walk.",
  "Where do you feel it most? On the inside of the knee, and it is stiff first thing in the morning for about ten minutes.",
  "Any swelling, locking or giving way? A little swelling after work, no locking, and it has not given way.",
  "Have you kept up the home exercises? Most days. The bridges are fine, the step-downs are hard to control.",
  "Let me measure the bend. Knee flexion is 120 degrees today, up from 110. Extension is full.",
  "Quadriceps strength is four out of five on the right. On the single leg squat the knee drifts inwards.",
  "I am going to do some soft tissue work on the outer thigh and then tape the kneecap.",
  "We will keep the bridges, and change the step-down to a lower step until you can control it.",
  "Add a wall sit, three holds of twenty seconds, once a day.",
  "Use ice for ten minutes after longer walks if it swells.",
  "Your goal is still to walk five kilometres without pain by the end of next month.",
  "Come back in a week. Call the clinic sooner if the knee locks or the swelling does not settle overnight.",
];

const FALLBACK_LINES = {
  subjective: ["Right knee better on stairs; still aches after a long walk.", "Morning stiffness for about 10 minutes.", "Mild swelling after work. No locking or giving way.", "Home programme done most days; step-downs hard to control."],
  presenting_complaint: ["Right knee pain, inside of the knee, worse after long walks.", "Morning stiffness for about 10 minutes."],
  progress: ["Right knee better on stairs; still aches after a long walk.", "Home programme done most days."],
  objective: ["Right knee flexion 120 degrees (110 at the last session). Extension full.", "Right quadriceps strength 4/5.", "Single leg squat: knee drifts inwards."],
  outcome_measures: ["Right knee flexion 120 degrees (110 at the last session).", "Right quadriceps strength 4/5."],
  status_at_discharge: ["Right knee flexion 120 degrees. Extension full.", "Aches after a long walk; stairs comfortable."],
  treatment: ["Soft tissue release, right outer thigh.", "Patellar taping, right knee."],
  treatment_provided: ["Soft tissue release, right outer thigh.", "Patellar taping, right knee.", "Home exercise programme."],
  assessment: ["Not stated by the practitioner. [?]"],
  goals: ["Goal: walk 5 km without pain by the end of next month. On track."],
  plan: ["Continue bridges. Step-downs from a lower step until controlled.", "Add wall sit, 3 holds of 20 seconds, once a day.", "Ice for 10 minutes after longer walks if swollen.", "Review in 1 week."],
  self_management: ["Continue bridges and wall sits.", "Ice for 10 minutes after longer walks if swollen."],
  recommendations: ["Review in 1 week. Call the clinic sooner if the knee locks or swelling does not settle overnight."],
};

const fallback = {
  transcript: (seq) => FALLBACK_TRANSCRIPT[Math.abs(Math.trunc(Number(seq) || 0)) % FALLBACK_TRANSCRIPT.length],
  note({ format }) {
    return {
      note: { format_id: format.id, sections: format.sections.map((s) => ({ key: s.key, heading: s.heading, lines: [...(FALLBACK_LINES[s.key] ?? [`Canned line for "${s.heading}".`])] })) },
      needs_review: ["The practitioner did not state an assessment. Check the assessment section."],
      visit_summary: "We checked your knee, which is bending further than last time, and adjusted your exercises.",
    };
  },
  plan({ current_plan }) {
    const kept = new Map((current_plan?.exercises ?? []).map((e) => [String(e.name).toLowerCase(), e]));
    const exercise = (n, name, rest) => ({ id: kept.get(name.toLowerCase())?.id ?? `e${n}`, name, ...rest, video_id: kept.get(name.toLowerCase())?.video_id ?? null });
    return {
      diagnosis: "",
      goals: [
        { id: "g1", text: "Walk 5 km without knee pain", measure: "Distance walked without pain", target_weeks: 6, status: "active" },
        { id: "g2", text: "Go down stairs without holding the rail", measure: "Controlled step-down from a 20 cm step", target_weeks: 4, status: "active" },
      ],
      phases: [
        { id: "p1", name: "Settle and restore movement", weeks: "1-2", focus: "Reduce swelling, regain full bend", treatments: ["Soft tissue release", "Patellar taping"], progress_when: ["Swelling settles overnight", "Flexion 130 degrees"] },
        { id: "p2", name: "Build strength and control", weeks: "3-6", focus: "Quadriceps and hip strength, knee alignment", treatments: ["Progressive loading", "Movement retraining"], progress_when: ["Single leg squat with knee in line", "Quadriceps 5/5"] },
        { id: "p3", name: "Return to full walking", weeks: "7-8", focus: "Longer walks and hills", treatments: ["Graded walking programme"], progress_when: ["5 km without pain"] },
      ],
      current_phase: "p1",
      frequency: "Once a week for 4 weeks, then every 2 weeks",
      exit_criteria: ["Walks 5 km without pain", "Full, pain-free knee movement", "Manages the home programme without help"],
      exercises: [
        exercise(1, "Glute bridge", { sets: 3, reps: "10", hold_seconds: 5, frequency: "Twice a day", instructions: ["Lie on your back with your knees bent.", "Lift your hips until your body is in a straight line.", "Hold, then lower slowly."], cautions: "Stop if you feel pain in your lower back." }),
        exercise(2, "Step-down from a low step", { sets: 3, reps: "8", hold_seconds: null, frequency: "Once a day", instructions: ["Stand on a low step on your right leg.", "Lower your left heel to the floor slowly, keeping your knee over your second toe.", "Push back up."], cautions: "Use a lower step if your knee drifts inwards." }),
        exercise(3, "Wall sit", { sets: 3, reps: "1", hold_seconds: 20, frequency: "Once a day", instructions: ["Lean your back against a wall.", "Slide down until your knees are bent to about 60 degrees.", "Hold, then slide back up."], cautions: "" }),
      ],
      patient_view: {
        headline: "Your knee is improving. The next step is building strength.",
        what_is_going_on: "The front of your right knee is irritated when it takes load, which is why long walks and stairs bring the ache on.",
        what_we_are_doing: ["Hands-on treatment to ease the tight muscles on the outside of your thigh", "Taping to help the kneecap move comfortably", "Exercises that build strength step by step"],
        what_you_do: ["Do your exercises as listed below", "Use ice for 10 minutes after a longer walk if the knee swells", "Keep walking on the flat within comfort"],
        contact_us_if: ["Your knee locks or gives way", "Swelling does not settle overnight", "Pain wakes you at night"],
      },
      needs_review: ["No diagnosis was stated by the practitioner."],
    };
  },
  exercise({ name }) {
    return {
      id: "", name, sets: 3, reps: "10", hold_seconds: null, frequency: "Once a day",
      instructions: ["Start in a comfortable position.", `Do the ${String(name).toLowerCase()} slowly and with control.`, "Rest for 30 seconds between sets."],
      cautions: "Stop if the pain is sharp or lasts more than an hour afterwards.", video_id: null,
    };
  },
  document({ type, instructions, patient, practitioner_name, clinic_name, date }) {
    const titles = { referral_letter: "Referral letter", imaging_request: "Imaging request", surgeon_letter: "Letter to surgeon", gp_letter: "Letter to GP", custom: "Letter" };
    const opening = {
      referral_letter: "Thank you for seeing this patient for your opinion and further management.",
      imaging_request: "I would be grateful for imaging of the right knee to help guide management.",
      surgeon_letter: "I am writing to update you on this patient's progress with physiotherapy.",
      gp_letter: "I am writing to let you know about this patient's physiotherapy.",
      custom: instructions ? `As requested: ${instructions}` : "Please see the details below.",
    };
    return {
      title: `${titles[type] ?? "Letter"}: ${patient.name}`,
      body: [`${date}`, "", "Dear colleague,", "", `Re: ${patient.name}`, "", opening[type] ?? opening.custom, "",
        "Right knee pain, worse after long walks. Flexion 120 degrees, quadriceps strength 4/5. A home exercise programme is in place and the patient is improving.", "",
        "Yours sincerely,", practitioner_name, "Physiotherapist", clinic_name].join("\n"),
    };
  },
  assist() {
    return {
      questions: ["Does the knee pain wake the patient at night?", "What does the patient want to get back to doing first?"],
      gaps: ["No pain score out of 10 has been recorded yet.", "No assessment or impression has been stated."],
      goals: ["Walk 5 km without pain by the end of next month"],
    };
  },
  daySummary({ sessions }) {
    const unsigned = sessions.filter((s) => s.status !== "signed");
    return {
      headline: `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} today, ${unsigned.length} still to sign.`,
      sessions: sessions.map((s) => ({ patient_name: s.patient_name, one_line: s.note ? "Note drafted; knee improving, programme adjusted." : "No note written yet." })),
      outstanding: unsigned.map((s) => `Sign the note for ${s.patient_name}.`),
    };
  },
  memory({ memory, date }) {
    const m = memory ?? {};
    return {
      summary: m.summary || "Right knee pain, improving with a strengthening programme.",
      history: m.history?.length ? m.history : ["Right knee pain, worse after long walks"],
      social: m.social ?? [],
      goals: m.goals?.length ? m.goals : ["Walk 5 km without pain"],
      precautions: m.precautions ?? [],
      progress: [...(m.progress ?? []), { date, note: "Knee flexion 120 degrees; step-downs moved to a lower step; wall sit added." }],
    };
  },
};

const CANNED_SOURCES = { formats: "built-in stand-in", fake: "built-in stand-in", prompts: "built-in stand-in", problems: [] };

async function tryImport(file) {
  try {
    return await import(new URL(`../../supabase/functions/physio/${file}`, import.meta.url).href);
  } catch (err) {
    // A missing file is expected in a partial checkout; anything else deserves a mention.
    if (!["ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION"].includes(err?.code)) CANNED_SOURCES.problems.push(`${file}: ${String(err?.message ?? err).slice(0, 200)}`);
    return null;
  }
}

const realFormats = await tryImport("formats.ts");
const realFake = await tryImport("fake.ts");
const realPrompts = await tryImport("prompts.ts");

const BUILTIN_FORMATS = Array.isArray(realFormats?.BUILTIN_FORMATS) && realFormats.BUILTIN_FORMATS.length ? realFormats.BUILTIN_FORMATS : FALLBACK_FORMATS;
if (BUILTIN_FORMATS !== FALLBACK_FORMATS) CANNED_SOURCES.formats = "supabase/functions/physio/formats.ts";
if (realFake) CANNED_SOURCES.fake = "supabase/functions/physio/fake.ts";
if (realPrompts) CANNED_SOURCES.prompts = "supabase/functions/physio/prompts.ts";

/** Which canned outputs come from fake.ts and which from the stand-in. Reported by /__state. */
const CANNED_FROM = {};

/** Call the first export of fake.ts that exists under one of `names`; fall back to the stand-in. */
function canned(kind, names, args, check) {
  for (const name of names) {
    const fn = realFake?.[name];
    if (typeof fn !== "function") continue;
    try {
      const out = fn(...args);
      const value = isObject(out) && "value" in out && "provider" in out ? out.value : out;
      if (check(value)) {
        CANNED_FROM[kind] = `fake.ts ${name}()`;
        return clone(value);
      }
      CANNED_SOURCES.problems.push(`fake.ts ${name}() returned an unexpected shape; the stand-in was used.`);
    } catch (err) {
      CANNED_SOURCES.problems.push(`fake.ts ${name}() threw: ${String(err?.message ?? err).slice(0, 160)}`);
    }
    if (CANNED_SOURCES.problems.length > 20) CANNED_SOURCES.problems.splice(0, CANNED_SOURCES.problems.length - 20);
  }
  CANNED_FROM[kind] ??= "stand-in";
  return null;
}

const cannedOutput = {
  transcript: (seq) => canned("transcript", ["fakeTranscript"], [seq], (v) => typeof v === "string") ?? fallback.transcript(seq),
  note: (input) => canned("note", ["fakeNote", "fakeGenerateNote"], [input], (v) => isObject(v) && isObject(v.note) && Array.isArray(v.note.sections)) ?? fallback.note(input),
  plan: (input) => canned("plan", ["fakePlan", "fakeGeneratePlan"], [input], (v) => isObject(v) && Array.isArray(v.goals) && Array.isArray(v.exercises)) ?? fallback.plan(input),
  exercise: (input) => canned("exercise", ["fakeExercise", "fakeDescribeExercise"], [input], (v) => isObject(v) && typeof v.name === "string") ?? fallback.exercise(input),
  document: (input) => canned("document", ["fakeDocument", "fakeGenerateDocument"], [input], (v) => isObject(v) && typeof v.title === "string" && typeof v.body === "string") ?? fallback.document(input),
  assist: (input) => canned("assist", ["fakeAssist", "fakeAssistant"], [input], (v) => isObject(v) && Array.isArray(v.questions)) ?? fallback.assist(input),
  daySummary: (input) => canned("day summary", ["fakeDaySummary", "fakeSummariseDay", "fakeDay"], [input], (v) => isObject(v) && typeof v.headline === "string") ?? fallback.daySummary(input),
  memory: (input) => canned("memory", ["fakeMemory", "fakeUpdateMemory"], [input], (v) => isObject(v) && Array.isArray(v.progress)) ?? fallback.memory(input),
};

// ---------------------------------------------------------------- normalisers

function validateSections(input) {
  if (typeof realFormats?.validateSections === "function") {
    try {
      return realFormats.validateSections(input);
    } catch (err) {
      if (err?.status) throw new HttpError(err.status, err.code ?? "bad_request", err.message);
      throw err;
    }
  }
  if (!Array.isArray(input) || input.length < 1) throw bad("A note format needs at least one section.");
  if (input.length > 14) throw bad("A note format can have at most 14 sections.");
  const used = new Set();
  return input.map((item, i) => {
    const heading = text(typeof item === "string" ? item : isObject(item) ? item.heading : "", 200);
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
}

function normaliseMemory(raw) {
  const m = isObject(raw) ? raw : {};
  return {
    summary: text(m.summary, 2000),
    history: textList(m.history),
    social: textList(m.social),
    goals: textList(m.goals),
    precautions: textList(m.precautions),
    progress: (Array.isArray(m.progress) ? m.progress : [])
      .filter((p) => isObject(p) && text(p.note, 1000))
      .map((p) => ({ date: isDate(p.date) ? p.date : utcDay(), note: text(p.note, 1000) }))
      .slice(-60),
  };
}

/** A note in stored form: one entry per section of the session's format, in the format's order. */
function normaliseNote(raw, format) {
  const given = new Map();
  for (const s of Array.isArray(raw?.sections) ? raw.sections : []) {
    if (isObject(s) && typeof s.key === "string") given.set(s.key, s);
  }
  return {
    format_id: format.id,
    sections: format.sections.map((s) => ({ key: s.key, heading: s.heading, lines: textList(given.get(s.key)?.lines, 80, 2000) })),
  };
}

function nextId(prefix, used) {
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  used.add(`${prefix}${n}`);
  return `${prefix}${n}`;
}

/** A plan in stored form: every key present, ids on every goal, phase and exercise, nothing extra. */
function normalisePlan(raw, isOwnVideo = () => true) {
  const p = isObject(raw) ? raw : {};
  const view = isObject(p.patient_view) ? p.patient_view : {};
  const withIds = (items, prefix, keep, build) => {
    const rows = (Array.isArray(items) ? items : []).filter((x) => isObject(x) && keep(x)).slice(0, 40);
    const used = new Set();
    // Ids that came with the plan are kept (progress and videos hang off them); a missing or repeated id gets a new one.
    const ids = rows.map((r) => {
      const id = text(r.id, 40);
      if (!id || used.has(id)) return "";
      used.add(id);
      return id;
    });
    return rows.map((r, i) => build(r, ids[i] || nextId(prefix, used)));
  };
  const whole = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.max(0, Math.round(Number(v))) : null);
  const phases = withIds(p.phases, "p", (x) => text(x.name), (x, id) => ({
    id, name: text(x.name, 120), weeks: text(x.weeks, 40), focus: text(x.focus), treatments: textList(x.treatments), progress_when: textList(x.progress_when),
  }));
  return {
    diagnosis: text(p.diagnosis),
    goals: withIds(p.goals, "g", (x) => text(x.text), (x, id) => ({
      id, text: text(x.text), measure: text(x.measure), target_weeks: whole(x.target_weeks), status: ["active", "met", "dropped"].includes(x.status) ? x.status : "active",
    })),
    phases,
    current_phase: phases.some((ph) => ph.id === p.current_phase) ? p.current_phase : (phases[0]?.id ?? ""),
    frequency: text(p.frequency),
    exit_criteria: textList(p.exit_criteria),
    exercises: withIds(p.exercises, "e", (x) => text(x.name), (x, id) => ({
      id, name: text(x.name, 120), sets: whole(x.sets), reps: text(x.reps, 40), hold_seconds: whole(x.hold_seconds), frequency: text(x.frequency, 120),
      instructions: textList(x.instructions), cautions: text(x.cautions), video_id: typeof x.video_id === "string" && isOwnVideo(x.video_id) ? x.video_id : null,
    })),
    patient_view: {
      headline: text(view.headline), what_is_going_on: text(view.what_is_going_on, 2000), what_we_are_doing: textList(view.what_we_are_doing),
      what_you_do: textList(view.what_you_do), contact_us_if: textList(view.contact_us_if),
    },
    needs_review: textList(p.needs_review),
  };
}

// ---------------------------------------------------------------- the server

function newState() {
  return {
    clinics: new Map(), practitioners: new Map(), tokens: new Map(), refreshTokens: new Map(), formats: new Map(),
    patients: new Map(), sessions: new Map(), plans: new Map(), documents: new Map(), videos: new Map(),
    progress: new Map(), usage: new Map(), daySummaries: new Map(), audit: [],
    calls: [],                 // the last 500 requests: { at, method, path, route, status, ms }
    callCounts: new Map(),     // "METHOD /pattern" -> how many times it was called
    chunks: [],                // the last 200 transcribe uploads, as inspected
    authAttempts: [],          // timestamps of sign-ups and sign-ins, for the optional auth rate limit
    hooks: { latency: [], fail: [] },
  };
}

/**
 * Start the mock.
 * @param {object} [options]
 * @param {number} [options.port] 0 picks a free port
 * @param {string|false} [options.staticDir] folder served for every non-API GET; false serves none
 * @param {string[]} [options.faults] deliberate bugs to switch on (see FAULTS)
 * @param {number} [options.failDelayMs] pause before a wrong code or password is refused (400, as the backend)
 * @param {number} [options.tokenTtlSeconds] lifetime of an access token (3600)
 * @param {{ audioSeconds: number, generations: number }} [options.caps] daily caps per practitioner
 * @param {{ max: number, windowSeconds: number }|null} [options.authLimit] refuse sign-ups and sign-ins beyond this rate with 429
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
    caps: { audioSeconds: 8 * 3600, generations: 400, ...(options.caps ?? {}) },
    authLimit: options.authLimit ?? null,
    faults: new Set(options.faults ?? (process.env.PHYSIO_MOCK_FAULTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    inject: options.inject !== false,
  };
  for (const f of config.faults) if (!FAULTS.includes(f)) throw new Error(`Unknown fault "${f}". Known faults: ${FAULTS.join(", ")}.`);
  const fault = (name) => config.faults.has(name);
  const state = newState();
  const securityHeaders = await readSecurityHeaders();

  // ---- small helpers over the state

  const audit = (who, action, entity, entityId) => {
    state.audit.push({ at: nowIso(), clinic_id: who?.clinic_id ?? null, practitioner_id: who?.id ?? null, action, entity, entity_id: entityId ?? null });
    if (state.audit.length > 2000) state.audit.splice(0, 1000);
  };

  /** A row of this clinic, or 404. A row of another clinic is also a 404: never confirm it exists. */
  const need = (map, id, who, what) => {
    const row = typeof id === "string" && UUID_RE.test(id) ? map.get(id.toLowerCase()) : null;
    if (!row || (row.clinic_id !== who.clinic_id && !fault("tenancy"))) throw new HttpError(404, "not_found", `That ${what} does not exist. It may have been deleted.`);
    return row;
  };
  const notSigned = (session) => {
    if (session.status === "signed" && !fault("signed")) throw new HttpError(409, "already_signed", "This note is signed and can no longer be changed.");
  };

  function useGeneration(who) {
    const key = `${who.id}|${utcDay()}`;
    const row = state.usage.get(key) ?? { audio_seconds: 0, generations: 0 };
    row.generations += 1;
    state.usage.set(key, row);
    if (row.generations > config.caps.generations) throw new HttpError(429, "daily_limit", "You have reached today's limit for drafting (400 a day). It resets at midnight UTC.");
  }
  function useAudio(who, seconds) {
    const key = `${who.id}|${utcDay()}`;
    const row = state.usage.get(key) ?? { audio_seconds: 0, generations: 0 };
    if (row.audio_seconds >= config.caps.audioSeconds) throw new HttpError(429, "daily_limit", "You have reached today's limit for recorded audio (8 hours). It resets at midnight UTC.");
    row.audio_seconds += seconds;
    state.usage.set(key, row);
  }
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

  const formatOf = (who, id) => {
    const builtin = BUILTIN_FORMATS.find((f) => f.id === id);
    if (builtin) return clone({ id: builtin.id, name: builtin.name, builtin: true, sections: builtin.sections });
    const row = typeof id === "string" && UUID_RE.test(id) ? state.formats.get(id.toLowerCase()) : null;
    if (!row || (row.clinic_id !== who.clinic_id && !fault("tenancy"))) throw bad("Choose a note format from the list.");
    return formatAnswer(row);
  };
  const formatAnswer = (row) => ({ id: row.id, name: row.name, builtin: false, sections: clone(row.sections) });

  const practitionerAnswer = (p) => {
    const clinic = state.clinics.get(p.clinic_id);
    return { id: p.id, name: p.name, email: p.email, role: p.role, clinic: { id: clinic.id, name: clinic.name, join_code: p.role === "owner" ? clinic.join_code : null } };
  };
  function newSession(practitioner) {
    const access = `mock-at-${token()}`;
    const refresh = `mock-rt-${token()}`;
    const expires_at = Math.floor(Date.now() / 1000) + config.tokenTtlSeconds;
    state.tokens.set(access, { practitioner_id: practitioner.id, expires_at });
    state.refreshTokens.set(refresh, practitioner.id);
    return { access_token: access, refresh_token: refresh, expires_at };
  }
  function createAccount({ name, email, password, clinic, role }) {
    const p = { id: randomUUID(), clinic_id: clinic.id, email, name, role, password, created_at: nowIso() };
    state.practitioners.set(p.id, p);
    return p;
  }
  function createClinic(name, isTest) {
    const clinic = { id: randomUUID(), name, join_code: joinCode(), is_test: isTest, created_at: nowIso() };
    state.clinics.set(clinic.id, clinic);
    return clinic;
  }
  function deleteSession(id) {
    state.sessions.delete(id);
    for (const d of state.documents.values()) if (d.session_id === id) d.session_id = null;
  }
  function deletePatient(id) {
    state.patients.delete(id);
    state.plans.delete(id);
    for (const s of [...state.sessions.values()]) if (s.patient_id === id) deleteSession(s.id);
    for (const d of [...state.documents.values()]) if (d.patient_id === id) state.documents.delete(d.id);
    for (const v of [...state.videos.values()]) if (v.patient_id === id) state.videos.delete(v.id);
    for (const [k, p] of [...state.progress]) if (p.patient_id === id) state.progress.delete(k);
  }
  function deleteClinic(id) {
    for (const p of [...state.patients.values()]) if (p.clinic_id === id) deletePatient(p.id);
    for (const f of [...state.formats.values()]) if (f.clinic_id === id) state.formats.delete(f.id);
    for (const p of [...state.practitioners.values()]) {
      if (p.clinic_id !== id) continue;
      state.practitioners.delete(p.id);
      for (const [t, v] of [...state.tokens]) if (v.practitioner_id === p.id) state.tokens.delete(t);
      for (const [t, v] of [...state.refreshTokens]) if (v === p.id) state.refreshTokens.delete(t);
    }
    state.clinics.delete(id);
  }

  // ---- answer shapes

  const patientAnswer = (p) => ({
    id: p.id, name: p.name, dob: p.dob, sex: p.sex, phone: p.phone, email: p.email, condition: p.condition,
    memory: normaliseMemory(p.memory), share_token: p.share_token, archived: Boolean(p.archived_at), created_at: p.created_at,
  });
  const sessionsOf = (patientId) => [...state.sessions.values()].filter((s) => s.patient_id === patientId);
  const newestFirst = (a, b) => b.session_date.localeCompare(a.session_date) || b.created_at.localeCompare(a.created_at);

  const sessionSummary = (s) => ({
    id: s.id, patient: { id: s.patient_id, name: state.patients.get(s.patient_id)?.name ?? "" }, mode: s.mode, format_id: s.format_id,
    format_name: s.format.name, status: s.status, session_date: s.session_date, duration_seconds: s.duration_seconds,
    needs_review_count: s.needs_review.length, visit_summary: s.visit_summary ?? "", created_at: s.created_at,
  });
  const segmentsOf = (s) => [...s.segments.values()].sort((a, b) => a.seq - b.seq);
  const sessionDetail = (s) => ({
    ...sessionSummary(s),
    practitioner: { id: s.practitioner_id, name: state.practitioners.get(s.practitioner_id)?.name ?? "" },
    format: clone(s.format), consent: clone(s.consent),
    segments: segmentsOf(s).map((g) => ({ seq: g.seq, start_ms: g.start_ms, dur_ms: g.dur_ms, text: g.text })),
    note: clone(s.note), needs_review: [...s.needs_review], assistant: clone(s.assistant),
    llm_provider: s.llm_provider ?? "", stt_provider: s.stt_provider ?? "", signed_at: s.signed_at,
  });
  const transcriptOf = (s) => segmentsOf(s).map((g) => g.text).filter(Boolean).join("\n");

  const planAnswer = (patientId) => {
    const row = state.plans.get(patientId);
    return { plan: row ? clone(row.plan) : null, published: Boolean(row?.published), published_at: row?.published_at ?? null };
  };
  const videoUrl = (v, origin) => `${origin}/__storage/video/${v.id}?token=${v.play_token}`;
  const videoAnswer = (v, origin) => ({ id: v.id, exercise_id: v.exercise_id, title: v.title, uploaded_by: v.uploaded_by, url: videoUrl(v, origin), created_at: v.created_at });
  const readyVideos = (patientId) => [...state.videos.values()].filter((v) => v.patient_id === patientId && v.status === "ready").sort((a, b) => a.created_at.localeCompare(b.created_at));
  const progressOf = (patientId, days) => {
    const from = addDays(utcDay(), -(days - 1));
    return [...state.progress.values()].filter((p) => p.patient_id === patientId && p.day >= from).sort((a, b) => b.day.localeCompare(a.day) || a.exercise_id.localeCompare(b.exercise_id));
  };
  const documentAnswer = (d) => ({ id: d.id, patient_id: d.patient_id, session_id: d.session_id, type: d.type, title: d.title, body: d.body, created_at: d.created_at, updated_at: d.updated_at });
  const briefOf = (p) => ({ name: p.name, age: p.dob ? String(Math.max(0, Math.floor((Date.now() - Date.parse(p.dob)) / 31557600000))) : null, sex: p.sex, condition: p.condition, memory: normaliseMemory(p.memory) });

  function patientFields(body, { creating }) {
    const out = {};
    if (creating || "name" in body) {
      const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
      if (!name) throw bad("Enter the patient's name.");
      if (name.length > 120) throw bad("That name is too long. Use 120 characters or fewer.");
      out.name = name;
    }
    if ("dob" in body) {
      if (body.dob === null || body.dob === "") out.dob = null;
      else if (!isDate(body.dob) || body.dob > addDays(utcDay(), 1) || body.dob < "1900-01-01") throw bad("Enter the date of birth as YYYY-MM-DD.");
      else out.dob = body.dob;
    }
    if ("sex" in body) out.sex = optional(body.sex, 40, "Sex");
    if ("phone" in body) out.phone = optional(body.phone, 40, "The phone number");
    if ("email" in body) {
      out.email = optional(body.email, 254, "The email address");
      if (out.email && !EMAIL_RE.test(out.email)) throw bad("Enter a valid email address for the patient, or leave it empty.");
    }
    if ("condition" in body) out.condition = optional(body.condition, 300, "The condition");
    return out;
  }

  function videoRequest(body, patient, uploadedBy, origin) {
    const exerciseId = text(body.exercise_id, 80);
    if (!exerciseId) throw bad("Say which exercise this video is for.");
    const type = typeof body.content_type === "string" ? body.content_type.split(";")[0].trim().toLowerCase() : "";
    if (!VIDEO_TYPES[type]) throw bad("Videos must be MP4, MOV or WebM files.");
    const size = Number(body.size_bytes);
    if (!Number.isFinite(size) || size <= 0) throw bad("The video file is empty.");
    if (size > MAX_VIDEO_BYTES) throw new HttpError(413, "too_large", "That video is larger than 40 MB. Record a shorter one or lower the quality.");
    const existing = [...state.videos.values()].filter((v) => v.patient_id === patient.id);
    if (existing.length >= MAX_VIDEOS_PER_PATIENT) throw new HttpError(409, "video_limit", "This patient already has 12 videos. Delete one before adding another.");
    if (uploadedBy === "patient" && existing.filter((v) => v.uploaded_by === "patient").length >= MAX_PORTAL_VIDEOS) {
      throw new HttpError(409, "video_limit", "You have already sent 6 videos. Ask your physiotherapist to remove one before adding another.");
    }
    const id = randomUUID();
    const v = {
      id, clinic_id: patient.clinic_id, patient_id: patient.id, exercise_id: exerciseId, title: text(body.title, 120), content_type: type, size_bytes: size,
      storage_path: `${patient.clinic_id}/${patient.id}/${id}.${VIDEO_TYPES[type]}`, uploaded_by: uploadedBy, status: "pending", created_at: nowIso(),
      upload_token: token(), play_token: token(), uploaded: false, bytes: null,
    };
    state.videos.set(id, v);
    return { video: { id }, upload: { url: `${origin}/__storage/upload/${id}?token=${v.upload_token}` } };
  }
  function markReady(v) {
    if (!v.uploaded) throw bad("The video file has not arrived yet. Send the file to the upload address first.");
    v.status = "ready";
  }

  function portalPatient(shareToken) {
    const patient = typeof shareToken === "string" && shareToken.length >= 8 ? [...state.patients.values()].find((p) => p.share_token && sameText(p.share_token, shareToken)) : null;
    if (!patient) throw new HttpError(404, "link_not_found", "This link no longer works. Ask your physiotherapist for a new one.");
    return patient;
  }
  function publishedPlan(patient) {
    const row = state.plans.get(patient.id);
    if (!row?.published) return null;
    return fault("publish") ? row.plan : row.published_plan;
  }

  // ---- routes

  const routes = [];
  const route = (method, pattern, auth, handler, opts = {}) => routes.push({ method, pattern, parts: pattern.split("/").filter(Boolean), auth, handler, key: `${method} ${pattern}`, ...opts });

  route("GET", "/health", "public", () => ({ ok: true, version: "mock", speech_provider: "soniox", writing_provider: "anthropic", mock: true }));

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
    const invite = typeof body.invite_code === "string" ? body.invite_code.trim() : "";
    const join = normaliseJoinCode(body.join_code);
    if (!invite && !join) throw bad("Enter an invite code to start a clinic, or a join code to join one.");
    if (invite && join) throw bad("Enter an invite code or a join code, not both.");
    let clinic = null;
    if (join) {
      clinic = [...state.clinics.values()].find((cl) => sameText(cl.join_code, join)) ?? null;
      if (!clinic) {
        await sleep(config.failDelayMs);
        throw new HttpError(403, "bad_join_code", "That join code is not correct. Ask your clinic owner for the current one.");
      }
    } else if (!sameText(invite, config.inviteCode)) {
      await sleep(config.failDelayMs);
      throw new HttpError(403, "bad_invite_code", "That invite code is not correct.");
    }
    let clinicName = typeof body.clinic_name === "string" ? body.clinic_name.replace(/\s+/g, " ").trim() : "";
    if (clinicName.length > 120) throw bad("That clinic name is too long. Use 120 characters or fewer.");
    authAttempt();
    if ([...state.practitioners.values()].some((p) => p.email === email)) throw new HttpError(409, "email_taken", "An account with this email address already exists. Sign in instead.");
    if (!clinicName) clinicName = `${name}'s clinic`.slice(0, 120);
    const owner = !clinic;
    clinic ??= createClinic(clinicName, false);
    const p = createAccount({ name, email, password, clinic, role: owner ? "owner" : "member" });
    audit(p, "signup", "practitioner", p.id);
    return { session: newSession(p), practitioner: practitionerAnswer(p) };
  });

  route("POST", "/auth/login", "public", async (c) => {
    const body = c.json();
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const wrong = new HttpError(401, "bad_login", "That email address and password do not match an account.");
    if (!email || !password) {
      await sleep(config.failDelayMs);
      throw wrong;
    }
    authAttempt();
    const p = [...state.practitioners.values()].find((x) => x.email === email);
    if (!p || !sameText(p.password, password)) {
      await sleep(config.failDelayMs);
      throw wrong;
    }
    audit(p, "login", "practitioner", p.id);
    return { session: newSession(p), practitioner: practitionerAnswer(p) };
  });

  route("POST", "/auth/refresh", "public", (c) => {
    const given = typeof c.json().refresh_token === "string" ? c.json().refresh_token.trim() : "";
    if (!given) throw bad("A refresh token is needed.");
    const p = state.practitioners.get(state.refreshTokens.get(given));
    if (!p) throw new HttpError(401, "unauthorised", "Your session has ended. Sign in again.");
    state.refreshTokens.delete(given); // refresh tokens are single use
    return { session: newSession(p) };
  });

  route("GET", "/me", "user", (c) => ({ practitioner: practitionerAnswer(c.who) }));
  route("PATCH", "/me", "user", (c) => {
    const name = typeof c.json().name === "string" ? c.json().name.replace(/\s+/g, " ").trim() : "";
    if (!name) throw bad("Enter your name.");
    if (name.length > 120) throw bad("That name is too long. Use 120 characters or fewer.");
    c.who.name = name;
    return { practitioner: practitionerAnswer(c.who) };
  });

  const clinicAnswer = (c) => ({ id: c.clinic.id, name: c.clinic.name, join_code: c.who.role === "owner" ? c.clinic.join_code : null });
  route("GET", "/clinic", "user", (c) => ({
    clinic: clinicAnswer(c),
    members: [...state.practitioners.values()].filter((p) => p.clinic_id === c.clinic.id).sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((p) => ({ id: p.id, name: p.name, email: p.email, role: p.role })),
  }));
  route("PATCH", "/clinic", "owner", (c) => {
    const name = typeof c.json().name === "string" ? c.json().name.replace(/\s+/g, " ").trim() : "";
    if (!name) throw bad("Enter a name for the clinic.");
    if (name.length > 120) throw bad("That clinic name is too long. Use 120 characters or fewer.");
    c.clinic.name = name;
    audit(c.who, "clinic_renamed", "clinic", c.clinic.id);
    return { clinic: clinicAnswer(c) };
  });
  route("POST", "/clinic/join-code", "owner", (c) => {
    c.clinic.join_code = joinCode();
    audit(c.who, "join_code_rotated", "clinic", c.clinic.id);
    return { join_code: c.clinic.join_code };
  });

  // Note formats
  const formatName = (v) => {
    const name = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
    if (!name) throw bad("Give the note format a name.");
    if (name.length > 80) throw bad("That name is too long. Use 80 characters or fewer.");
    return name;
  };
  route("GET", "/formats", "user", (c) => ({
    formats: [
      ...BUILTIN_FORMATS.map((f) => clone({ id: f.id, name: f.name, builtin: true, sections: f.sections })),
      ...[...state.formats.values()].filter((f) => f.clinic_id === c.clinic.id).sort((a, b) => a.created_at.localeCompare(b.created_at)).map(formatAnswer),
    ],
  }));
  route("POST", "/formats", "user", (c) => {
    const body = c.json();
    const row = { id: randomUUID(), clinic_id: c.clinic.id, name: formatName(body.name), sections: validateSections(body.sections), created_by: c.who.id, created_at: nowIso() };
    state.formats.set(row.id, row);
    audit(c.who, "format_created", "format", row.id);
    return { format: formatAnswer(row) };
  });
  route("PATCH", "/formats/:id", "user", (c) => {
    const row = need(state.formats, c.params.id, c.who, "note format");
    const body = c.json();
    const name = "name" in body ? formatName(body.name) : row.name;
    const sections = "sections" in body ? validateSections(body.sections) : row.sections;
    Object.assign(row, { name, sections });
    return { format: formatAnswer(row) };
  });
  route("DELETE", "/formats/:id", "user", (c) => {
    const row = need(state.formats, c.params.id, c.who, "note format");
    state.formats.delete(row.id);
    audit(c.who, "format_deleted", "format", row.id);
    return { ok: true };
  });

  // Patients
  route("GET", "/patients", "user", (c) => {
    const q = (c.query.get("q") ?? "").trim().toLowerCase();
    const rows = [...state.patients.values()]
      .filter((p) => (p.clinic_id === c.clinic.id || fault("tenancy")) && !p.archived_at)
      .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.condition ?? "").toLowerCase().includes(q))
      .map((p) => {
        const sessions = sessionsOf(p.id);
        const last = sessions.reduce((max, s) => (s.session_date > max ? s.session_date : max), "");
        const activity = sessions.reduce((max, s) => (s.updated_at > max ? s.updated_at : max), p.updated_at);
        return { activity, row: { id: p.id, name: p.name, dob: p.dob, condition: p.condition, sessions_count: sessions.length, last_session_date: last || null } };
      })
      .sort((a, b) => b.activity.localeCompare(a.activity))
      .slice(0, 200);
    return { patients: rows.map((r) => r.row) };
  });
  route("POST", "/patients", "user", (c) => {
    const fields = patientFields(c.json(), { creating: true });
    const p = {
      id: randomUUID(), clinic_id: c.clinic.id, name: fields.name, dob: fields.dob ?? null, sex: fields.sex ?? null, phone: fields.phone ?? null,
      email: fields.email ?? null, condition: fields.condition ?? null, memory: {}, share_token: null, archived_at: null, created_by: c.who.id,
      created_at: nowIso(), updated_at: nowIso(),
    };
    state.patients.set(p.id, p);
    audit(c.who, "patient_created", "patient", p.id);
    return { patient: patientAnswer(p) };
  });
  route("GET", "/patients/:id", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    return {
      patient: patientAnswer(p),
      sessions: sessionsOf(p.id).sort(newestFirst).map(sessionSummary),
      ...planAnswer(p.id),
      documents: [...state.documents.values()].filter((d) => d.patient_id === p.id).sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map((d) => ({ id: d.id, type: d.type, title: d.title, created_at: d.created_at })),
      videos: readyVideos(p.id).map((v) => videoAnswer(v, c.origin)),
      progress: progressOf(p.id, DETAIL_PROGRESS_DAYS).map((r) => ({ exercise_id: r.exercise_id, day: r.day, done: r.done, pain: r.pain, comment: r.comment ?? "" })),
    };
  });
  route("PATCH", "/patients/:id", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    const body = c.json();
    const fields = patientFields(body, { creating: false });
    if ("memory" in body) {
      if (!isObject(body.memory)) throw bad("The patient memory must be an object.");
      fields.memory = normaliseMemory(body.memory);
    }
    if ("archived" in body) {
      if (typeof body.archived !== "boolean") throw bad("archived must be true or false.");
      fields.archived_at = body.archived ? (p.archived_at ?? nowIso()) : null;
    }
    Object.assign(p, fields, { updated_at: nowIso() });
    return { patient: patientAnswer(p) };
  });
  route("DELETE", "/patients/:id", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    deletePatient(p.id);
    audit(c.who, "patient_deleted", "patient", p.id);
    return { ok: true };
  });

  // Sessions
  route("GET", "/sessions", "user", (c) => {
    const date = c.query.get("date") ?? utcDay();
    if (!isDate(date)) throw bad("Give the date as YYYY-MM-DD.");
    return {
      sessions: [...state.sessions.values()].filter((s) => (s.practitioner_id === c.who.id || fault("tenancy")) && s.session_date === date)
        .sort((a, b) => a.created_at.localeCompare(b.created_at)).map(sessionSummary),
    };
  });
  route("POST", "/sessions", "user", (c) => {
    const body = c.json();
    const patient = need(state.patients, body.patient_id, c.who, "patient");
    if (body.mode !== "live" && body.mode !== "dictation") throw bad("Choose live recording or dictation.");
    const format = formatOf(c.who, body.format_id);
    const date = body.session_date === undefined || body.session_date === null ? utcDay() : body.session_date;
    if (!isDate(date)) throw bad("Give the session date as YYYY-MM-DD.");
    const given = isObject(body.consent) && body.consent.given === true;
    if (body.mode === "live" && !given && !fault("consent")) {
      throw new HttpError(403, "consent_required", "A live session can only be recorded after the patient has agreed. Record their consent first.");
    }
    const s = {
      id: randomUUID(), clinic_id: c.clinic.id, patient_id: patient.id, practitioner_id: c.who.id, mode: body.mode, format_id: format.id, format,
      status: "open", consent: given ? { given: true, method: text(body.consent.method, 60) || "verbal", at: nowIso() } : null,
      session_date: date, duration_seconds: 0, note: null, needs_review: [], visit_summary: "", assistant: null,
      llm_provider: null, llm_model: null, stt_provider: null, signed_at: null, created_at: nowIso(), updated_at: nowIso(), segments: new Map(),
    };
    state.sessions.set(s.id, s);
    audit(c.who, "session_created", "session", s.id);
    return { session: sessionDetail(s) };
  });
  route("GET", "/sessions/:id", "user", (c) => ({ session: sessionDetail(need(state.sessions, c.params.id, c.who, "session")) }));
  route("PATCH", "/sessions/:id", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    notSigned(s);
    const body = c.json();
    const next = {};
    if ("format_id" in body) {
      next.format = formatOf(c.who, body.format_id);
      next.format_id = next.format.id;
    }
    if ("status" in body) {
      if (!SESSION_STATUSES.includes(body.status)) throw bad("That is not a session status.");
      if (body.status === "signed") throw bad("Sign the note with the sign action, not by changing its status.");
      if (body.status === "drafted" && !s.note && !body.note) throw bad("A session is drafted once its note has been written.");
      next.status = body.status;
    }
    if ("duration_seconds" in body) {
      const d = Number(body.duration_seconds);
      if (typeof body.duration_seconds !== "number" || !Number.isFinite(d) || d < 0 || d > 12 * 3600) throw bad("duration_seconds must be a number of seconds.");
      next.duration_seconds = d;
    }
    if ("note" in body) {
      if (body.note !== null && !isObject(body.note)) throw bad("The note must be an object with sections.");
      next.note = body.note === null ? null : normaliseNote(body.note, next.format ?? s.format);
    }
    if ("needs_review" in body) {
      if (!Array.isArray(body.needs_review)) throw bad("needs_review must be a list.");
      next.needs_review = textList(body.needs_review, 40, 600);
    }
    if ("visit_summary" in body) {
      if (typeof body.visit_summary !== "string") throw bad("The visit summary must be text.");
      next.visit_summary = body.visit_summary.trim().slice(0, 1200);
    }
    Object.assign(s, next, { updated_at: nowIso() });
    return { session: sessionDetail(s) };
  });
  route("DELETE", "/sessions/:id", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    deleteSession(s.id);
    audit(c.who, "session_deleted", "session", s.id);
    return { ok: true };
  });

  route("POST", "/sessions/:id/transcribe", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    notSigned(s);
    const seq = Number(c.query.get("seq") ?? "");
    if (c.query.get("seq") === null || c.query.get("seq") === "" || !Number.isInteger(seq) || seq < 0 || seq > 100000) throw bad("seq must be a whole number, starting at 0.");
    const start = c.query.has("start") ? Number(c.query.get("start")) : 0;
    if (!Number.isFinite(start) || start < 0 || start > 24 * 3600) throw bad("start must be the chunk's start time in seconds.");
    const record = { session: s.id, seq, start, dur: c.query.get("dur"), content_type: c.headers["content-type"] ?? "", bytes: c.rawSize, ok: false };
    state.chunks.push(record);
    if (state.chunks.length > 200) state.chunks.shift();
    let wav;
    try {
      if (c.tooLarge) throw new HttpError(413, "too_large", "The audio chunk is too large. Chunks must be 30 seconds or shorter.");
      wav = inspectWav(c.raw);
    } catch (err) {
      record.error = err.message;
      throw err instanceof HttpError ? err : bad(err.message);
    }
    const dur = c.query.has("dur") ? Number(c.query.get("dur")) : wav.seconds;
    if (!Number.isFinite(dur) || dur <= 0 || dur > MAX_CHUNK_SECONDS) {
      record.error = "dur out of range";
      throw bad("dur must be the chunk's length in seconds, 30 at most.");
    }
    Object.assign(record, { ok: true, seconds: wav.seconds });
    useAudio(c.who, wav.seconds);
    const said = cannedOutput.transcript(seq);
    s.segments.set(seq, { seq, start_ms: Math.round(start * 1000), dur_ms: Math.round(dur * 1000), text: said, provider: "fake" });
    if (s.status === "open") s.status = "recording";
    s.duration_seconds = Math.max(s.duration_seconds, Math.round((start + dur) * 1000) / 1000);
    s.stt_provider = "fake";
    s.updated_at = nowIso();
    return { seq, text: said, provider: "fake" };
  }, { raw: true, limit: MAX_AUDIO_BYTES });

  route("POST", "/sessions/:id/assist", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    notSigned(s);
    if (!transcriptOf(s)) throw new HttpError(422, "nothing_recorded", "Nothing has been recorded in this session yet.");
    useGeneration(c.who);
    const out = cannedOutput.assist({ transcript: transcriptOf(s), patient: briefOf(state.patients.get(s.patient_id)), format: s.format });
    s.assistant = { questions: textList(out.questions, 8), gaps: textList(out.gaps, 8), goals: textList(out.goals, 8), at_seq: Math.max(...s.segments.keys()) };
    return { assistant: clone(s.assistant) };
  });

  route("POST", "/sessions/:id/note", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    notSigned(s);
    const body = c.json();
    const format = body.format_id !== undefined && body.format_id !== null ? formatOf(c.who, body.format_id) : s.format;
    if (!transcriptOf(s)) throw new HttpError(422, "nothing_recorded", "Nothing has been recorded in this session yet. Record or dictate the session, then write the note.");
    useGeneration(c.who);
    const out = cannedOutput.note({ format, transcript: transcriptOf(s), patient: briefOf(state.patients.get(s.patient_id)), mode: s.mode });
    Object.assign(s, {
      format, format_id: format.id, note: normaliseNote(out.note, format), needs_review: textList(out.needs_review, 40, 600),
      visit_summary: text(out.visit_summary, 1200), status: "drafted", llm_provider: "fake", llm_model: "fake", updated_at: nowIso(),
    });
    audit(c.who, "note_written", "session", s.id);
    return { session: sessionDetail(s) };
  });

  route("POST", "/sessions/:id/sign", "user", (c) => {
    const s = need(state.sessions, c.params.id, c.who, "session");
    notSigned(s);
    if (!s.note || !s.note.sections.some((x) => x.lines.length)) throw new HttpError(409, "no_note", "Write the note before signing it.");
    useGeneration(c.who);
    const patient = state.patients.get(s.patient_id);
    patient.memory = normaliseMemory(cannedOutput.memory({ memory: normaliseMemory(patient.memory), note: clone(s.note), date: s.session_date, patient: briefOf(patient) }));
    patient.updated_at = nowIso();
    Object.assign(s, { status: "signed", signed_at: nowIso(), updated_at: nowIso() });
    audit(c.who, "note_signed", "session", s.id);
    return { session: sessionDetail(s) };
  });

  // Plan and exercises
  const ownVideo = (patient) => (id) => state.videos.get(id)?.patient_id === patient.id;
  route("POST", "/patients/:id/plan/generate", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    useGeneration(c.who);
    const row = state.plans.get(p.id) ?? { patient_id: p.id, clinic_id: p.clinic_id, plan: null, published: false, published_plan: null, published_at: null };
    const sessions = sessionsOf(p.id).filter((s) => s.note).sort((a, b) => -newestFirst(a, b)).map((s) => ({ date: s.session_date, note: clone(s.note) }));
    row.plan = normalisePlan(cannedOutput.plan({ patient: briefOf(p), sessions, current_plan: clone(row.plan) }), ownVideo(p));
    Object.assign(row, { updated_by: c.who.id, updated_at: nowIso() });
    state.plans.set(p.id, row);
    audit(c.who, "plan_generated", "patient", p.id);
    return planAnswer(p.id);
  });
  route("PUT", "/patients/:id/plan", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    const body = c.json();
    if (!isObject(body.plan)) throw bad("Send the plan to save.");
    const row = state.plans.get(p.id) ?? { patient_id: p.id, clinic_id: p.clinic_id, plan: null, published: false, published_plan: null, published_at: null };
    Object.assign(row, { plan: normalisePlan(body.plan, ownVideo(p)), updated_by: c.who.id, updated_at: nowIso() });
    state.plans.set(p.id, row);
    return planAnswer(p.id);
  });
  route("POST", "/patients/:id/plan/publish", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    const body = c.json();
    if (typeof body.published !== "boolean") throw bad("published must be true or false.");
    const row = state.plans.get(p.id);
    if (!row?.plan) throw bad("Write the plan before sharing it with the patient.");
    if (body.published) Object.assign(row, { published: true, published_plan: clone(row.plan), published_at: nowIso() });
    else Object.assign(row, { published: false, published_plan: null, published_at: null });
    audit(c.who, body.published ? "plan_published" : "plan_unpublished", "patient", p.id);
    return planAnswer(p.id);
  });
  route("POST", "/patients/:id/exercises/describe", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    const name = text(c.json().name, 200);
    if (!name) throw bad("Enter the name of the exercise.");
    if (name.length > 120) throw bad("That exercise name is too long. Use 120 characters or fewer.");
    useGeneration(c.who);
    const used = new Set((state.plans.get(p.id)?.plan?.exercises ?? []).map((e) => e.id));
    const out = normalisePlan({ exercises: [{ ...cannedOutput.exercise({ name, patient: briefOf(p) }), name, id: "", video_id: null }] }).exercises[0];
    return { exercise: { ...out, id: nextId("e", used) } };
  });

  // Documents
  route("POST", "/patients/:id/documents", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    const body = c.json();
    if (!DOCUMENT_TYPES.includes(body.type)) throw bad("Choose what kind of document to write.");
    const instructions = typeof body.instructions === "string" ? body.instructions.trim().slice(0, 2000) : "";
    if (body.type === "custom" && !instructions) throw bad("Say what the document should cover.");
    let session = null;
    if (body.session_id !== undefined && body.session_id !== null) {
      session = need(state.sessions, body.session_id, c.who, "session");
      if (session.patient_id !== p.id) throw bad("That session belongs to a different patient.");
    }
    useGeneration(c.who);
    const sessions = (session ? [session] : sessionsOf(p.id).filter((s) => s.note).sort((a, b) => -newestFirst(a, b))).map((s) => ({ date: s.session_date, note: clone(s.note) }));
    const out = cannedOutput.document({
      type: body.type, instructions, patient: briefOf(p), sessions, plan: clone(state.plans.get(p.id)?.plan ?? null),
      practitioner_name: c.who.name, clinic_name: c.clinic.name, date: utcDay(),
    });
    const d = {
      id: randomUUID(), clinic_id: c.clinic.id, patient_id: p.id, session_id: session?.id ?? null, type: body.type,
      title: text(out.title, 200) || "Document", body: String(out.body ?? "").slice(0, 40000), created_by: c.who.id, created_at: nowIso(), updated_at: nowIso(),
    };
    state.documents.set(d.id, d);
    audit(c.who, "document_created", "document", d.id);
    return { document: documentAnswer(d) };
  });
  route("GET", "/documents/:id", "user", (c) => ({ document: documentAnswer(need(state.documents, c.params.id, c.who, "document")) }));
  route("PATCH", "/documents/:id", "user", (c) => {
    const d = need(state.documents, c.params.id, c.who, "document");
    const body = c.json();
    if ("title" in body) {
      if (typeof body.title !== "string" || !body.title.trim()) throw bad("Give the document a title.");
      if (body.title.trim().length > 200) throw bad("That title is too long. Use 200 characters or fewer.");
      d.title = body.title.trim();
    }
    if ("body" in body) {
      if (typeof body.body !== "string") throw bad("The document text must be text.");
      if (body.body.length > 40000) throw bad("That document is too long to save.");
      d.body = body.body;
    }
    d.updated_at = nowIso();
    return { document: documentAnswer(d) };
  });
  route("DELETE", "/documents/:id", "user", (c) => {
    const d = need(state.documents, c.params.id, c.who, "document");
    state.documents.delete(d.id);
    return { ok: true };
  });

  // Patient link
  route("POST", "/patients/:id/share", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    if (fault("share-rotation") && p.share_token) return { share_token: p.share_token };
    p.share_token = token(24);
    audit(c.who, "link_created", "patient", p.id);
    return { share_token: p.share_token };
  });
  route("DELETE", "/patients/:id/share", "user", (c) => {
    const p = need(state.patients, c.params.id, c.who, "patient");
    p.share_token = null;
    audit(c.who, "link_removed", "patient", p.id);
    return { ok: true };
  });

  // Videos
  route("POST", "/patients/:id/videos", "user", (c) => videoRequest(c.json(), need(state.patients, c.params.id, c.who, "patient"), "practitioner", c.origin));
  route("POST", "/videos/:id/ready", "user", (c) => {
    const v = need(state.videos, c.params.id, c.who, "video");
    markReady(v);
    return { video: videoAnswer(v, c.origin) };
  });
  route("DELETE", "/videos/:id", "user", (c) => {
    const v = need(state.videos, c.params.id, c.who, "video");
    state.videos.delete(v.id);
    return { ok: true };
  });

  route("POST", "/day-summary", "user", (c) => {
    const date = c.json().date;
    if (!isDate(date)) throw bad("Give the date as YYYY-MM-DD.");
    const sessions = [...state.sessions.values()].filter((s) => s.practitioner_id === c.who.id && s.session_date === date).sort((a, b) => a.created_at.localeCompare(b.created_at));
    let summary = { headline: "No sessions on this day.", sessions: [], outstanding: [] };
    if (sessions.length) {
      useGeneration(c.who);
      const out = cannedOutput.daySummary({
        date, sessions: sessions.map((s) => ({ patient_name: state.patients.get(s.patient_id)?.name ?? "", status: s.status, note: clone(s.note), needs_review: [...s.needs_review] })),
      });
      summary = {
        headline: text(out.headline),
        sessions: (Array.isArray(out.sessions) ? out.sessions : []).filter(isObject).map((x) => ({ patient_name: text(x.patient_name, 120), one_line: text(x.one_line) })),
        outstanding: textList(out.outstanding),
      };
    }
    state.daySummaries.set(`${c.who.id}|${date}`, summary);
    return { date, summary: clone(summary), sessions_count: sessions.length };
  });

  // The patient's page: only what was published, never the clinical record.
  route("GET", "/portal/:token", "public", (c) => {
    const patient = portalPatient(c.params.token);
    const plan = publishedPlan(patient);
    const row = state.plans.get(patient.id);
    const author = state.practitioners.get(row?.updated_by) ?? state.practitioners.get(patient.created_by);
    const videos = readyVideos(patient.id);
    const out = {
      patient_first_name: patient.name.split(/\s+/)[0],
      clinic_name: state.clinics.get(patient.clinic_id)?.name ?? "",
      practitioner_name: author?.name ?? "",
      plan: plan ? {
        headline: plan.patient_view.headline, what_is_going_on: plan.patient_view.what_is_going_on, what_we_are_doing: [...plan.patient_view.what_we_are_doing],
        what_you_do: [...plan.patient_view.what_you_do], contact_us_if: [...plan.patient_view.contact_us_if],
        goals: plan.goals.map((g) => ({ text: g.text, status: g.status })),
        phases: plan.phases.map((ph) => ({ id: ph.id, name: ph.name, weeks: ph.weeks })), current_phase: plan.current_phase,
      } : null,
      exercises: plan ? plan.exercises.map((e) => ({
        id: e.id, name: e.name, sets: e.sets, reps: e.reps, hold_seconds: e.hold_seconds, frequency: e.frequency, instructions: [...e.instructions], cautions: e.cautions,
        videos: videos.filter((v) => v.exercise_id === e.id).map((v) => ({ id: v.id, url: videoUrl(v, c.origin), uploaded_by: v.uploaded_by })),
      })) : [],
      timeline: plan ? sessionsOf(patient.id).filter((s) => s.status === "signed" && s.visit_summary).sort(newestFirst).map((s) => ({ date: s.session_date, summary: s.visit_summary })) : [],
      progress: plan ? progressOf(patient.id, PORTAL_PROGRESS_DAYS).map((r) => ({ exercise_id: r.exercise_id, day: r.day, done: r.done, pain: r.pain })) : [],
    };
    if (fault("portal-leak")) {
      const last = sessionsOf(patient.id).sort(newestFirst)[0];
      out.timeline = sessionsOf(patient.id).sort(newestFirst).map((s) => ({ date: s.session_date, summary: s.visit_summary, note: clone(s.note) }));
      out.needs_review = last?.needs_review ?? [];
    }
    return out;
  });
  route("POST", "/portal/:token/progress", "public", (c) => {
    const patient = portalPatient(c.params.token);
    const body = c.json();
    const plan = publishedPlan(patient);
    if (!plan || !plan.exercises.some((e) => e.id === body.exercise_id)) throw bad("That exercise is not in your programme.");
    const today = utcDay();
    if (!isDate(body.day)) throw bad("Give the day as YYYY-MM-DD.");
    if (body.day > addDays(today, 1)) throw bad("That day is in the future.");
    if (body.day < addDays(today, -(PORTAL_PROGRESS_DAYS - 1))) throw bad("That day is too long ago to record.");
    if (typeof body.done !== "boolean") throw bad("Say whether the exercise was done.");
    let pain = null;
    if (body.pain !== undefined && body.pain !== null) {
      if (typeof body.pain !== "number" || !Number.isInteger(body.pain) || body.pain < 0 || body.pain > 10) throw bad("Pain is a whole number from 0 to 10.");
      pain = body.pain;
    }
    if (body.comment !== undefined && body.comment !== null && typeof body.comment !== "string") throw bad("The comment must be text.");
    const comment = typeof body.comment === "string" ? body.comment.trim().slice(0, 500) : "";
    state.progress.set(`${patient.id}|${body.exercise_id}|${body.day}`, {
      patient_id: patient.id, clinic_id: patient.clinic_id, exercise_id: body.exercise_id, day: body.day, done: body.done, pain, comment, created_at: nowIso(),
    });
    return { ok: true };
  });
  route("POST", "/portal/:token/videos", "public", (c) => {
    const patient = portalPatient(c.params.token);
    const body = c.json();
    const plan = publishedPlan(patient);
    if (!plan || !plan.exercises.some((e) => e.id === body.exercise_id)) throw bad("That exercise is not in your programme.");
    return videoRequest(body, patient, "patient", c.origin);
  });
  route("POST", "/portal/:token/videos/:id/ready", "public", (c) => {
    const patient = portalPatient(c.params.token);
    const v = UUID_RE.test(c.params.id) ? state.videos.get(c.params.id.toLowerCase()) : null;
    if (!v || v.patient_id !== patient.id || v.uploaded_by !== "patient") throw new HttpError(404, "not_found", "That video does not exist. It may have been deleted.");
    markReady(v);
    return { ok: true };
  });

  // Admin. The mock has no way to check a GitHub identity token, so it never accepts one.
  route("POST", "/admin/keys/check", "oidc", () => ({}));
  route("POST", "/admin/keys", "oidc", () => ({}));
  route("POST", "/admin/test-account", "admin", () => {
    authAttempt();
    const tag = randomBytes(5).toString("hex");
    const clinic = createClinic(`Test clinic ${tag}`, true);
    const password = `Mock-${token(12)}`;
    const p = createAccount({ name: `Test practitioner ${tag}`, email: `test-${tag}@physio-test.example`, password, clinic, role: "owner" });
    audit(p, "test_account_created", "clinic", clinic.id);
    return { email: p.email, password, clinic_id: clinic.id };
  });
  route("POST", "/admin/test-cleanup", "admin", (c) => {
    const body = c.json();
    let minutes = 60;
    if (body.older_than_minutes !== undefined && body.older_than_minutes !== null) {
      minutes = Number(body.older_than_minutes);
      if (typeof body.older_than_minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) throw bad("older_than_minutes must be a number, 0 or more.");
    }
    const before = Date.now() - minutes * 60000;
    let deleted = 0;
    for (const clinic of [...state.clinics.values()]) {
      if (!clinic.is_test || Date.parse(clinic.created_at) > before) continue;
      deleteClinic(clinic.id);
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
        if (r.parts[i].startsWith(":")) {
          try {
            params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
          } catch (_) {
            ok = false;
          }
        } else ok = r.parts[i] === parts[i];
      }
      if (ok) return { route: r, params };
    }
    return null;
  }

  async function authenticate(req, kind) {
    if (kind === "public") return null;
    const header = String(req.headers.authorization ?? "");
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] ?? "";
    if (kind === "oidc" || kind === "admin") {
      const given = String(req.headers["x-selftest-token"] ?? "").trim();
      if (kind === "admin" && given && sameText(given, config.selftestToken)) return null;
      await sleep(config.failDelayMs); // as the backend: slows down guessing
      throw new HttpError(401, "unauthorised", "This route needs an admin token.");
    }
    const entry = bearer ? state.tokens.get(bearer) : null;
    const who = entry && entry.expires_at > Date.now() / 1000 ? state.practitioners.get(entry.practitioner_id) : null;
    if (!who) throw new HttpError(401, "unauthorised", "Sign in to continue.");
    if (kind === "owner" && who.role !== "owner") throw new HttpError(403, "forbidden", "Only the clinic owner can do this.");
    return who;
  }

  // ---- test hooks

  /** Does a hook written as "POST /sessions/:id/note", "/sessions/:id/note" or "*" cover this request? */
  function hookCovers(spec, method, pattern, path) {
    const m = /^(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\S+)$/i.exec(String(spec).trim());
    if (!m) return false;
    if (m[1] && m[1].toUpperCase() !== method) return false;
    return m[2] === "*" || m[2] === pattern || m[2] === path;
  }
  const DEFAULT_CODES = { 400: "bad_request", 401: "unauthorised", 402: "credits_exhausted", 403: "forbidden", 404: "not_found", 409: "conflict", 413: "too_large", 422: "nothing_recorded", 429: "daily_limit", 500: "server_error", 502: "upstream_error", 503: "upstream_error" };
  function forcedError(status, code, message, retryAfter) {
    const s = Number(status);
    if (!Number.isInteger(s) || s < 400 || s > 599) return null;
    return new HttpError(s, code || DEFAULT_CODES[s] || "server_error", message || `The mock was told to fail this request with ${s}.`, retryAfter ? { "retry-after": String(retryAfter) } : null);
  }

  function stateReport() {
    const segments = [...state.sessions.values()].reduce((n, s) => n + s.segments.size, 0);
    return {
      mock: true,
      canned: { ...CANNED_SOURCES, used: { ...CANNED_FROM } },
      faults: [...config.faults],
      counts: {
        clinics: state.clinics.size, test_clinics: [...state.clinics.values()].filter((c) => c.is_test).length, practitioners: state.practitioners.size,
        tokens: state.tokens.size, formats: state.formats.size, patients: state.patients.size, sessions: state.sessions.size, segments,
        signed_sessions: [...state.sessions.values()].filter((s) => s.status === "signed").length, plans: state.plans.size,
        published_plans: [...state.plans.values()].filter((p) => p.published).length, documents: state.documents.size, videos: state.videos.size,
        ready_videos: [...state.videos.values()].filter((v) => v.status === "ready").length, progress: state.progress.size, audit: state.audit.length,
      },
      calls: Object.fromEntries([...state.callCounts].sort()),
      requests: state.calls.length ? state.calls.slice(-50) : [],
      chunks: state.chunks.slice(-20),
      usage: Object.fromEntries(state.usage),
      hooks: { latency: state.hooks.latency, fail: state.hooks.fail },
    };
  }

  function control(name, url) {
    const q = url.searchParams;
    if (name === "state") return stateReport();
    if (name === "latency") {
      const spec = q.get("route") ?? "*";
      const ms = Number(q.get("ms") ?? 0);
      state.hooks.latency = state.hooks.latency.filter((h) => h.route !== spec);
      if (ms > 0) state.hooks.latency.push({ route: spec, ms: Math.min(ms, 60000), times: q.has("times") ? Number(q.get("times")) : null });
      return { ok: true, latency: state.hooks.latency };
    }
    if (name === "fail") {
      const spec = q.get("route") ?? "*";
      const status = Number(q.get("status") ?? 500);
      if (!forcedError(status)) throw bad("status must be an HTTP error status, 400 to 599.");
      state.hooks.fail.push({ route: spec, status, code: q.get("code") ?? "", message: q.get("message") ?? "", retry_after: q.get("retry_after") ?? "", times: Math.max(1, Number(q.get("times") ?? 1) || 1) });
      return { ok: true, fail: state.hooks.fail };
    }
    if (name === "reset") {
      state.hooks.latency = [];
      state.hooks.fail = [];
      if (q.get("data") === "1") Object.assign(state, newState());
      return { ok: true };
    }
    throw new HttpError(404, "not_found", "No such mock control. Known: /__state, /__latency, /__fail, /__reset.");
  }

  // ---- HTTP plumbing

  function send(res, status, body, headers = {}) {
    if (res.headersSent) return;
    const payload = body === null || body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { ...CORS, "cache-control": "no-store", ...(payload ? { "content-type": "application/json; charset=utf-8" } : {}), ...headers });
    res.end(payload);
  }
  const sendError = (res, err) => {
    if (err instanceof HttpError) return send(res, err.status, { error: err.code, message: err.message }, err.headers ?? {});
    console.error("mock backend error:", err);
    return send(res, 500, { error: "server_error", message: "Something went wrong in the mock backend. This is a bug in the mock." });
  };

  /** Read a request body up to `limit` bytes. Past the limit the rest is read and thrown away. */
  function readBody(req, limit) {
    return new Promise((done, failed) => {
      const parts = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size <= limit) parts.push(chunk);
        else parts.length = 0;
        if (size > 4 * MAX_VIDEO_BYTES) req.destroy();
      });
      req.on("end", () => done({ bytes: size <= limit ? Buffer.concat(parts) : Buffer.alloc(0), size, tooLarge: size > limit }));
      req.on("error", failed);
      req.on("close", () => failed(new HttpError(400, "bad_request", "The request was cut off before it finished.")));
    });
  }

  async function api(req, res, url, path) {
    const method = req.method.toUpperCase();
    const started = performance.now();
    const match = matchRoute(method, path);
    const key = match?.route.key ?? `${method} (no route)`;
    const body = await readBody(req, match?.route.limit ?? MAX_JSON_BYTES);
    let status = 200;
    try {
      if (!match) throw new HttpError(404, "not_found", "No such route.");

      // Test hooks: latency first, then a forced failure, so a slow failure can be staged.
      const pattern = match.route.pattern;
      let delay = Number(req.headers["x-mock-latency"] ?? url.searchParams.get("__latency") ?? 0) || 0;
      for (const h of [...state.hooks.latency]) {
        if (!hookCovers(h.route, method, pattern, path)) continue;
        delay = Math.max(delay, h.ms);
        if (h.times !== null && --h.times <= 0) state.hooks.latency.splice(state.hooks.latency.indexOf(h), 1);
      }
      if (delay > 0) await sleep(Math.min(delay, 60000));
      const inline = String(req.headers["x-mock-fail"] ?? url.searchParams.get("__fail") ?? "");
      if (inline) {
        const [s, code] = inline.split(":");
        const forced = forcedError(s, code);
        if (forced) throw forced;
      }
      const armed = state.hooks.fail.find((h) => hookCovers(h.route, method, pattern, path));
      if (armed) {
        if (--armed.times <= 0) state.hooks.fail.splice(state.hooks.fail.indexOf(armed), 1);
        throw forcedError(armed.status, armed.code, armed.message, armed.retry_after);
      }

      const who = await authenticate(req, match.route.auth);
      const context = {
        method, path, url, query: url.searchParams, params: match.params, headers: req.headers, origin: `http://${req.headers.host}`,
        who, clinic: who ? state.clinics.get(who.clinic_id) : null, raw: body.bytes, rawSize: body.size, tooLarge: body.tooLarge,
        parsed: undefined,
        json() {
          if (this.parsed !== undefined) return this.parsed;
          if (body.tooLarge) throw new HttpError(413, "too_large", "That request is too large.");
          const source = body.bytes.toString("utf8").trim();
          if (!source) return (this.parsed = {});
          let value;
          try {
            value = JSON.parse(source);
          } catch (_) {
            throw bad("The request body is not valid JSON.");
          }
          if (!isObject(value)) throw bad("The request body must be a JSON object.");
          return (this.parsed = value);
        },
      };
      if (!match.route.raw && body.tooLarge) throw new HttpError(413, "too_large", "That request is too large.");
      const answer = await match.route.handler(context);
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
      let start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
      let end = range[1] && range[2] ? Number(range[2]) : bytes.length - 1;
      end = Math.min(end, bytes.length - 1);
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
    const v = UUID_RE.test(id ?? "") ? state.videos.get(id.toLowerCase()) : null;
    const given = url.searchParams.get("token") ?? "";
    if (action === "upload" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readBody(req, MAX_VIDEO_BYTES);
      if (!v || !sameText(v.upload_token, given)) return send(res, 400, { error: "invalid_upload", message: "This upload address is not valid, or the video was deleted." });
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (!VIDEO_TYPES[type]) return send(res, 415, { error: "invalid_mime_type", message: "Videos must be MP4, MOV or WebM files. Send the file with its content-type header." });
      if (body.tooLarge) return send(res, 413, { error: "too_large", message: "That video is larger than 40 MB." });
      if (!body.size) return send(res, 400, { error: "bad_request", message: "The upload was empty." });
      Object.assign(v, { uploaded: true, size_bytes: body.size, content_type: type, bytes: body.size <= KEEP_VIDEO_BYTES ? body.bytes : null });
      return send(res, 200, { Key: `physio-videos/${v.storage_path}` });
    }
    if (action === "video" && (req.method === "GET" || req.method === "HEAD")) {
      if (!v || v.status !== "ready" || !sameText(v.play_token, given)) return send(res, 404, { error: "not_found", message: "That video does not exist. It may have been deleted." });
      // A real video is played back as it was sent; anything else gets the playable placeholder.
      const b = v.bytes;
      const real = b && b.length > 12 && (b.toString("latin1", 4, 8) === "ftyp" || b.readUInt32BE(0) === 0x1a45dfa3);
      return real ? sendBytes(req, res, b, v.content_type) : sendBytes(req, res, PLACEHOLDER_VIDEO, "video/webm");
    }
    return send(res, 404, { error: "not_found", message: "No such storage address." });
  }

  async function staticFile(req, res, url) {
    if (!config.staticDir || (req.method !== "GET" && req.method !== "HEAD")) return send(res, 404, { error: "not_found", message: "No such route." });
    let relative;
    try {
      relative = normalize(decodeURIComponent(url.pathname));
    } catch (_) {
      return send(res, 400, { error: "bad_request", message: "That address is not valid." });
    }
    const root = config.staticDir.endsWith(sep) ? config.staticDir : config.staticDir + sep;
    let file = join(root, relative);
    if (!(file + sep).startsWith(root)) return send(res, 404, { error: "not_found", message: "No such file." });
    try {
      // Directories answer with their index.html, and /about answers with about.html, as on the live site.
      const info = await stat(file).catch(() => null);
      if (info?.isDirectory()) file = join(file, "index.html");
      else if (!info && !extname(file)) file += ".html";
      let data = await readFile(file);
      const ext = extname(file).toLowerCase();
      if (ext === ".html" && config.inject && /^\/physio(\/|$)/.test(url.pathname)) {
        // Point the physio app at this mock, with a same-origin script the site's Content-Security-Policy allows.
        data = Buffer.from(data.toString("utf8").replace(/<head>/i, '<head>\n    <script src="/__physio-mock.js"></script>'));
      }
      res.writeHead(200, { ...securityHeaders, "content-type": STATIC_TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store", "content-length": data.length });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (err) {
      const missing = err?.code === "ENOENT" || err?.code === "EISDIR" || err?.code === "ENOTDIR";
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
      if (/^\/__(state|latency|fail|reset)$/.test(local)) {
        await readBody(req, MAX_JSON_BYTES);
        return send(res, 200, control(local.slice(3), url));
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
    canned: CANNED_SOURCES,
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
  const mock = await startMock({
    port: Number(flag("port") ?? process.env.PORT ?? DEFAULT_PORT),
    staticDir: args.includes("--no-static") ? false : flag("static"),
    faults: flag("faults")?.split(",").map((s) => s.trim()).filter(Boolean),
    authLimit: authLimit > 0 ? { max: authLimit, windowSeconds: 300 } : null,
  });
  console.log(`Physio mock backend: ${mock.apiBase}`);
  if (mock.config.staticDir) console.log(`Physio app on the mock: ${mock.url}/physio/`);
  console.log(`Invite code ${MOCK_INVITE_CODE}; admin header x-selftest-token: ${MOCK_SELFTEST_TOKEN}`);
  console.log(`Canned output from: formats ${CANNED_SOURCES.formats}; writing ${CANNED_SOURCES.fake}`);
  for (const p of CANNED_SOURCES.problems) console.log(`  note: ${p}`);
  if (mock.config.faults.size) console.log(`DELIBERATE FAULTS ON: ${[...mock.config.faults].join(", ")}`);
  const stop = () => mock.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
