// AI Scribe for Physio backend: one Supabase Edge Function. Contract: docs/physio/SPEC.md.
//
// Public
//   GET    /health
//   POST   /auth/signup | /auth/login | /auth/refresh
//   GET    /portal/:token                      what the practitioner published, for the patient
//   POST   /portal/:token/progress             tick off an exercise, report pain
//   POST   /portal/:token/videos               ask for an upload address
//   POST   /portal/:token/videos/:id/ready     confirm the upload
// Signed in (Authorization: Bearer <access token>)
//   GET|PATCH /me            GET|PATCH /clinic            POST /clinic/join-code
//   GET|POST  /formats       PATCH|DELETE /formats/:id
//   GET|POST  /patients      GET|PATCH|DELETE /patients/:id
//   POST   /patients/:id/plan/generate   PUT /patients/:id/plan   POST /patients/:id/plan/publish
//   POST   /patients/:id/exercises/describe
//   POST   /patients/:id/documents       GET|PATCH|DELETE /documents/:id
//   POST|DELETE /patients/:id/share
//   POST   /patients/:id/videos          POST /videos/:id/ready   DELETE /videos/:id
//   GET|POST  /sessions      GET|PATCH|DELETE /sessions/:id
//   POST   /sessions/:id/transcribe | assist | note | sign
//   POST   /day-summary
// Admin (GitHub Actions identity token, or the self-test token where allowed)
//   POST   /admin/keys/check | /admin/keys | /admin/test-account | /admin/test-cleanup
//
// Three rules run through every handler:
//   Tenancy  every row belongs to a clinic. Records are loaded with loadPatient,
//            loadSession, loadDocument, loadVideo and loadFormat, which select by id AND
//            the caller's clinic_id and answer 404 for anything else.
//   Privacy  audio goes to the speech service and is never stored. Logs carry codes, ids
//            and upstream status numbers only.
//   Money    speech and model calls are counted against a daily cap per practitioner.

import { outcomeFields, outcomeScore, patientScores } from "./outcomes.ts";
import { HttpError, parseWav, timingSafeEqual } from "../scribe/util.ts";
import { drain, readBytes } from "./body.ts";
import {
  addAiUsage,
  addAudioUsage,
  audit,
  checkAudioCap,
  checkClinicCap,
  clearSecretCache,
  countGeneration,
  db,
  dbFail,
  errorsLastHour,
  getSecret,
  logError,
  type Row,
  setSecret,
  utcDay,
  VIDEO_BUCKET,
} from "./db.ts";
import {
  createAccount,
  forgetPractitioner,
  loadPractitioner,
  login,
  googleSignIn,
  googleFinish,
  connectGoogle,
  disconnectGoogle,
  signInProviders,
  newJoinCode,
  type Practitioner,
  practitionerAnswer,
  randomHex,
  randomToken,
  refresh,
  requireAdmin,
  changePassword,
  confirmTwoStep,
  ownerStopTwoStep,
  resetPassword,
  startTwoStep,
  stopTwoStep,
  verifyTwoStep,
  requireOwner,
  requirePractitioner,
  signup,
  sleep,
} from "./auth.ts";
import { checkSarvamKey } from "../scribe/sarvam.ts";
import { activeSpeechProvider, checkSonioxKey, speechReady, transcribe } from "./speech.ts";
import { FAKE_TRANSCRIPT_LINES, fakeNote } from "./fake.ts";
import {
  FRONT_DESK_PATIENT_FIELDS,
  frontDeskMay,
  hashToken,
  INVITE_DAYS,
  isRole,
  localDay,
  normaliseSettings,
  RESET_MINUTES,
  overlaps,
  seesPatient,
  settingsChange,
  twoStepSetupRoute,
  visitFields,
  visitRange,
  visitState,
} from "./org.ts";
import { BUILTIN_FORMATS, findBuiltin, type NoteFormat, validateSections } from "./formats.ts";
import { DOCUMENT_LABELS, isDocumentType, isEmptyNote, normaliseMemory, normaliseNote, normalisePlan } from "./prompts.ts";
import {
  type AiContext,
  type AiTask,
  assist,
  describeExercise,
  generateDocument,
  generateNote,
  generatePlan,
  type PatientBrief,
  summariseDay,
  updateMemory,
} from "./ai.ts";

const VERSION = "physio-1.11.0";

const MAX_JSON_BYTES = 400 * 1024;
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const MAX_CHUNK_SECONDS = 31; // 30 seconds, plus a little for the recorder cutting at a pause
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_VIDEOS_PER_PATIENT = 12;
const MAX_PORTAL_VIDEOS = 6;
const MAX_CLINIC_FORMATS = 50;
const MAX_DOCUMENT_CHARS = 40_000;
const SIGNED_URL_SECONDS = 60 * 60;
const STALE_UPLOAD_MS = 3 * 60 * 60 * 1000; // an upload address is good for two hours

const VIDEO_EXTENSIONS: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };

// ---------------------------------------------------------------- answers

/** The app's own site. Other sites' pages may not call this backend from a browser. */
const SITE_ORIGINS = new Set(["https://ai-scribe-alpha-nine.vercel.app"]);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/** The origin to allow for this request, or null: the site, a developer's own machine, or one named in PHYSIO_ALLOWED_ORIGINS. */
function allowedOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (SITE_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin)) return origin;
  const extra = (Deno.env.get("PHYSIO_ALLOWED_ORIGINS") ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return extra.includes(origin) ? origin : null;
}

/** Puts the cross-origin answer for this caller on a response. */
function withCors(req: Request, res: Response): Response {
  const origin = allowedOrigin(req.headers.get("origin"));
  if (origin) res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.append("Vary", "Origin");
  return res;
}

const CORS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, x-fake-ai, x-selftest-token",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function fail(status: number, code: string, message: string): Response {
  return json({ error: code, message }, status);
}

const bad = (message: string) => new HttpError(400, "bad_request", message);
const notFound = (what: string) => new HttpError(404, "not_found", `That ${what} does not exist. It may have been deleted.`);
const noRoute = () => new HttpError(404, "not_found", "There is nothing at this address.");
const alreadySigned = () => new HttpError(409, "already_signed", "This note is signed and can no longer be changed.");

// ---------------------------------------------------------------- reading requests

/** The JSON object in the body. No body at all is `{}`; anything that is not a JSON object is a 400. */
async function readJson(req: Request): Promise<Row> {
  const bytes = await readBytes(req, MAX_JSON_BYTES, () => new HttpError(413, "too_large", "That request is too large. Send less at once."));
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (_) {
    throw bad("The request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("The request body must be a JSON object.");
  return body as Row;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

function isDate(v: unknown): v is string {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** The UTC date `days` from today (negative for the past). */
function dayOffset(days: number): string {
  return utcDay(new Date(Date.now() + days * 86_400_000));
}

/**
 * An optional text field: undefined when it was not sent, null when it was sent empty,
 * otherwise the trimmed text. Text over `max` characters is refused, not cut.
 */
function optText(body: Row, key: string, max: number, label: string, multiline = false): string | null | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw bad(`${label} must be text.`);
  const s = multiline ? v.replace(/\r\n?/g, "\n").trim() : v.replace(/\s+/g, " ").trim();
  if (s.length > max) throw bad(`${label} is too long. Keep it to ${max} characters or fewer.`);
  return s || null;
}

function reqText(body: Row, key: string, max: number, label: string): string {
  const v = optText(body, key, max, label);
  if (!v) throw bad(`${label} is needed.`);
  return v;
}

function numberParam(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw bad(`${name} must be a number.`);
  return n;
}

/** The "check these" list as edited in the browser: text lines, trimmed, at most 40 of 600 characters. */
function reviewList(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad("needs_review must be a list.");
  const out: string[] = [];
  for (const item of v) {
    const s = typeof item === "string" ? item.replace(/\s+/g, " ").trim().slice(0, 600) : "";
    if (s && out.length < 40) out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------- tenancy: one loader per entity

/** Selects by id AND clinic. A record from another clinic looks exactly like one that does not exist. */
/**
 * Who is asking for a record: the signed-in person, whose view of patients follows the
 * clinic's rules (org.ts), or a bare clinic id for the patient link, admin routes and
 * the front desk's contact details, which have rules of their own.
 */
type Who = Practitioner | string;

async function loadOne(table: string, what: string, who: Who, id: string): Promise<Row> {
  if (!isUuid(id)) throw notFound(what);
  const clinicId = typeof who === "string" ? who : who.clinic_id;
  // For a therapist limited to their own patients, whose patient the record belongs to comes in the
  // same query (through the record's patient_id), instead of a second round trip.
  const joined = typeof who !== "string" && who.role === "member" && who.clinic.settings.own_patients_only && table !== "physio_patients";
  const { data, error } = await db().from(table).select(joined ? "*,of_patient:physio_patients!inner(practitioner_id)" : "*").eq("id", id).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw dbFail(`${table} read`, error);
  if (!data) throw notFound(what);
  const row = data as unknown as Row;
  if (joined) {
    const owner = (Array.isArray(row.of_patient) ? row.of_patient[0] : row.of_patient) as Row | null;
    delete row.of_patient;
    if (!seesPatient(who as Practitioner, (owner?.practitioner_id as string | null) ?? null)) throw notFound(what); // not theirs: as if it did not exist
  } else if (typeof who !== "string" && !(await seesRecord(who, table, row))) throw notFound(what);
  return row;
}

/** Whether a signed-in person may open a patient, or a session, letter or video that belongs to one. */
async function seesRecord(p: Practitioner, table: string, row: Row): Promise<boolean> {
  if (p.role === "owner") return true;
  if (table === "physio_patients") return seesPatient(p, row.practitioner_id as string | null);
  if (p.role === "member" && !p.clinic.settings.own_patients_only) return true;
  const { data, error } = await db().from("physio_patients").select("practitioner_id").eq("id", row.patient_id).eq("clinic_id", p.clinic_id).maybeSingle();
  if (error) throw dbFail("record patient read", error);
  return seesPatient(p, data?.practitioner_id ?? null);
}

const loadPatient = (who: Who, id: string) => loadOne("physio_patients", "patient", who, id);
const loadSession = (who: Who, id: string) => loadOne("physio_sessions", "session", who, id);
const loadDocument = (who: Who, id: string) => loadOne("physio_documents", "document", who, id);
const loadVideo = (who: Who, id: string) => loadOne("physio_videos", "video", who, id);
const loadFormat = (clinicId: string, id: string) => loadOne("physio_formats", "note format", clinicId, id);

/** The plan row of a patient who has already been loaded through loadPatient. */
async function loadPlanRow(clinicId: string, patientId: string): Promise<Row | null> {
  const { data, error } = await db().from("physio_plans").select("*").eq("patient_id", patientId).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw dbFail("plan read", error);
  return data ?? null;
}

/** The transcript pieces of a session that has already been loaded through loadSession. */
async function loadSegments(sessionId: string): Promise<Row[]> {
  const { data, error } = await db()
    .from("physio_segments")
    .select("seq,start_ms,dur_ms,text")
    .eq("session_id", sessionId)
    .order("seq", { ascending: true })
    .limit(5000);
  if (error) throw dbFail("segments read", error);
  return data ?? [];
}

/** One segment per line, in order, skipping chunks where nobody spoke. */
function transcriptOf(segments: Row[]): string {
  return segments.map((s) => String(s.text ?? "").trim()).filter(Boolean).join("\n");
}

async function touchPatient(clinicId: string, patientId: string): Promise<void> {
  // The list of patients is ordered by updated_at ("newest activity first").
  const { error } = await db().from("physio_patients").update({ updated_at: new Date().toISOString() }).eq("id", patientId).eq("clinic_id", clinicId);
  if (error) console.error(`patient touch failed: ${error.code ?? "?"}`);
}

// ---------------------------------------------------------------- shapes

const isEmptyPlan = (plan: unknown): boolean => !plan || typeof plan !== "object" || Array.isArray(plan) || Object.keys(plan as Row).length === 0;

function planAnswer(row: Row | null) {
  return {
    plan: row && !isEmptyPlan(row.plan) ? row.plan : null,
    published: row?.published === true,
    published_at: row?.published === true ? (row.published_at ?? null) : null,
    // When the saved plan last changed; compared with published_at to spot an unpublished edit.
    plan_updated_at: row && !isEmptyPlan(row.plan) ? (row.updated_at ?? null) : null,
  };
}

function exerciseIds(plan: unknown): Set<string> {
  const list = plan && typeof plan === "object" ? (plan as Row).exercises : null;
  const ids = new Set<string>();
  if (Array.isArray(list)) {
    for (const e of list) if (e && typeof e.id === "string" && e.id) ids.add(e.id);
  }
  return ids;
}

/** What the front desk gets back about a patient: who they are and how to reach them. */
function contactShape(row: Row) {
  return { id: row.id, name: row.name, dob: row.dob ?? null, sex: row.sex ?? null, phone: row.phone ?? null, email: row.email ?? null, practitioner_id: row.practitioner_id ?? null };
}

function patientShape(row: Row) {
  return {
    id: row.id,
    name: row.name,
    dob: row.dob ?? null,
    sex: row.sex ?? null,
    phone: row.phone ?? null,
    email: row.email ?? null,
    condition: row.condition ?? null,
    memory: normaliseMemory(row.memory),
    share_token: row.share_token ?? null,
    share_expires_at: row.share_token ? row.share_expires_at ?? null : null,
    practitioner_id: row.practitioner_id ?? null,
    archived: Boolean(row.archived_at),
    sample: Boolean(row.is_sample),
    created_at: row.created_at,
  };
}

/** Age in whole years, as text, for the model's brief. */
function ageOf(dob: unknown): string | null {
  if (!isDate(dob)) return null;
  const born = new Date(`${dob}T00:00:00Z`);
  const now = new Date();
  let years = now.getUTCFullYear() - born.getUTCFullYear();
  if (now.getUTCMonth() < born.getUTCMonth() || (now.getUTCMonth() === born.getUTCMonth() && now.getUTCDate() < born.getUTCDate())) years--;
  return years >= 0 && years < 130 ? String(years) : null;
}

function briefOf(patient: Row): PatientBrief {
  return {
    name: patient.name,
    age: ageOf(patient.dob),
    sex: patient.sex ?? null,
    condition: patient.condition ?? null,
    memory: normaliseMemory(patient.memory),
  };
}

function formatShape(row: Row): NoteFormat {
  return { id: row.id, name: row.name, builtin: false, sections: Array.isArray(row.sections) ? row.sections : [] };
}

const SUMMARY_COLUMNS = "id,patient_id,practitioner_id,mode,format_id,format,status,session_date,duration_seconds,needs_review,visit_summary,created_at";

function summaryShape(s: Row, patientName: string) {
  return {
    id: s.id,
    patient: { id: s.patient_id, name: patientName },
    mode: s.mode,
    format_id: s.format_id,
    format_name: typeof s.format?.name === "string" ? s.format.name : "",
    status: s.status,
    session_date: s.session_date,
    duration_seconds: Number(s.duration_seconds ?? 0),
    needs_review_count: Array.isArray(s.needs_review) ? s.needs_review.length : 0,
    visit_summary: s.visit_summary ?? "",
    created_at: s.created_at,
  };
}

/** SessionDetail for a session row that was loaded (or just written) under the caller's clinic. */
async function sessionAnswer(clinicId: string, s: Row): Promise<Row> {
  const [patient, practitioner, segments] = await Promise.all([
    db().from("physio_patients").select("id,name").eq("id", s.patient_id).eq("clinic_id", clinicId).maybeSingle(),
    db().from("physio_practitioners").select("id,name").eq("id", s.practitioner_id).eq("clinic_id", clinicId).maybeSingle(),
    loadSegments(s.id),
  ]);
  if (patient.error) throw dbFail("session patient read", patient.error);
  if (practitioner.error) throw dbFail("session practitioner read", practitioner.error);
  return {
    ...summaryShape(s, patient.data?.name ?? ""),
    practitioner: { id: s.practitioner_id, name: practitioner.data?.name ?? "" },
    format: s.format,
    consent: s.consent ?? null,
    segments: segments.map((g) => ({ seq: g.seq, start_ms: g.start_ms, dur_ms: g.dur_ms, text: g.text ?? "" })),
    note: s.note ?? null,
    needs_review: Array.isArray(s.needs_review) ? s.needs_review : [],
    assistant: s.assistant ?? null,
    llm_provider: s.llm_provider ?? "",
    llm_model: s.llm_model ?? "",
    stt_provider: s.stt_provider ?? "",
    signed_at: s.signed_at ?? null,
    transcript_deleted_at: s.transcript_deleted_at ?? null,
  };
}

function documentShape(row: Row, patientName?: string) {
  return {
    id: row.id,
    patient_id: row.patient_id,
    ...(patientName === undefined ? {} : { patient: { id: row.patient_id, name: patientName } }),
    session_id: row.session_id ?? null,
    type: row.type,
    title: row.title ?? "",
    body: row.body ?? "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---------------------------------------------------------------- stored videos

function bucket() {
  return db().storage.from(VIDEO_BUCKET);
}

/** Playback links (1 hour) for video rows. Only pass rows that are `ready`. */
async function signedVideoUrls(rows: Row[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (!rows.length) return urls;
  const { data, error } = await bucket().createSignedUrls(rows.map((r) => r.storage_path), SIGNED_URL_SECONDS);
  if (error) {
    console.error("video links failed: storage error");
    return urls;
  }
  for (const item of data ?? []) {
    const row = rows.find((r) => r.storage_path === item.path);
    if (row && item.signedUrl) urls.set(row.id, item.signedUrl);
  }
  return urls;
}

async function removeStoredVideos(paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await bucket().remove(paths.slice(i, i + 100));
    if (error) console.error("video removal failed: storage error");
  }
}

/** Is the file really in the bucket? Looks in the patient's folder for the exact file name. */
async function storedVideo(path: string): Promise<{ size: number | null } | null> {
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  const { data, error } = await bucket().list(path.slice(0, cut), { limit: 20, search: name });
  if (error) {
    console.error("video check failed: storage error");
    throw new HttpError(502, "upstream_error", "The upload could not be checked. Try again in a moment.");
  }
  const hit = (data ?? []).find((o) => o.name === name);
  if (!hit) return null;
  const size = Number((hit.metadata as Row | null)?.size);
  return { size: Number.isFinite(size) ? size : null };
}

/** Upload slots that were never used stop counting towards the limits after a few hours. */
async function purgeStaleUploads(clinicId: string, patientId: string): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_UPLOAD_MS).toISOString();
  const { data, error } = await db()
    .from("physio_videos")
    .select("id,storage_path")
    .eq("clinic_id", clinicId)
    .eq("patient_id", patientId)
    .eq("status", "pending")
    .lt("created_at", cutoff);
  if (error || !data?.length) return;
  await removeStoredVideos(data.map((v) => v.storage_path));
  await db().from("physio_videos").delete().eq("clinic_id", clinicId).eq("patient_id", patientId).in("id", data.map((v) => v.id));
}

/** Shared by the practitioner route and the portal route. `allowed` is the set of exercise ids a video may attach to. */
async function createVideoSlot(patient: Row, body: Row, by: "practitioner" | "patient", allowed: Set<string>): Promise<{ id: string; url: string }> {
  const exerciseId = reqText(body, "exercise_id", 80, "The exercise");
  if (!allowed.has(exerciseId)) {
    throw bad(by === "patient" ? "That exercise is not in your programme." : "That exercise is not in the saved plan. Save the plan, then add the video.");
  }
  const title = optText(body, "title", 120, "The title") ?? "";
  const contentType = typeof body.content_type === "string" ? body.content_type.trim().toLowerCase().split(";")[0].trim() : "";
  const ext = VIDEO_EXTENSIONS[contentType];
  if (!ext) throw bad("Videos must be MP4, MOV or WebM files.");
  const size = Number(body.size_bytes);
  if (!Number.isInteger(size) || size < 1) throw bad("size_bytes must be the size of the file in bytes.");
  if (size > MAX_VIDEO_BYTES) {
    throw new HttpError(413, "too_large", "That video is larger than 40 MB. Film a shorter clip, or lower the camera quality, and try again.");
  }

  await purgeStaleUploads(patient.clinic_id, patient.id);
  const { data: existing, error: countError } = await db()
    .from("physio_videos")
    .select("id,uploaded_by")
    .eq("clinic_id", patient.clinic_id)
    .eq("patient_id", patient.id);
  if (countError) throw dbFail("video count", countError);
  if ((existing ?? []).length >= MAX_VIDEOS_PER_PATIENT) {
    throw new HttpError(409, "video_limit", `There are already ${MAX_VIDEOS_PER_PATIENT} videos for this programme. Delete one to add another.`);
  }
  if (by === "patient" && (existing ?? []).filter((v) => v.uploaded_by === "patient").length >= MAX_PORTAL_VIDEOS) {
    throw new HttpError(409, "video_limit", `You have already sent ${MAX_PORTAL_VIDEOS} videos. Ask your physiotherapist to remove one first.`);
  }

  const id = crypto.randomUUID();
  const path = `${patient.clinic_id}/${patient.id}/${id}.${ext}`;
  const { error: insertError } = await db().from("physio_videos").insert({
    id,
    clinic_id: patient.clinic_id,
    patient_id: patient.id,
    exercise_id: exerciseId,
    title,
    storage_path: path,
    content_type: contentType,
    size_bytes: size,
    uploaded_by: by,
    status: "pending",
  });
  if (insertError) throw dbFail("video insert", insertError);
  const { data: signed, error: signError } = await bucket().createSignedUploadUrl(path);
  if (signError || !signed?.signedUrl) {
    console.error("video upload address failed: storage error");
    await db().from("physio_videos").delete().eq("id", id).eq("clinic_id", patient.clinic_id);
    throw new HttpError(502, "upstream_error", "The video could not be accepted just now. Try again in a moment.");
  }
  return { id, url: signed.signedUrl };
}

/** Marks a video `ready` once its file is in the bucket. Safe to call twice. */
async function markVideoReady(video: Row): Promise<Row> {
  if (video.status === "ready") return video;
  const stored = await storedVideo(video.storage_path);
  if (!stored) throw bad("The video file has not arrived yet. Send the file to the upload address first.");
  const patch: Row = { status: "ready" };
  if (stored.size !== null) patch.size_bytes = stored.size;
  const { data, error } = await db().from("physio_videos").update(patch).eq("id", video.id).eq("clinic_id", video.clinic_id).select("*").single();
  if (error) throw dbFail("video update", error);
  return data;
}

// ---------------------------------------------------------------- fake mode and the model context

/**
 * `x-fake-ai` counts only for a practitioner of a test clinic.
 *   "1"       speech and writing both return canned output; nothing is paid for
 *   "speech"  canned transcript lines, but the real writing model runs
 */
function faking(req: Request, p: Practitioner): { speech: boolean; ai: boolean } {
  if (!p.clinic.is_test) return { speech: false, ai: false };
  const value = (req.headers.get("x-fake-ai") ?? "").trim().toLowerCase();
  if (value === "1") return { speech: true, ai: true };
  if (value === "speech") return { speech: true, ai: false };
  return { speech: false, ai: false };
}

async function aiContext(fake: boolean): Promise<AiContext> {
  if (fake) return { sarvamKey: "", anthropicKey: null, fake: true };
  const [sarvamKey, anthropicKey] = await Promise.all([getSecret("sarvam_api_key"), getSecret("anthropic_api_key")]);
  if (!sarvamKey && !anthropicKey) throw new HttpError(500, "not_configured", "No writing service key is stored for this app.");
  const ctx: AiContext = { sarvamKey: sarvamKey ?? "", anthropicKey: anthropicKey ?? null, fake: false };
  // When Claude fails, patient text goes to a second company only if the operator has chosen that.
  ctx.fallback = (Deno.env.get("PHYSIO_WRITING_FALLBACK") ?? "").trim().toLowerCase() === "sarvam";
  // ANTHROPIC_MODEL sets one model for every task; PHYSIO_MODEL_NOTE, PHYSIO_MODEL_ASSIST and so on set one task.
  const model = Deno.env.get("ANTHROPIC_MODEL");
  if (model) ctx.anthropicModel = model;
  const each: Partial<Record<AiTask, string>> = {};
  for (const task of AI_TASKS) {
    const chosen = (Deno.env.get(`PHYSIO_MODEL_${task.toUpperCase()}`) ?? "").trim();
    if (chosen) each[task] = chosen;
  }
  if (Object.keys(each).length) ctx.anthropicModels = each;
  return ctx;
}

const AI_TASKS: AiTask[] = ["note", "plan", "document", "assist", "exercise", "day", "memory"];

/** For every drafting route: builds the context and counts one generation against today's cap (not in fake mode). */
async function startGeneration(req: Request, p: Practitioner): Promise<AiContext> {
  const fake = faking(req, p).ai;
  const ctx = await aiContext(fake);
  if (!fake) {
    const day = localDay(p.clinic.settings.timezone);
    await countGeneration(p.id, day);
    ctx.onUsage = (used) => addAiUsage(p.clinic_id, p.id, day, used);
  }
  return ctx;
}

// ---------------------------------------------------------------- health

async function health() {
  const [speech, ready, writing, errors] = await Promise.allSettled([activeSpeechProvider(), speechReady(), getSecret("anthropic_api_key"), errorsLastHour()]);
  return {
    ok: true,
    version: VERSION,
    speech_provider: speech.status === "fulfilled" ? speech.value : "unknown",
    // False until the speech service's key is stored: the app opens but cannot transcribe.
    speech_ready: ready.status === "fulfilled" ? ready.value : null,
    writing_provider: writing.status === "fulfilled" ? (writing.value ? "anthropic" : "sarvam") : "unknown",
    // Server errors logged in the last hour (null when the database could not be asked). The uptime check reads it.
    errors_last_hour: errors.status === "fulfilled" ? errors.value : null,
  };
}

// ---------------------------------------------------------------- me and clinic

async function freshPractitioner(p: Practitioner): Promise<Practitioner> {
  const now = await loadPractitioner(p.id, true);
  if (!now) throw new HttpError(401, "unauthorised", "Sign in to continue.");
  return now;
}

async function getMe(p: Practitioner) {
  return { practitioner: practitionerAnswer(await freshPractitioner(p)) };
}

async function patchMe(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const name = reqText(body, "name", 120, "Your name");
  const { error } = await db().from("physio_practitioners").update({ name }).eq("id", p.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("practitioner update", error);
  forgetPractitioner(p.id);
  return getMe(p);
}

async function getClinic(p: Practitioner) {
  // One wave: the person as they are now, the members, and (for an owner) each person's numbers.
  const [me, { data, error }, counted] = await Promise.all([
    freshPractitioner(p),
    db()
      .from("physio_practitioners")
      .select("id,name,email,role,suspended_at,last_login_at,two_step_at,created_at")
      .eq("clinic_id", p.clinic_id)
      .order("created_at", { ascending: true })
      .limit(500),
    p.role === "owner" ? db().rpc("physio_member_stats", { p_clinic: p.clinic_id }) : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  if (error) throw dbFail("members read", error);
  // Only the owner sees how much work each person has and when they last signed in.
  const stats = new Map<string, { patients: number; to_sign: number }>();
  if (me.role === "owner") {
    if (counted.error) throw dbFail("member stats", counted.error);
    for (const r of (counted.data ?? []) as Row[]) stats.set(r.practitioner_id as string, { patients: Number(r.patients), to_sign: Number(r.to_sign) });
  }
  return {
    clinic: practitionerAnswer(me).clinic,
    members: (data ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
      suspended: Boolean(m.suspended_at),
      two_step: Boolean(m.two_step_at),
      ...(me.role === "owner" ? { last_login_at: m.last_login_at ?? null, patients: stats.get(m.id)?.patients ?? 0, to_sign: stats.get(m.id)?.to_sign ?? 0 } : {}),
    })),
  };
}

async function patchClinic(req: Request, p: Practitioner) {
  requireOwner(p);
  const body = await readJson(req);
  const patch: Row = {};
  // The name is required unless settings are being changed on their own.
  if (body.name !== undefined || body.settings === undefined) patch.name = reqText(body, "name", 120, "The clinic name");
  let changed: string[] = [];
  if (body.settings !== undefined) {
    const change = settingsChange(body.settings);
    changed = Object.keys(change);
    const now = await freshPractitioner(p);
    // The owner cannot lock the clinic behind a step they have not taken themselves.
    if (change.require_two_step === true && !now.two_step) {
      throw new HttpError(409, "two_step_first", "Set up two-step sign-in for yourself first. Then you can require it of everyone.");
    }
    patch.settings = { ...now.clinic.settings, ...change };
  }
  const { error } = await db().from("physio_clinics").update(patch).eq("id", p.clinic_id);
  if (error) throw dbFail("clinic update", error);
  forgetPractitioner();
  if (changed.length) await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "clinic.settings", entity: "clinic", entity_id: p.clinic_id, meta: { changed } });
  return { clinic: practitionerAnswer(await freshPractitioner(p)).clinic };
}

async function newClinicJoinCode(p: Practitioner) {
  requireOwner(p);
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = newJoinCode();
    const { error } = await db().from("physio_clinics").update({ join_code: code }).eq("id", p.clinic_id);
    if (!error) {
      forgetPractitioner();
      await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "clinic.join_code", entity: "clinic", entity_id: p.clinic_id });
      return { join_code: code };
    }
    if (error.code !== "23505") throw dbFail("join code update", error); // 23505: another clinic drew the same code
  }
  throw new HttpError(500, "server_error", "Something went wrong on the server. Try again.");
}

// ---------------------------------------------------------------- note formats

async function listFormats(p: Practitioner) {
  const { data, error } = await db()
    .from("physio_formats")
    .select("id,name,sections,created_at")
    .eq("clinic_id", p.clinic_id)
    .order("created_at", { ascending: true })
    .limit(MAX_CLINIC_FORMATS);
  if (error) throw dbFail("formats read", error);
  return { formats: [...BUILTIN_FORMATS, ...(data ?? []).map(formatShape)] };
}

async function createFormat(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const name = reqText(body, "name", 80, "The format name");
  const sections = validateSections(body.sections);
  const { count, error: countError } = await db().from("physio_formats").select("id", { count: "exact", head: true }).eq("clinic_id", p.clinic_id);
  if (countError) throw dbFail("formats count", countError);
  if ((count ?? 0) >= MAX_CLINIC_FORMATS) throw bad(`A clinic can keep ${MAX_CLINIC_FORMATS} note formats of its own. Delete one to add another.`);
  const { data, error } = await db().from("physio_formats").insert({ clinic_id: p.clinic_id, name, sections, created_by: p.id }).select("*").single();
  if (error) throw dbFail("format insert", error);
  return { format: formatShape(data) };
}

/** Built-in formats are not rows a clinic owns, so there is nothing here to change or delete. */
function refuseBuiltin(id: string): void {
  if (findBuiltin(id)) throw new HttpError(404, "not_found", "Built-in note formats cannot be changed or deleted. Make your own format instead.");
}

async function patchFormat(req: Request, p: Practitioner, id: string) {
  refuseBuiltin(id);
  const existing = await loadFormat(p.clinic_id, id);
  const body = await readJson(req);
  const patch: Row = {};
  if (body.name !== undefined) patch.name = reqText(body, "name", 80, "The format name");
  if (body.sections !== undefined) patch.sections = validateSections(body.sections);
  if (!Object.keys(patch).length) return { format: formatShape(existing) };
  const { data, error } = await db().from("physio_formats").update(patch).eq("id", existing.id).eq("clinic_id", p.clinic_id).select("*").single();
  if (error) throw dbFail("format update", error);
  return { format: formatShape(data) };
}

async function deleteFormat(p: Practitioner, id: string) {
  refuseBuiltin(id);
  const existing = await loadFormat(p.clinic_id, id);
  // Sessions keep their own snapshot of the format, so past notes are unaffected.
  const { error } = await db().from("physio_formats").delete().eq("id", existing.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("format delete", error);
  return { ok: true };
}

/** A built-in id, or the UUID of one of this clinic's formats. Returns the snapshot stored on the session. */
async function resolveFormat(clinicId: string, formatId: unknown): Promise<NoteFormat> {
  const id = typeof formatId === "string" ? formatId.trim() : "";
  if (!id) throw bad("Choose a note format.");
  const builtin = findBuiltin(id);
  if (builtin) return { id: builtin.id, name: builtin.name, builtin: true, sections: builtin.sections };
  const unknown = () => bad("That note format does not exist. Choose another.");
  if (!isUuid(id)) throw unknown();
  const { data, error } = await db().from("physio_formats").select("id,name,sections").eq("id", id).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw dbFail("format read", error);
  if (!data) throw unknown();
  return formatShape(data);
}

// ---------------------------------------------------------------- patients

/** Session count and latest session date per patient, for the patient list. */
async function sessionCounts(clinicId: string, patientIds: string[]): Promise<Map<string, { count: number; last: string | null }>> {
  const out = new Map<string, { count: number; last: string | null }>();
  if (!patientIds.length) return out;
  const narrow = patientIds.length <= 30; // few enough ids to put in the query
  const page = 1000; // the database answers at most 1000 rows at a time
  let total = Infinity;
  for (let from = 0; from < total && from < 30 * page; ) {
    let query = db().from("physio_sessions").select("patient_id,session_date", { count: "exact" }).eq("clinic_id", clinicId);
    if (narrow) query = query.in("patient_id", patientIds);
    const { data, error, count } = await query.order("id", { ascending: true }).range(from, from + page - 1);
    if (error) throw dbFail("session counts", error);
    for (const s of data ?? []) {
      const entry = out.get(s.patient_id) ?? { count: 0, last: null };
      entry.count++;
      if (!entry.last || s.session_date > entry.last) entry.last = s.session_date;
      out.set(s.patient_id, entry);
    }
    if (!data?.length) break;
    total = count ?? 0;
    from += data.length;
  }
  return out;
}

async function listPatients(url: URL, p: Practitioner) {
  // % _ * are wildcards in the name search, so they are dropped from what was typed.
  const q = (url.searchParams.get("q") ?? "").replace(/[%_*\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  let query = db().from("physio_patients").select("id,name,dob,condition,practitioner_id,archived_at,updated_at").eq("clinic_id", p.clinic_id);
  // A therapist limited to their own patients gets only those. The owner and the front desk may narrow to one therapist.
  const therapist = url.searchParams.get("therapist");
  if (p.role === "member" && p.clinic.settings.own_patients_only) query = query.eq("practitioner_id", p.id);
  else if (therapist) {
    if (!isUuid(therapist)) throw bad("Choose a therapist to list patients for.");
    query = query.eq("practitioner_id", therapist);
  }
  const frontDesk = p.role === "front_desk";
  // Archived patients are hidden from the list. `?archived=1` brings them back (marked `archived: true`).
  if (url.searchParams.get("archived") !== "1") query = query.is("archived_at", null);
  if (q) query = query.ilike("name", `%${q}%`);
  const { data, error } = await query.order("updated_at", { ascending: false }).limit(200);
  if (error) throw dbFail("patients read", error);
  const rows = data ?? [];
  // The front desk sees who the patients are, not what they are treated for.
  const counts = frontDesk ? new Map<string, { count: number; last: string | null }>() : await sessionCounts(p.clinic_id, rows.map((r) => r.id));
  return {
    patients: rows.map((r) => ({
      id: r.id,
      name: r.name,
      dob: r.dob ?? null,
      condition: frontDesk ? null : r.condition ?? null,
      practitioner_id: r.practitioner_id ?? null,
      sessions_count: counts.get(r.id)?.count ?? 0,
      last_session_date: counts.get(r.id)?.last ?? null,
      archived: Boolean(r.archived_at),
    })),
  };
}

/** Validates the patient fields present in `body`. On create the name is required. */
function patientFields(body: Row, creating: boolean): Row {
  const out: Row = {};
  if (creating || body.name !== undefined) out.name = reqText(body, "name", 120, "The patient's name");
  if (body.dob !== undefined) {
    if (body.dob === null || body.dob === "") out.dob = null;
    else if (!isDate(body.dob) || body.dob < "1900-01-01" || body.dob > dayOffset(1)) throw bad("Enter the date of birth as YYYY-MM-DD.");
    else out.dob = body.dob;
  }
  const sex = optText(body, "sex", 40, "Sex");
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

async function createPatient(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const fields = patientFields(body, true);
  if (p.role === "front_desk") delete fields.condition;
  // A therapist's new patient is their own. The owner may name another therapist; the front desk must name one.
  let therapistId = p.id;
  if (p.role !== "member" && body.practitioner_id !== undefined && body.practitioner_id !== null) therapistId = (await requireTherapist(p.clinic_id, body.practitioner_id)).id as string;
  else if (p.role === "front_desk") throw bad("Choose the therapist for this patient.");
  const { data, error } = await db()
    .from("physio_patients")
    .insert({ ...fields, clinic_id: p.clinic_id, created_by: p.id, practitioner_id: therapistId, memory: normaliseMemory(null) })
    .select("*")
    .single();
  if (error) throw dbFail("patient insert", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "patient.create", entity: "patient", entity_id: data.id });
  return { patient: p.role === "front_desk" ? contactShape(data) : patientShape(data) };
}

async function patchPatient(req: Request, p: Practitioner, id: string) {
  const frontDesk = p.role === "front_desk";
  // The front desk reaches any patient of the clinic, but only their contact details.
  const existing = await loadPatient(frontDesk ? p.clinic_id : p, id);
  const body = await readJson(req);
  if (frontDesk) {
    const extra = Object.keys(body).find((key) => !FRONT_DESK_PATIENT_FIELDS.includes(key));
    if (extra) throw new HttpError(403, "forbidden", "The front desk can change a patient's name, contact details and therapist only.");
  }
  const patch = patientFields(body, false);
  if (body.practitioner_id !== undefined && body.practitioner_id !== existing.practitioner_id) {
    if (p.role === "member") throw new HttpError(403, "forbidden", "Only the owner or the front desk can move a patient to another therapist.");
    patch.practitioner_id = (await requireTherapist(p.clinic_id, body.practitioner_id)).id;
  }
  if (body.memory !== undefined) {
    if (!body.memory || typeof body.memory !== "object" || Array.isArray(body.memory)) throw bad("memory must be an object.");
    patch.memory = normaliseMemory(body.memory);
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean") throw bad("archived must be true or false.");
    if (body.archived !== Boolean(existing.archived_at)) patch.archived_at = body.archived ? new Date().toISOString() : null;
  }
  if (!Object.keys(patch).length) return { patient: frontDesk ? contactShape(existing) : patientShape(existing) };
  const { data, error } = await db().from("physio_patients").update(patch).eq("id", existing.id).eq("clinic_id", p.clinic_id).select("*").single();
  if (error) throw dbFail("patient update", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "patient.update", entity: "patient", entity_id: existing.id, meta: { fields: Object.keys(patch) } });
  return { patient: frontDesk ? contactShape(data) : patientShape(data) };
}

async function deletePatient(p: Practitioner, id: string) {
  const existing = await loadPatient(p, id);
  const { data: videos, error: videoError } = await db().from("physio_videos").select("storage_path").eq("clinic_id", p.clinic_id).eq("patient_id", existing.id);
  if (videoError) throw dbFail("patient videos read", videoError);
  const { data: files, error: fileError } = await db().from("physio_files").select("storage_path").eq("clinic_id", p.clinic_id).eq("patient_id", existing.id);
  if (fileError) throw dbFail("patient files read", fileError);
  // Sessions, segments, plan, documents, video and file rows and progress go with the patient (cascade).
  const { error } = await db().from("physio_patients").delete().eq("id", existing.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("patient delete", error);
  await removeStoredVideos((videos ?? []).map((v) => v.storage_path));
  await removeStoredFiles((files ?? []).map((f) => f.storage_path));
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "patient.delete", entity: "patient", entity_id: existing.id, meta: { videos: videos?.length ?? 0 } });
  return { ok: true };
}

async function patientDetail(p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const clinicId = p.clinic_id;
  // Everything on the record is read in one wave; the video links follow the video rows within it.
  const videosAndLinks = db().from("physio_videos").select("id,exercise_id,title,uploaded_by,storage_path,created_at").eq("clinic_id", clinicId).eq("patient_id", patient.id)
    .eq("status", "ready").order("created_at", { ascending: true })
    .then(async (found) => ({ found, urls: found.error ? new Map<string, string>() : await signedVideoUrls(found.data ?? []) }));
  const [sessions, planRow, documents, video, progress, files, outcomes] = await Promise.all([
    db().from("physio_sessions").select(SUMMARY_COLUMNS).eq("clinic_id", clinicId).eq("patient_id", patient.id)
      .order("session_date", { ascending: false }).order("created_at", { ascending: false }).limit(200),
    loadPlanRow(clinicId, patient.id),
    db().from("physio_documents").select("id,type,title,created_at").eq("clinic_id", clinicId).eq("patient_id", patient.id)
      .order("created_at", { ascending: false }).limit(200),
    videosAndLinks,
    db().from("physio_progress").select("exercise_id,day,done,pain,comment").eq("clinic_id", clinicId).eq("patient_id", patient.id)
      .gte("day", dayOffset(-27)).order("day", { ascending: false }).limit(1000),
    patientFiles(clinicId, patient.id),
    patientOutcomes(clinicId, patient.id),
    audit({ clinic_id: clinicId, practitioner_id: p.id, action: "patient.view", entity: "patient", entity_id: patient.id }),
  ]);
  const videos = video.found;
  const urls = video.urls;
  if (sessions.error) throw dbFail("patient sessions read", sessions.error);
  if (documents.error) throw dbFail("patient documents read", documents.error);
  if (videos.error) throw dbFail("patient videos read", videos.error);
  if (progress.error) throw dbFail("patient progress read", progress.error);
  return {
    patient: patientShape(patient),
    files,
    outcomes,
    sessions: (sessions.data ?? []).map((s: Row) => summaryShape(s, patient.name)),
    ...planAnswer(planRow),
    documents: (documents.data ?? []).map((d) => ({ id: d.id, type: d.type, title: d.title ?? "", created_at: d.created_at })),
    videos: (videos.data ?? []).map((v) => ({
      id: v.id,
      exercise_id: v.exercise_id,
      title: v.title ?? "",
      uploaded_by: v.uploaded_by,
      url: urls.get(v.id) ?? "",
      created_at: v.created_at,
    })),
    progress: (progress.data ?? []).map((g) => ({ exercise_id: g.exercise_id, day: g.day, done: g.done === true, pain: g.pain ?? null, comment: g.comment ?? "" })),
  };
}

// ---------------------------------------------------------------- patient link

async function createShare(p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const token = randomToken(24); // 32 URL-safe characters, 192 bits
  const expires = new Date(Date.now() + p.clinic.settings.link_days * 86_400_000).toISOString();
  const { error } = await db()
    .from("physio_patients")
    .update({ share_token: token, share_created_at: new Date().toISOString(), share_expires_at: expires })
    .eq("id", patient.id)
    .eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("share update", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "share.create", entity: "patient", entity_id: patient.id });
  return { share_token: token, share_expires_at: expires };
}

async function revokeShare(p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const { error } = await db().from("physio_patients").update({ share_token: null, share_created_at: null, share_expires_at: null }).eq("id", patient.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("share revoke", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "share.revoke", entity: "patient", entity_id: patient.id });
  return { ok: true };
}

// ---------------------------------------------------------------- sessions

async function listSessions(url: URL, p: Practitioner) {
  const date = url.searchParams.get("date") || localDay(p.clinic.settings.timezone);
  if (!isDate(date)) throw bad("Enter the date as YYYY-MM-DD.");
  const { data, error } = await db()
    .from("physio_sessions")
    .select(SUMMARY_COLUMNS)
    .eq("clinic_id", p.clinic_id)
    .eq("practitioner_id", p.id)
    .eq("session_date", date)
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw dbFail("sessions read", error);
  const rows: Row[] = data ?? [];
  const names = await patientNames(p.clinic_id, rows.map((s) => s.patient_id));
  return { sessions: rows.map((s) => summaryShape(s, names.get(s.patient_id) ?? "")) };
}

async function patientNames(clinicId: string, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const { data, error } = await db().from("physio_patients").select("id,name").eq("clinic_id", clinicId).in("id", unique.slice(i, i + 100));
    if (error) throw dbFail("patient names read", error);
    for (const row of data ?? []) names.set(row.id, row.name);
  }
  return names;
}

async function createSession(req: Request, p: Practitioner) {
  const body = await readJson(req);
  // The patient must belong to the caller's clinic.
  const patient = await loadPatient(p, typeof body.patient_id === "string" ? body.patient_id : "");
  const mode = body.mode;
  if (mode !== "live" && mode !== "dictation") throw bad("mode must be live or dictation.");
  const format = await resolveFormat(p.clinic_id, body.format_id);
  let sessionDate = localDay(p.clinic.settings.timezone);
  if (body.session_date !== undefined && body.session_date !== null && body.session_date !== "") {
    if (!isDate(body.session_date)) throw bad("Enter the session date as YYYY-MM-DD.");
    sessionDate = body.session_date;
  }
  const given = body.consent && typeof body.consent === "object" && !Array.isArray(body.consent) ? (body.consent as Row) : null;
  // A live session records the patient, so it cannot exist without their recorded consent.
  if (mode === "live" && given?.given !== true) {
    throw new HttpError(403, "consent_required", "A live session can only be recorded after the patient has agreed. Record their consent first.");
  }
  let consent: Row | null = null;
  if (given?.given === true) {
    const method = typeof given.method === "string" ? given.method.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    consent = { given: true, method: method || "verbal", at: new Date().toISOString() };
  }
  const { data, error } = await db()
    .from("physio_sessions")
    .insert({
      clinic_id: p.clinic_id,
      patient_id: patient.id,
      practitioner_id: p.id,
      mode,
      format_id: format.id,
      format,
      status: "open",
      consent,
      session_date: sessionDate,
    })
    .select("*")
    .single();
  if (error) throw dbFail("session insert", error);
  const [session] = await Promise.all([
    sessionAnswer(p.clinic_id, data),
    touchPatient(p.clinic_id, patient.id),
    linkVisit(p, body.appointment_id, patient.id, data.id),
    audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "session.create", entity: "session", entity_id: data.id, meta: { mode, format_id: format.id } }),
  ]);
  return { session };
}

async function getSession(p: Practitioner, id: string) {
  return { session: await sessionAnswer(p.clinic_id, await loadSession(p, id)) };
}

/** Writes a session that is not signed. If it was signed in the meantime, answers 409. */
async function updateSession(clinicId: string, id: string, patch: Row): Promise<Row> {
  const { data, error } = await db()
    .from("physio_sessions")
    .update(patch)
    .eq("id", id)
    .eq("clinic_id", clinicId)
    .neq("status", "signed")
    .select("*")
    .maybeSingle();
  if (error) throw dbFail("session update", error);
  if (!data) throw alreadySigned();
  return data;
}

async function patchSession(req: Request, p: Practitioner, id: string) {
  const s = await loadSession(p, id);
  if (s.status === "signed") throw alreadySigned();
  const body = await readJson(req);
  const patch: Row = {};
  let format: NoteFormat = s.format;
  if (body.format_id !== undefined && body.format_id !== null && body.format_id !== s.format_id) {
    format = await resolveFormat(p.clinic_id, body.format_id);
    patch.format_id = format.id;
    patch.format = format;
  }
  if (body.note !== undefined) {
    if (!body.note || typeof body.note !== "object" || Array.isArray(body.note)) throw bad("note must be an object with sections.");
    patch.note = normaliseNote(body.note, format);
  }
  if (body.needs_review !== undefined) patch.needs_review = reviewList(body.needs_review);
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
    if (typeof body.duration_seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 24 * 3600) {
      throw bad("duration_seconds must be a number of seconds.");
    }
    patch.duration_seconds = Math.round(seconds * 10) / 10;
  }
  const updated = Object.keys(patch).length ? await updateSession(p.clinic_id, s.id, patch) : s;
  if (patch.note !== undefined) await logNoteEdit(p, s.id, s.patient_id);
  return { session: await sessionAnswer(p.clinic_id, updated) };
}

async function deleteSession(p: Practitioner, id: string) {
  const s = await loadSession(p, id);
  const { error } = await db().from("physio_sessions").delete().eq("id", s.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("session delete", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "session.delete", entity: "session", entity_id: s.id, meta: { status: s.status } });
  return { ok: true };
}

/**
 * Length of a chunk in seconds, measured from the WAV itself. Anything that is not
 * 16 kHz mono 16-bit WAV with audio in it is 400 `bad_audio`.
 */
function wavSeconds(wav: Uint8Array): number {
  let seconds = 0;
  try {
    const { sampleRate, channels, bitsPerSample, pcm } = parseWav(wav);
    if (sampleRate !== 16000 || channels !== 1 || bitsPerSample !== 16) throw new Error("unsupported");
    seconds = pcm.length / 32000; // 16,000 samples a second, two bytes each
  } catch (_) {
    throw new HttpError(400, "bad_audio", "That is not audio this app can read. Send 16 kHz mono 16-bit WAV.");
  }
  if (!(seconds > 0)) throw new HttpError(400, "bad_audio", "The audio chunk is empty.");
  return seconds;
}

async function transcribeChunk(req: Request, url: URL, p: Practitioner, id: string) {
  const s = await loadSession(p, id);
  if (s.status === "signed") throw alreadySigned();
  const seq = numberParam(url, "seq");
  if (seq === null || !Number.isInteger(seq) || seq < 0 || seq > 100_000) throw bad("seq must be a whole number, starting at 0.");
  const start = numberParam(url, "start") ?? 0;
  if (start < 0 || start > 24 * 3600) throw bad("start must be the number of seconds into the session.");
  const tooLong = () => bad("An audio chunk can be at most 30 seconds long.");
  const stated = numberParam(url, "dur");
  if (stated !== null && stated > MAX_CHUNK_SECONDS) throw tooLong();
  if (stated !== null && !(stated > 0)) throw bad("dur must be the length of the chunk in seconds.");

  const wav = await readBytes(req, MAX_AUDIO_BYTES, () => new HttpError(413, "too_large", "This audio chunk is too large. Send at most 30 seconds at a time."));
  const seconds = wavSeconds(wav);
  if (seconds > MAX_CHUNK_SECONDS) throw tooLong();

  const fake = faking(req, p).speech;
  if (!fake) {
    const day = localDay(p.clinic.settings.timezone);
    await Promise.all([checkClinicCap(p.clinic_id, day, p.clinic.settings.daily_audio_hours), checkAudioCap(p.id, day)]);
  }
  const result = await transcribe(wav, { fake, seq });
  // The cap counts what was actually sent, measured from the audio, not what the caller says.
  const counted = fake ? Promise.resolve() : addAudioUsage(p.id, seconds, localDay(p.clinic.settings.timezone));

  const duration = stated ?? seconds;
  // The session is written first: it answers 409 if the note was signed while the audio
  // was being transcribed, so no text is added to a signed session's transcript.
  const patch: Row = { stt_provider: result.provider };
  if (s.status === "open") patch.status = "recording";
  const end = Math.round((start + duration) * 10) / 10;
  if (end > Number(s.duration_seconds ?? 0)) patch.duration_seconds = end;
  await Promise.all([updateSession(p.clinic_id, s.id, patch), counted]);

  const { error } = await db().from("physio_segments").upsert(
    { session_id: s.id, seq, start_ms: Math.round(start * 1000), dur_ms: Math.round(duration * 1000), text: result.text, provider: result.provider },
    { onConflict: "session_id,seq" },
  );
  if (error) throw dbFail("segment upsert", error);
  return { seq, text: result.text, provider: result.provider };
}

async function assistSession(req: Request, p: Practitioner, id: string) {
  const s = await loadSession(p, id);
  if (s.status === "signed") throw alreadySigned();
  const segments = await loadSegments(s.id);
  const transcript = transcriptOf(segments);
  // Nothing said yet: nothing to suggest, and no model call to pay for.
  if (!transcript) throw new HttpError(400, "nothing_recorded", "Nothing has been transcribed for this session yet, so there is nothing to suggest.");
  const atSeq = Number(segments[segments.length - 1].seq);
  // Nothing new since the last look: the stored answer still stands, and costs nothing.
  if (s.assistant && typeof s.assistant === "object" && s.assistant.at_seq === atSeq) return { assistant: s.assistant };
  const patient = await loadPatient(p, s.patient_id);
  const ctx = await startGeneration(req, p);
  const out = await assist(ctx, { transcript, patient: briefOf(patient), format: s.format });
  const assistant = {
    questions: Array.isArray(out.value?.questions) ? out.value.questions : [],
    gaps: Array.isArray(out.value?.gaps) ? out.value.gaps : [],
    goals: Array.isArray(out.value?.goals) ? out.value.goals : [],
    at_seq: atSeq,
  };
  await updateSession(p.clinic_id, s.id, { assistant });
  return { assistant };
}

async function writeNote(req: Request, p: Practitioner, id: string) {
  let s = await loadSession(p, id);
  if (s.status === "signed") throw alreadySigned();
  const body = await readJson(req);
  if (body.format_id !== undefined && body.format_id !== null && body.format_id !== "" && body.format_id !== s.format_id) {
    const format = await resolveFormat(p.clinic_id, body.format_id);
    s = await updateSession(p.clinic_id, s.id, { format_id: format.id, format });
  }
  const transcript = transcriptOf(await loadSegments(s.id));
  if (!transcript) {
    throw new HttpError(400, "nothing_recorded", "Nothing has been transcribed for this session yet, so there is no note to write. Record or dictate first.");
  }
  const patient = await loadPatient(p, s.patient_id);
  const ctx = await startGeneration(req, p);
  const out = await generateNote(ctx, { format: s.format, transcript, patient: briefOf(patient), mode: s.mode });
  const updated = await updateSession(p.clinic_id, s.id, {
    note: normaliseNote(out.value.note, s.format),
    needs_review: Array.isArray(out.value.needs_review) ? out.value.needs_review : [],
    visit_summary: typeof out.value.visit_summary === "string" ? out.value.visit_summary : "",
    status: "drafted",
    llm_provider: out.provider,
    llm_model: out.model,
  });
  await touchPatient(p.clinic_id, patient.id);
  return { session: await sessionAnswer(p.clinic_id, updated) };
}

async function signSession(req: Request, p: Practitioner, id: string) {
  const s = await loadSession(p, id);
  if (s.status === "signed") throw alreadySigned();
  if (!s.note || typeof s.note !== "object" || isEmptyNote(s.note)) {
    throw new HttpError(400, "no_note", "There is no note to sign yet. Write the note first.");
  }
  const signed = await updateSession(p.clinic_id, s.id, { status: "signed", signed_at: new Date().toISOString() });

  // The signed note feeds the patient's running memory. If that fails the note is still signed.
  let memoryUpdated = false;
  try {
    const patient = await loadPatient(p, signed.patient_id);
    // A paid model call like any other, so it counts against the daily cap. Past the cap
    // the note is still signed; only the memory update is skipped.
    const ctx = await startGeneration(req, p);
    const out = await updateMemory(ctx, { memory: normaliseMemory(patient.memory), note: signed.note, date: signed.session_date, patient: briefOf(patient) });
    // Passing the memory as it was keeps every earlier precaution and progress entry, whatever the model returned.
    const memory = normaliseMemory(out.value, normaliseMemory(patient.memory));
    const { error } = await db().from("physio_patients").update({ memory }).eq("id", patient.id).eq("clinic_id", p.clinic_id);
    if (error) throw dbFail("memory update", error);
    memoryUpdated = true;
  } catch (err) {
    console.error(`memory update failed for session ${signed.id}: ${err instanceof HttpError ? `${err.status} ${err.code}` : "error"}`);
  }
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "session.sign", entity: "session", entity_id: signed.id, meta: { memory_updated: memoryUpdated } });
  return { session: await sessionAnswer(p.clinic_id, signed) };
}

// ---------------------------------------------------------------- plan and exercises

async function savePlanRow(clinicId: string, patientId: string, plan: unknown, by: string): Promise<Row> {
  // Only these columns are written, so what is published stays exactly as it was.
  const { data, error } = await db()
    .from("physio_plans")
    .upsert({ patient_id: patientId, clinic_id: clinicId, plan, updated_by: by, updated_at: new Date().toISOString() }, { onConflict: "patient_id" })
    .select("*")
    .single();
  if (error) throw dbFail("plan save", error);
  return data;
}

/** A plan may only point at videos that belong to this patient. */
async function dropForeignVideoIds(clinicId: string, patientId: string, plan: Row): Promise<void> {
  const exercises: Row[] = Array.isArray(plan?.exercises) ? plan.exercises : [];
  if (!exercises.some((e) => e && e.video_id)) return;
  const { data, error } = await db().from("physio_videos").select("id").eq("clinic_id", clinicId).eq("patient_id", patientId);
  if (error) throw dbFail("plan videos read", error);
  const own = new Set((data ?? []).map((v) => v.id));
  for (const e of exercises) if (e && e.video_id && !own.has(e.video_id)) e.video_id = null;
}

/**
 * An exercise that is new to the saved plan must not take an id this patient used before
 * (in the published plan, on a video or in their progress): the old video and ticks would
 * reappear under a different exercise. The normaliser only avoids the saved plan's ids,
 * and a model may pick any id, so such an exercise gets a fresh one here.
 */
async function retireReusedExerciseIds(clinicId: string, patientId: string, plan: Row, current: Row | null): Promise<void> {
  const exercises: Row[] = Array.isArray(plan?.exercises) ? plan.exercises : [];
  const kept = exerciseIds(current?.plan);
  const fresh = exercises.filter((e) => e && typeof e.id === "string" && !kept.has(e.id));
  if (!fresh.length) return;
  const [videos, progress] = await Promise.all([
    db().from("physio_videos").select("exercise_id").eq("clinic_id", clinicId).eq("patient_id", patientId),
    db().from("physio_progress").select("exercise_id").eq("clinic_id", clinicId).eq("patient_id", patientId).order("day", { ascending: false }).limit(5000),
  ]);
  if (videos.error) throw dbFail("plan videos read", videos.error);
  if (progress.error) throw dbFail("plan progress read", progress.error);
  const used = new Set<string>(exerciseIds(current?.published_plan));
  for (const r of [...(videos.data ?? []), ...(progress.data ?? [])]) used.add(r.exercise_id);
  const taken = new Set<string>([...used, ...exercises.map((e) => e?.id)]);
  for (const e of fresh) {
    if (!used.has(e.id)) continue;
    let id = "";
    while (!id || taken.has(id)) id = `e${randomHex(4)}`;
    taken.add(id);
    e.id = id;
    e.video_id = null;
  }
}

async function generatePatientPlan(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const { data, error } = await db()
    .from("physio_sessions")
    .select("session_date,note,created_at")
    .eq("clinic_id", p.clinic_id)
    .eq("patient_id", patient.id)
    .not("note", "is", null)
    .order("session_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(12);
  if (error) throw dbFail("plan sessions read", error);
  const noted = (data ?? []).filter((s) => s.note && typeof s.note === "object");
  if (!noted.length) throw new HttpError(400, "no_notes", "Write at least one session note for this patient first. The plan is drafted from the notes.");
  const sessions = noted.reverse().map((s) => ({ date: s.session_date as string, note: s.note })); // oldest first
  const current = await loadPlanRow(p.clinic_id, patient.id);
  const ctx = await startGeneration(req, p);
  const out = await generatePlan(ctx, { patient: briefOf(patient), sessions, current_plan: current && !isEmptyPlan(current.plan) ? current.plan : null });
  const plan = normalisePlan(out.value) as unknown as Row;
  await retireReusedExerciseIds(p.clinic_id, patient.id, plan, current);
  await dropForeignVideoIds(p.clinic_id, patient.id, plan);
  return planAnswer(await savePlanRow(p.clinic_id, patient.id, plan, p.id));
}

async function putPlan(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  if (!body.plan || typeof body.plan !== "object" || Array.isArray(body.plan)) throw bad("plan must be an object.");
  // The stored plan is passed as "previous" so that an item sent without an id never takes
  // an id the plan already used: videos and the patient's progress hang off those ids.
  const current = await loadPlanRow(p.clinic_id, patient.id);
  const plan = normalisePlan(body.plan, current && !isEmptyPlan(current.plan) ? current.plan : null) as unknown as Row;
  await retireReusedExerciseIds(p.clinic_id, patient.id, plan, current);
  await dropForeignVideoIds(p.clinic_id, patient.id, plan);
  // Saving never changes what the patient sees; that takes /plan/publish.
  return planAnswer(await savePlanRow(p.clinic_id, patient.id, plan, p.id));
}

async function publishPlan(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const publish = body.published !== undefined ? body.published : body.publish;
  if (typeof publish !== "boolean") throw bad("published must be true or false.");
  const row = await loadPlanRow(p.clinic_id, patient.id);
  if (!publish && !row) return planAnswer(null);
  if (publish && (!row || isEmptyPlan(row.plan))) throw bad("There is no plan to publish yet. Write or generate the plan first.");
  const patch = publish
    ? { published: true, published_plan: row!.plan, published_at: new Date().toISOString() }
    : { published: false, published_plan: null, published_at: null };
  const { data, error } = await db().from("physio_plans").update(patch).eq("patient_id", patient.id).eq("clinic_id", p.clinic_id).select("*").single();
  if (error) throw dbFail("plan publish", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: publish ? "plan.publish" : "plan.unpublish", entity: "patient", entity_id: patient.id });
  return planAnswer(data);
}

async function describePatientExercise(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const name = reqText(body, "name", 120, "The exercise name");
  const ctx = await startGeneration(req, p);
  const out = await describeExercise(ctx, { name, patient: briefOf(patient) });
  // Not saved: the client adds it to the plan and saves the plan. Its id must be one this
  // patient has never used, so that no earlier video or progress can attach to it.
  const [row, videos, progress] = await Promise.all([
    loadPlanRow(p.clinic_id, patient.id),
    db().from("physio_videos").select("exercise_id").eq("clinic_id", p.clinic_id).eq("patient_id", patient.id),
    db().from("physio_progress").select("exercise_id").eq("clinic_id", p.clinic_id).eq("patient_id", patient.id).order("day", { ascending: false }).limit(5000),
  ]);
  // Without the full list of used ids a new exercise could inherit an old video or progress.
  if (videos.error) throw dbFail("exercise videos read", videos.error);
  if (progress.error) throw dbFail("exercise progress read", progress.error);
  const used = new Set<string>([...exerciseIds(row?.plan), ...exerciseIds(row?.published_plan)]);
  for (const r of [...(videos.data ?? []), ...(progress.data ?? [])]) used.add(r.exercise_id);
  let exerciseId = typeof out.value?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(out.value.id) ? out.value.id : "";
  while (!exerciseId || used.has(exerciseId)) exerciseId = `e${randomHex(4)}`;
  return { exercise: { ...out.value, name: out.value?.name || name, id: exerciseId, video_id: null } };
}

// ---------------------------------------------------------------- documents

async function createDocument(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const type = body.type;
  if (!isDocumentType(type)) throw bad("type must be one of: referral_letter, imaging_request, surgeon_letter, gp_letter, progress_letter, work_capacity_letter, insurer_report, custom.");
  const instructions = optText(body, "instructions", 2000, "The instructions", true) ?? "";
  if (type === "custom" && !instructions) throw bad("Say what the document should be. A custom document needs instructions.");

  let session: Row | null = null;
  if (body.session_id !== undefined && body.session_id !== null && body.session_id !== "") {
    if (!isUuid(body.session_id)) throw notFound("session");
    session = await loadSession(p, body.session_id);
    if (session.patient_id !== patient.id) throw bad("That session belongs to a different patient.");
  }
  // Written from that session's note when one is named, otherwise from the latest notes.
  let noted: Row[] = [];
  if (session) {
    if (session.note) noted = [session];
  } else {
    const { data, error } = await db()
      .from("physio_sessions")
      .select("session_date,note,created_at")
      .eq("clinic_id", p.clinic_id)
      .eq("patient_id", patient.id)
      .not("note", "is", null)
      .order("session_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(6);
    if (error) throw dbFail("document sessions read", error);
    noted = (data ?? []).reverse();
  }
  const planRow = await loadPlanRow(p.clinic_id, patient.id);
  const ctx = await startGeneration(req, p);
  const out = await generateDocument(ctx, {
    type,
    instructions,
    patient: briefOf(patient),
    sessions: noted.map((s) => ({ date: s.session_date as string, note: s.note })),
    plan: planRow && !isEmptyPlan(planRow.plan) ? planRow.plan : null,
    practitioner_name: p.name,
    clinic_name: p.clinic.name,
    // The date on the letter is the clinic's own date, not the server's.
    date: localDay(p.clinic.settings.timezone),
  });
  const { data, error } = await db()
    .from("physio_documents")
    .insert({
      clinic_id: p.clinic_id,
      patient_id: patient.id,
      session_id: session?.id ?? null,
      type,
      title: String(out.value?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || DOCUMENT_LABELS[type] || "Document",
      body: String(out.value?.body ?? "").slice(0, MAX_DOCUMENT_CHARS),
      created_by: p.id,
    })
    .select("*")
    .single();
  if (error) throw dbFail("document insert", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "document.create", entity: "document", entity_id: data.id, meta: { type } });
  return { document: documentShape(data, patient.name) };
}

async function documentPatientName(clinicId: string, doc: Row): Promise<string> {
  return (await patientNames(clinicId, [doc.patient_id])).get(doc.patient_id) ?? "";
}

async function getDocument(p: Practitioner, id: string) {
  const doc = await loadDocument(p, id);
  return { document: documentShape(doc, await documentPatientName(p.clinic_id, doc)) };
}

async function patchDocument(req: Request, p: Practitioner, id: string) {
  const doc = await loadDocument(p, id);
  const body = await readJson(req);
  const patch: Row = {};
  if (body.title !== undefined) patch.title = reqText(body, "title", 200, "The title");
  if (body.body !== undefined) {
    // Kept exactly as typed: the layout of a letter is part of it.
    if (typeof body.body !== "string") throw bad("The document must be text.");
    if (body.body.length > MAX_DOCUMENT_CHARS) throw bad("That document is too long to save. Shorten it and try again.");
    patch.body = body.body;
  }
  let updated = doc;
  if (Object.keys(patch).length) {
    const { data, error } = await db().from("physio_documents").update(patch).eq("id", doc.id).eq("clinic_id", p.clinic_id).select("*").single();
    if (error) throw dbFail("document update", error);
    updated = data;
  }
  return { document: documentShape(updated, await documentPatientName(p.clinic_id, updated)) };
}

async function deleteDocument(p: Practitioner, id: string) {
  const doc = await loadDocument(p, id);
  const { error } = await db().from("physio_documents").delete().eq("id", doc.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("document delete", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "document.delete", entity: "document", entity_id: doc.id, meta: { type: doc.type } });
  return { ok: true };
}

// ---------------------------------------------------------------- videos (practitioner)

async function createVideo(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const planRow = await loadPlanRow(p.clinic_id, patient.id);
  const slot = await createVideoSlot(patient, body, "practitioner", exerciseIds(planRow?.plan));
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "video.create", entity: "video", entity_id: slot.id, meta: { by: "practitioner" } });
  return { video: { id: slot.id }, upload: { url: slot.url } };
}

async function readyVideo(p: Practitioner, id: string) {
  const video = await markVideoReady(await loadVideo(p, id));
  const urls = await signedVideoUrls([video]);
  return {
    video: {
      id: video.id,
      exercise_id: video.exercise_id,
      title: video.title ?? "",
      uploaded_by: video.uploaded_by,
      url: urls.get(video.id) ?? "",
      created_at: video.created_at,
    },
  };
}

/** Clears `video_id` wherever a plan (saved or published) still points at a deleted video. */
async function unlinkVideo(clinicId: string, patientId: string, videoId: string): Promise<void> {
  const row = await loadPlanRow(clinicId, patientId);
  if (!row) return;
  const patch: Row = {};
  for (const column of ["plan", "published_plan"]) {
    const plan = row[column];
    const exercises: Row[] = plan && Array.isArray(plan.exercises) ? plan.exercises : [];
    if (!exercises.some((e) => e?.video_id === videoId)) continue;
    patch[column] = { ...plan, exercises: exercises.map((e) => (e?.video_id === videoId ? { ...e, video_id: null } : e)) };
  }
  if (!Object.keys(patch).length) return;
  const { error } = await db().from("physio_plans").update(patch).eq("patient_id", patientId).eq("clinic_id", clinicId);
  if (error) console.error(`plan video unlink failed: ${error.code ?? "?"}`);
}

async function deleteVideo(p: Practitioner, id: string) {
  const video = await loadVideo(p, id);
  const { error } = await db().from("physio_videos").delete().eq("id", video.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("video delete", error);
  await removeStoredVideos([video.storage_path]);
  await unlinkVideo(p.clinic_id, video.patient_id, video.id);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "video.delete", entity: "video", entity_id: video.id, meta: { by: video.uploaded_by } });
  return { ok: true };
}

// ---------------------------------------------------------------- end-of-day summary

async function daySummary(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const date = body.date === undefined || body.date === null || body.date === "" ? localDay(p.clinic.settings.timezone) : body.date;
  if (!isDate(date)) throw bad("Enter the date as YYYY-MM-DD.");
  const { data, error } = await db()
    .from("physio_sessions")
    .select("id,patient_id,status,note,needs_review,created_at")
    .eq("clinic_id", p.clinic_id)
    .eq("practitioner_id", p.id)
    .eq("session_date", date)
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) throw dbFail("day sessions read", error);
  const rows: Row[] = data ?? [];
  if (!rows.length) {
    return { date, summary: { headline: "No sessions on this day.", sessions: [], outstanding: [] }, sessions_count: 0 };
  }
  const names = await patientNames(p.clinic_id, rows.map((s) => s.patient_id));
  const ctx = await startGeneration(req, p);
  const out = await summariseDay(ctx, {
    date,
    sessions: rows.map((s) => ({
      patient_name: names.get(s.patient_id) ?? "",
      status: s.status,
      note: s.note ?? null,
      needs_review: Array.isArray(s.needs_review) ? s.needs_review : [],
    })),
  });
  const { error: saveError } = await db()
    .from("physio_day_summaries")
    .upsert({ practitioner_id: p.id, day: date, summary: out.value, created_at: new Date().toISOString() }, { onConflict: "practitioner_id,day" });
  if (saveError) console.error(`day summary save failed: ${saveError.code ?? "?"}`);
  return { date, summary: out.value, sessions_count: rows.length };
}

// ---------------------------------------------------------------- files on a patient's record

const FILE_BUCKET = "physio-files";
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_FILES_PER_PATIENT = 30;
const FILE_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};

const fileStore = () => db().storage.from(FILE_BUCKET);
const loadFile = (who: Who, id: string) => loadOne("physio_files", "file", who, id);

/** Download links (1 hour) for file rows that have arrived. */
async function signedFileUrls(rows: Row[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (!rows.length) return urls;
  const { data, error } = await fileStore().createSignedUrls(rows.map((r) => r.storage_path), SIGNED_URL_SECONDS);
  if (error) {
    console.error("file links failed: storage error");
    return urls; // the list still shows; the links are missing until the next load
  }
  (data ?? []).forEach((entry, i) => {
    if (entry?.signedUrl) urls.set(rows[i].id as string, entry.signedUrl);
  });
  return urls;
}

async function removeStoredFiles(paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await fileStore().remove(paths.slice(i, i + 100));
    if (error) console.error("file removal failed: storage error");
  }
}

/** The files of one patient that have arrived, oldest first, with download links. */
async function patientFiles(clinicId: string, patientId: string): Promise<Row[]> {
  const { data, error } = await db().from("physio_files").select("id,name,content_type,size_bytes,storage_path,created_at")
    .eq("clinic_id", clinicId).eq("patient_id", patientId).eq("status", "ready").order("created_at", { ascending: true });
  if (error) throw dbFail("patient files read", error);
  const rows: Row[] = data ?? [];
  const urls = await signedFileUrls(rows);
  return rows.map((f) => ({ id: f.id, name: f.name, content_type: f.content_type, size_bytes: Number(f.size_bytes), url: urls.get(f.id as string) ?? "", created_at: f.created_at }));
}

/** POST /patients/:id/files  { name, content_type, size_bytes }  Answers where to send the file. */
async function createFile(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const name = reqText(body, "name", 160, "The file's name").replace(/[\\/]/g, " ");
  const contentType = typeof body.content_type === "string" ? body.content_type.trim().toLowerCase().split(";")[0].trim() : "";
  const ext = FILE_EXTENSIONS[contentType];
  if (!ext) throw bad("Files must be PDF, Word (.docx), JPEG, PNG or WebP.");
  const size = Number(body.size_bytes);
  if (!Number.isInteger(size) || size < 1) throw bad("size_bytes must be the size of the file in bytes.");
  if (size > MAX_FILE_BYTES) throw new HttpError(413, "too_large", "That file is larger than 15 MB.");

  // Upload slots that were never used stop counting after a few hours.
  const stale = new Date(Date.now() - STALE_UPLOAD_MS).toISOString();
  const { error: purgeError } = await db().from("physio_files").delete().eq("clinic_id", p.clinic_id).eq("patient_id", patient.id).eq("status", "pending").lt("created_at", stale);
  if (purgeError) throw dbFail("file purge", purgeError);
  const { count, error: countError } = await db().from("physio_files").select("id", { count: "exact", head: true }).eq("clinic_id", p.clinic_id).eq("patient_id", patient.id);
  if (countError) throw dbFail("file count", countError);
  if ((count ?? 0) >= MAX_FILES_PER_PATIENT) throw new HttpError(409, "file_limit", `This record already has ${MAX_FILES_PER_PATIENT} files. Delete one to add another.`);

  const fileId = crypto.randomUUID();
  const path = `${p.clinic_id}/${patient.id}/${fileId}.${ext}`;
  const { error: insertError } = await db().from("physio_files").insert({
    id: fileId,
    clinic_id: p.clinic_id,
    patient_id: patient.id,
    name,
    content_type: contentType,
    size_bytes: size,
    storage_path: path,
    uploaded_by: p.id,
    status: "pending",
  });
  if (insertError) throw dbFail("file insert", insertError);
  const { data: signed, error: signError } = await fileStore().createSignedUploadUrl(path);
  if (signError || !signed?.signedUrl) {
    console.error("file upload address failed: storage error");
    await db().from("physio_files").delete().eq("id", fileId).eq("clinic_id", p.clinic_id);
    throw new HttpError(502, "upstream_error", "The file could not be accepted just now. Try again in a moment.");
  }
  return { file: { id: fileId, upload_url: signed.signedUrl } };
}

/** POST /files/:id/ready  Call after the file has been sent to its upload address. */
async function readyFile(p: Practitioner, id: string) {
  const file = await loadFile(p, id);
  if (file.status !== "ready") {
    const path = String(file.storage_path);
    const cut = path.lastIndexOf("/");
    const { data, error } = await fileStore().list(path.slice(0, cut), { limit: 20, search: path.slice(cut + 1) });
    if (error) {
      console.error("file check failed: storage error");
      throw new HttpError(502, "upstream_error", "The upload could not be checked. Try again in a moment.");
    }
    const hit = (data ?? []).find((o) => o.name === path.slice(cut + 1));
    if (!hit) throw bad("The file has not arrived yet. Send it to the upload address first.");
    const size = Number((hit.metadata as Row | null)?.size);
    const patch: Row = { status: "ready" };
    if (Number.isFinite(size)) patch.size_bytes = size;
    const { error: updateError } = await db().from("physio_files").update(patch).eq("id", file.id).eq("clinic_id", p.clinic_id);
    if (updateError) throw dbFail("file update", updateError);
    await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "file.create", entity: "patient", entity_id: file.patient_id as string, meta: { file: file.id } });
  }
  return { files: await patientFiles(p.clinic_id, file.patient_id as string) };
}

/** DELETE /files/:id */
async function deleteFile(p: Practitioner, id: string) {
  const file = await loadFile(p, id);
  const { error } = await db().from("physio_files").delete().eq("id", file.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("file delete", error);
  await removeStoredFiles([file.storage_path as string]);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "file.delete", entity: "patient", entity_id: file.patient_id as string, meta: { file: file.id } });
  return { ok: true };
}

// ---------------------------------------------------------------- outcome measures

const OUTCOME_COLUMNS = "id,measure,items,score,recorded_on,source,created_at";

const outcomeShape = (r: Row) => ({ id: r.id, measure: r.measure, items: r.items ?? [], score: Number(r.score), recorded_on: r.recorded_on, source: r.source });

/** A patient's outcome records, oldest first. */
async function patientOutcomes(clinicId: string, patientId: string): Promise<Row[]> {
  const { data, error } = await db().from("physio_outcomes").select(OUTCOME_COLUMNS).eq("clinic_id", clinicId).eq("patient_id", patientId)
    .order("recorded_on", { ascending: true }).order("created_at", { ascending: true }).limit(300);
  if (error) throw dbFail("outcomes read", error);
  return (data ?? []).map(outcomeShape);
}

function checkedOutcome<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    throw bad(err instanceof Error ? err.message : "That outcome record is not valid.");
  }
}

/** POST /patients/:id/outcomes  { measure, items | score, recorded_on? } */
async function createOutcome(req: Request, p: Practitioner, id: string) {
  const patient = await loadPatient(p, id);
  const body = await readJson(req);
  const fields = checkedOutcome(() => outcomeFields(body));
  const today = localDay(p.clinic.settings.timezone);
  let day = today;
  if (body.recorded_on !== undefined && body.recorded_on !== null && body.recorded_on !== "") {
    if (!isDate(body.recorded_on) || body.recorded_on > dayOffset(1) || body.recorded_on < "2000-01-01") throw bad("Enter the date as YYYY-MM-DD, today or earlier.");
    day = body.recorded_on;
  }
  const { data, error } = await db().from("physio_outcomes")
    .insert({ clinic_id: p.clinic_id, patient_id: patient.id, measure: fields.measure, items: fields.items, score: fields.score, recorded_on: day, source: "clinic", recorded_by: p.id })
    .select("id").single();
  if (error) throw dbFail("outcome insert", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "outcome.create", entity: "patient", entity_id: patient.id, meta: { outcome: data.id, measure: fields.measure } });
  return { outcomes: await patientOutcomes(p.clinic_id, patient.id as string) };
}

/** DELETE /outcomes/:id */
async function deleteOutcome(p: Practitioner, id: string) {
  const row = await loadOne("physio_outcomes", "outcome record", p, id);
  const { error } = await db().from("physio_outcomes").delete().eq("id", row.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("outcome delete", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "outcome.delete", entity: "patient", entity_id: row.patient_id as string, meta: { outcome: row.id } });
  return { ok: true };
}

/** The activities the clinic last recorded for a patient: what the patient is asked to score on their page. */
async function activityLabels(clinicId: string, patientId: string): Promise<string[]> {
  const { data, error } = await db().from("physio_outcomes").select("items").eq("clinic_id", clinicId).eq("patient_id", patientId).eq("measure", "activities").eq("source", "clinic")
    .order("recorded_on", { ascending: false }).order("created_at", { ascending: false }).limit(1);
  if (error) throw dbFail("outcome activities read", error);
  const items = Array.isArray(data?.[0]?.items) ? (data![0].items as Row[]) : [];
  return items.map((item) => str(item.label)).filter(Boolean);
}

/**
 * POST /portal/:token/outcomes  { scores: [0..10, ...] }  The patient scores their activities, once a day.
 * The record is dated by the clinic's own day, not the patient's device, so it lines up with records made in clinic.
 */
async function portalOutcome(req: Request, patient: Row) {
  if (!(await publishedPlan(patient))) throw bad("There is nothing to score yet.");
  const body = await readJson(req);
  const labels = await activityLabels(patient.clinic_id as string, patient.id as string);
  const items = checkedOutcome(() => patientScores(labels, body.scores));
  const { data: clinic, error: clinicError } = await db().from("physio_clinics").select("settings").eq("id", patient.clinic_id).maybeSingle();
  if (clinicError) throw dbFail("outcome clinic read", clinicError);
  const day = localDay(normaliseSettings(clinic?.settings).timezone);
  const score = outcomeScore(items);
  const { data: existing, error: readError } = await db().from("physio_outcomes").select("id").eq("patient_id", patient.id).eq("measure", "activities").eq("source", "patient").eq("recorded_on", day).maybeSingle();
  if (readError) throw dbFail("outcome read", readError);
  const write = existing
    ? await db().from("physio_outcomes").update({ items, score }).eq("id", existing.id)
    : await db().from("physio_outcomes").insert({ clinic_id: patient.clinic_id, patient_id: patient.id, measure: "activities", items, score, recorded_on: day, source: "patient" });
  if (write.error) throw dbFail("outcome write", write.error);
  return { ok: true, score };
}

// ---------------------------------------------------------------- a patient's whole record

/**
 * GET /patients/:id/export
 * Everything the clinic holds about one patient as one JSON document: for a patient's
 * request for their record, or to move to other software. Video and file contents are
 * not included; they are listed by name.
 */
async function exportPatient(p: Practitioner, id: string, quiet = false) {
  const patient = await loadPatient(p, id);
  const clinicId = p.clinic_id;
  const [sessions, planRow, documents, videos, files, progress, visits, people] = await Promise.all([
    db().from("physio_sessions").select("*").eq("clinic_id", clinicId).eq("patient_id", patient.id).order("session_date", { ascending: true }).order("created_at", { ascending: true }).limit(500),
    loadPlanRow(clinicId, patient.id),
    db().from("physio_documents").select("id,type,title,body,session_id,created_at,updated_at").eq("clinic_id", clinicId).eq("patient_id", patient.id).order("created_at", { ascending: true }).limit(500),
    db().from("physio_videos").select("id,exercise_id,title,uploaded_by,created_at").eq("clinic_id", clinicId).eq("patient_id", patient.id).eq("status", "ready"),
    db().from("physio_files").select("id,name,content_type,size_bytes,created_at").eq("clinic_id", clinicId).eq("patient_id", patient.id).eq("status", "ready"),
    db().from("physio_progress").select("exercise_id,day,done,pain,comment").eq("clinic_id", clinicId).eq("patient_id", patient.id).order("day", { ascending: true }).limit(5000),
    db().from("physio_appointments").select("starts_at,minutes,kind,status,practitioner_id").eq("clinic_id", clinicId).eq("patient_id", patient.id).order("starts_at", { ascending: true }).limit(1000),
    memberNames(clinicId),
  ]);
  for (const [what, r] of [["sessions", sessions], ["documents", documents], ["videos", videos], ["files", files], ["progress", progress], ["visits", visits]] as const) {
    if (r.error) throw dbFail(`export ${what} read`, r.error);
  }
  const sessionRows: Row[] = sessions.data ?? [];
  const transcripts = await Promise.all(sessionRows.map((s) => loadSegments(s.id as string).then(transcriptOf)));
  if (!quiet) await audit({ clinic_id: clinicId, practitioner_id: p.id, action: "patient.export", entity: "patient", entity_id: patient.id });
  return {
    exported_at: new Date().toISOString(),
    exported_by: p.name,
    clinic: p.clinic.name,
    patient: { ...patientShape(patient), share_token: undefined, therapist: people.get(patient.practitioner_id as string) ?? null },
    sessions: sessionRows.map((s, i) => ({
      id: s.id,
      date: s.session_date,
      mode: s.mode,
      status: s.status,
      format: (s.format as Row | null)?.name ?? s.format_id,
      practitioner: people.get(s.practitioner_id as string) ?? null,
      consent: s.consent ?? null,
      duration_seconds: Number(s.duration_seconds ?? 0),
      note: s.note ?? null,
      needs_review: s.needs_review ?? [],
      visit_summary: s.visit_summary ?? null,
      signed_at: s.signed_at ?? null,
      transcript: transcripts[i],
    })),
    plan: planRow?.plan ?? null,
    published_plan: planRow?.published ? planRow.published_plan ?? null : null,
    documents: documents.data ?? [],
    videos: videos.data ?? [],
    files: files.data ?? [],
    exercise_progress: progress.data ?? [],
    outcomes: await patientOutcomes(clinicId, patient.id as string),
    visits: (visits.data ?? []).map((v: Row) => ({ starts_at: v.starts_at, minutes: v.minutes, kind: v.kind, status: v.status, practitioner: people.get(v.practitioner_id as string) ?? null })),
  };
}

// ---------------------------------------------------------------- password reset link

/** POST /clinic/members/:id/reset  The owner makes a one-hour link with which a person sets a new password. */
async function createReset(p: Practitioner, id: string) {
  requireOwner(p);
  if (!isUuid(id)) throw notFound("person");
  const { data: member, error } = await db().from("physio_practitioners").select("id").eq("id", id).eq("clinic_id", p.clinic_id).maybeSingle();
  if (error) throw dbFail("member read", error);
  if (!member) throw notFound("person");
  if (member.id === p.id) throw bad("To change your own password, use Your profile.");
  // Only the newest link works.
  const { error: clearError } = await db().from("physio_resets").delete().eq("practitioner_id", member.id).is("used_at", null);
  if (clearError) throw dbFail("reset replace", clearError);
  const token = randomToken(24);
  const expires = new Date(Date.now() + RESET_MINUTES * 60_000).toISOString();
  const { error: insertError } = await db().from("physio_resets").insert({ clinic_id: p.clinic_id, practitioner_id: member.id, token_hash: await hashToken(token), created_by: p.id, expires_at: expires });
  if (insertError) throw dbFail("reset insert", insertError);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "member.reset_link", entity: "practitioner", entity_id: member.id });
  return { token, expires_at: expires };
}

// ---------------------------------------------------------------- note edits in the activity log

const editLogged = new Map<string, number>();
const EDIT_LOG_GAP_MS = 10 * 60_000;

/** Records that a note was edited, at most once in ten minutes for each note, so autosave does not flood the log. */
async function logNoteEdit(p: Practitioner, sessionId: string, patientId: string): Promise<void> {
  const last = editLogged.get(sessionId) ?? 0;
  if (Date.now() - last < EDIT_LOG_GAP_MS) return;
  if (editLogged.size > 5000) editLogged.clear();
  editLogged.set(sessionId, Date.now());
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "session.edit", entity: "patient", entity_id: patientId, meta: { session: sessionId } });
}

// ---------------------------------------------------------------- organisation: people

/** Someone who can be a patient's therapist: an owner or therapist of this clinic whose access is on. */
async function requireTherapist(clinicId: string, id: unknown): Promise<Row> {
  const missing = () => bad("Choose a therapist who works at this clinic.");
  if (!isUuid(id)) throw missing();
  const { data, error } = await db().from("physio_practitioners").select("id,name,role,suspended_at").eq("id", id).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw dbFail("therapist read", error);
  if (!data || data.suspended_at || data.role === "front_desk") throw missing();
  return data;
}

async function memberNames(clinicId: string): Promise<Map<string, string>> {
  const { data, error } = await db().from("physio_practitioners").select("id,name").eq("clinic_id", clinicId).limit(500);
  if (error) throw dbFail("member names read", error);
  return new Map((data ?? []).map((m) => [m.id as string, m.name as string]));
}

/** PATCH /clinic/members/:id  { role?, suspended? }  The owner changes a person's role or turns their access off or on. */
async function patchMember(req: Request, p: Practitioner, id: string) {
  requireOwner(p);
  if (!isUuid(id)) throw notFound("person");
  const body = await readJson(req);
  const { data: member, error } = await db().from("physio_practitioners").select("id,role,suspended_at").eq("id", id).eq("clinic_id", p.clinic_id).maybeSingle();
  if (error) throw dbFail("member read", error);
  if (!member) throw notFound("person");
  const patch: Row = {};
  if (body.role !== undefined) {
    if (!isRole(body.role)) throw bad("The role must be owner, member or front_desk.");
    if (body.role !== member.role) patch.role = body.role;
  }
  if (body.suspended !== undefined) {
    if (typeof body.suspended !== "boolean") throw bad("suspended must be true or false.");
    if (body.suspended !== Boolean(member.suspended_at)) patch.suspended_at = body.suspended ? new Date().toISOString() : null;
  }
  if (!Object.keys(patch).length) return getClinic(p);
  // The caller is an owner whose access is on, so refusing changes to oneself also keeps the clinic from losing its last owner.
  if (member.id === p.id) throw new HttpError(409, "own_access", "You cannot change your own role or turn off your own access. Ask another owner to do it.");
  if (patch.role === "front_desk") {
    const { count, error: countError } = await db().from("physio_patients").select("id", { count: "exact", head: true }).eq("clinic_id", p.clinic_id).eq("practitioner_id", member.id);
    if (countError) throw dbFail("member patients count", countError);
    if ((count ?? 0) > 0) throw new HttpError(409, "has_patients", "This person still has patients. Hand them to another therapist first.");
  }
  const { error: updateError } = await db().from("physio_practitioners").update(patch).eq("id", member.id).eq("clinic_id", p.clinic_id);
  if (updateError) throw dbFail("member update", updateError);
  forgetPractitioner(member.id);
  if ("suspended_at" in patch) {
    // Also stops the sign-in service from renewing this person's sign-in. The flag above already blocks every route.
    const { error: banError } = await db().auth.admin.updateUserById(member.id, { ban_duration: patch.suspended_at ? "876000h" : "none" });
    if (banError) console.error(`member update: could not ${patch.suspended_at ? "ban" : "unban"} the auth user: status ${(banError as { status?: number }).status ?? "?"}`);
  }
  await audit({
    clinic_id: p.clinic_id,
    practitioner_id: p.id,
    action: "member.update",
    entity: "practitioner",
    entity_id: member.id,
    meta: { ...(patch.role ? { role: patch.role } : {}), ...("suspended_at" in patch ? { suspended: Boolean(patch.suspended_at) } : {}) },
  });
  return getClinic(p);
}

/** POST /clinic/members/:id/handover  { to }  Moves a person's patients and coming visits to another therapist. */
async function handOver(req: Request, p: Practitioner, id: string) {
  requireOwner(p);
  if (!isUuid(id)) throw notFound("person");
  const body = await readJson(req);
  const names = await memberNames(p.clinic_id);
  if (!names.has(id)) throw notFound("person");
  const to = await requireTherapist(p.clinic_id, body.to);
  if (to.id === id) throw bad("Choose a different therapist to hand the patients to.");
  const { data, error } = await db().from("physio_patients").update({ practitioner_id: to.id }).eq("clinic_id", p.clinic_id).eq("practitioner_id", id).select("id");
  if (error) throw dbFail("handover patients", error);
  const { error: visitError } = await db()
    .from("physio_appointments")
    .update({ practitioner_id: to.id })
    .eq("clinic_id", p.clinic_id)
    .eq("practitioner_id", id)
    .eq("status", "booked")
    .gt("starts_at", new Date().toISOString());
  if (visitError) throw dbFail("handover visits", visitError);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "member.handover", entity: "practitioner", entity_id: id, meta: { to: to.id, patients: data?.length ?? 0 } });
  return { moved: data?.length ?? 0 };
}

// ---------------------------------------------------------------- organisation: invites

const MAX_OPEN_INVITES = 50;

const inviteShape = (row: Row) => ({ id: row.id, email: row.email, role: row.role, created_at: row.created_at, expires_at: row.expires_at });

/** GET /clinic/invites  Invites that have not been used and have not run out. */
async function listInvites(p: Practitioner) {
  requireOwner(p);
  const { data, error } = await db()
    .from("physio_invites")
    .select("id,email,role,created_at,expires_at")
    .eq("clinic_id", p.clinic_id)
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(MAX_OPEN_INVITES);
  if (error) throw dbFail("invites read", error);
  return { invites: (data ?? []).map(inviteShape) };
}

/**
 * POST /clinic/invites  { email, role? }
 * Answers the invite and, this once, the token for its link. Only a hash of the token is stored.
 */
async function createInvite(req: Request, p: Practitioner) {
  requireOwner(p);
  const body = await readJson(req);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw bad("Enter the email address of the person to invite.");
  const role = body.role === undefined ? "member" : body.role;
  if (!isRole(role)) throw bad("The role must be owner, member or front_desk.");
  const { data: taken, error: takenError } = await db().from("physio_practitioners").select("id").eq("email", email).limit(1);
  if (takenError) throw dbFail("invite email check", takenError);
  if (taken?.length) throw new HttpError(409, "email_taken", "Someone with this email address already has an account.");
  // A new invite for the same address replaces the old one, so only the newest link works.
  const { error: clearError } = await db().from("physio_invites").delete().eq("clinic_id", p.clinic_id).eq("email", email).is("used_at", null);
  if (clearError) throw dbFail("invite replace", clearError);
  const open = await listInvites(p);
  if (open.invites.length >= MAX_OPEN_INVITES) throw new HttpError(409, "too_many", `A clinic can have ${MAX_OPEN_INVITES} open invites. Remove one first.`);
  const token = randomToken(24);
  const { data, error } = await db()
    .from("physio_invites")
    .insert({
      clinic_id: p.clinic_id,
      email,
      role,
      token_hash: await hashToken(token),
      created_by: p.id,
      expires_at: new Date(Date.now() + INVITE_DAYS * 86_400_000).toISOString(),
    })
    .select("id,email,role,created_at,expires_at")
    .single();
  if (error) throw dbFail("invite insert", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "invite.create", entity: "invite", entity_id: data.id, meta: { role } });
  return { invite: inviteShape(data), token };
}

/** DELETE /clinic/invites/:id */
async function deleteInvite(p: Practitioner, id: string) {
  requireOwner(p);
  if (!isUuid(id)) throw notFound("invite");
  const { data, error } = await db().from("physio_invites").delete().eq("id", id).eq("clinic_id", p.clinic_id).select("id");
  if (error) throw dbFail("invite delete", error);
  if (!data?.length) throw notFound("invite");
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "invite.revoke", entity: "invite", entity_id: id });
  return { ok: true };
}

// ---------------------------------------------------------------- organisation: activity log

/** GET /clinic/activity?before=<id>  The newest 50 entries, or the 50 before an entry. Owner only. */
async function clinicActivity(url: URL, p: Practitioner) {
  requireOwner(p);
  const before = numberParam(url, "before");
  let query = db().from("physio_audit").select("id,at,practitioner_id,action,entity,entity_id,meta").eq("clinic_id", p.clinic_id);
  if (before !== null) query = query.lt("id", before);
  const { data, error } = await query.order("id", { ascending: false }).limit(50);
  if (error) throw dbFail("activity read", error);
  const rows: Row[] = data ?? [];
  const [people, patients] = await Promise.all([
    memberNames(p.clinic_id),
    patientNames(p.clinic_id, rows.filter((r) => r.entity === "patient" && isUuid(r.entity_id)).map((r) => r.entity_id as string)),
  ]);
  return {
    entries: rows.map((r) => ({
      id: r.id,
      at: r.at,
      who: people.get(r.practitioner_id as string) ?? null,
      action: r.action,
      entity: r.entity ?? null,
      subject: r.entity === "patient" ? patients.get(r.entity_id as string) ?? null : r.entity === "practitioner" ? people.get(r.entity_id as string) ?? null : null,
      meta: r.meta ?? null,
    })),
    next_before: rows.length === 50 ? rows[rows.length - 1].id : null,
  };
}

// ---------------------------------------------------------------- schedule

const VISIT_COLUMNS = "id,patient_id,practitioner_id,starts_at,minutes,kind,note,status,session_id";

const loadVisit = (clinicId: string, id: string) => loadOne("physio_appointments", "visit", clinicId, id);

/** A visit a therapist may not see answers as if it did not exist. */
async function visitFor(p: Practitioner, id: string): Promise<Row> {
  const visit = await loadVisit(p.clinic_id, id);
  if (p.role === "member" && visit.practitioner_id !== p.id) throw notFound("visit");
  return visit;
}

async function visitAnswers(clinicId: string, rows: Row[]): Promise<Row[]> {
  const sessionIds = rows.map((r) => r.session_id).filter(isUuid);
  const [patients, people, sessions] = await Promise.all([
    patientNames(clinicId, rows.map((r) => r.patient_id as string)),
    memberNames(clinicId),
    sessionIds.length
      ? db().from("physio_sessions").select("id,status").eq("clinic_id", clinicId).in("id", sessionIds.slice(0, 1000))
      : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  if (sessions.error) throw dbFail("visit sessions read", sessions.error);
  const statusOf = new Map((sessions.data ?? []).map((s: Row) => [s.id as string, s.status as string]));
  return rows.map((r) => ({
    id: r.id,
    starts_at: r.starts_at,
    minutes: r.minutes,
    kind: r.kind,
    note: r.note ?? null,
    status: r.status,
    state: visitState(r.status, r.session_id ? statusOf.get(r.session_id as string) ?? null : null),
    patient: { id: r.patient_id, name: patients.get(r.patient_id as string) ?? "" },
    practitioner: { id: r.practitioner_id, name: people.get(r.practitioner_id as string) ?? "" },
    session_id: r.session_id ?? null,
  }));
}

/** Whose diary a request is for: a therapist's own, or anyone's ("all" for everyone) for the owner and the front desk. */
function diaryOf(p: Practitioner, asked: string | null): string {
  if (p.role === "member") {
    if (asked && asked !== p.id) throw new HttpError(403, "forbidden", "A therapist sees only their own diary.");
    return p.id;
  }
  if (!asked) return p.role === "front_desk" ? "all" : p.id;
  if (asked !== "all" && !isUuid(asked)) throw bad("Choose whose diary to show.");
  return asked;
}

async function visitsBetween(clinicId: string, from: string, to: string, who: string): Promise<Row[]> {
  let query = db().from("physio_appointments").select(VISIT_COLUMNS).eq("clinic_id", clinicId).gte("starts_at", from).lt("starts_at", to);
  if (who !== "all") query = query.eq("practitioner_id", who);
  const { data, error } = await query.order("starts_at", { ascending: true }).limit(1000);
  if (error) throw dbFail("visits read", error);
  return data ?? [];
}

/** GET /appointments?from=&to=&practitioner= */
async function listVisits(url: URL, p: Practitioner) {
  const { from, to } = visitRange(url.searchParams.get("from"), url.searchParams.get("to"));
  const rows = await visitsBetween(p.clinic_id, from, to, diaryOf(p, url.searchParams.get("practitioner")));
  return { visits: await visitAnswers(p.clinic_id, rows) };
}

/** Refuses a time the therapist is already booked for. `except` is the visit being moved. */
async function refuseClash(clinicId: string, therapistId: string, startsAt: string, minutes: number, except?: string): Promise<void> {
  const start = Date.parse(startsAt);
  const nearby = await visitsBetween(clinicId, new Date(start - 8 * 3_600_000).toISOString(), new Date(start + minutes * 60_000).toISOString(), therapistId);
  const clash = nearby.some((v) => v.id !== except && v.status === "booked" && overlaps(start, minutes, Date.parse(v.starts_at as string), Number(v.minutes)));
  if (clash) throw new HttpError(409, "slot_taken", "That therapist already has a visit at that time.");
}

/** POST /appointments  { patient_id, starts_at, minutes?, kind?, note?, practitioner_id? } */
async function createVisit(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const fields = visitFields(body, true);
  let therapistId = fields.practitioner_id as string | undefined;
  if (p.role === "member") {
    if (therapistId && therapistId !== p.id) throw new HttpError(403, "forbidden", "A therapist books visits in their own diary.");
    therapistId = p.id;
  } else if (!therapistId) {
    if (p.role === "front_desk") throw bad("Choose the therapist for this visit.");
    therapistId = p.id;
  }
  await requireTherapist(p.clinic_id, therapistId);
  // The front desk books for any patient; a therapist only for a patient they may open.
  const patient = await loadPatient(p.role === "front_desk" ? p.clinic_id : p, fields.patient_id as string);
  await refuseClash(p.clinic_id, therapistId, fields.starts_at as string, fields.minutes as number);
  const { data, error } = await db()
    .from("physio_appointments")
    .insert({ ...fields, practitioner_id: therapistId, clinic_id: p.clinic_id, created_by: p.id })
    .select(VISIT_COLUMNS)
    .single();
  if (error) throw dbFail("visit insert", error);
  if (!patient.practitioner_id) {
    // A patient nobody looks after yet becomes this therapist's patient.
    const { error: ownError } = await db().from("physio_patients").update({ practitioner_id: therapistId }).eq("id", patient.id).eq("clinic_id", p.clinic_id).is("practitioner_id", null);
    if (ownError) throw dbFail("visit patient therapist", ownError);
  }
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "visit.create", entity: "patient", entity_id: patient.id, meta: { visit: data.id } });
  return { visit: (await visitAnswers(p.clinic_id, [data]))[0] };
}

/** PATCH /appointments/:id  { starts_at?, minutes?, kind?, note?, status?, practitioner_id? } */
async function patchVisit(req: Request, p: Practitioner, id: string) {
  const visit = await visitFor(p, id);
  const patch = visitFields(await readJson(req), false);
  if (patch.practitioner_id !== undefined && patch.practitioner_id !== visit.practitioner_id) {
    if (p.role === "member") throw new HttpError(403, "forbidden", "Only the owner or the front desk can move a visit to another therapist.");
    await requireTherapist(p.clinic_id, patch.practitioner_id);
  }
  if (!Object.keys(patch).length) return { visit: (await visitAnswers(p.clinic_id, [visit]))[0] };
  const next = { ...visit, ...patch };
  const moved = ["starts_at", "minutes", "practitioner_id", "status"].some((key) => patch[key] !== undefined && patch[key] !== visit[key]);
  if (moved && next.status === "booked") await refuseClash(p.clinic_id, next.practitioner_id as string, next.starts_at as string, Number(next.minutes), visit.id as string);
  const { data, error } = await db().from("physio_appointments").update(patch).eq("id", visit.id).eq("clinic_id", p.clinic_id).select(VISIT_COLUMNS).single();
  if (error) throw dbFail("visit update", error);
  return { visit: (await visitAnswers(p.clinic_id, [data]))[0] };
}

/** DELETE /appointments/:id */
async function deleteVisit(p: Practitioner, id: string) {
  const visit = await visitFor(p, id);
  const { error } = await db().from("physio_appointments").delete().eq("id", visit.id).eq("clinic_id", p.clinic_id);
  if (error) throw dbFail("visit delete", error);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "visit.delete", entity: "patient", entity_id: visit.patient_id as string, meta: { visit: visit.id } });
  return { ok: true };
}

/** Ties a new session to the visit it is for, when the visit is this therapist's and for this patient. */
async function linkVisit(p: Practitioner, visitId: unknown, patientId: string, sessionId: string): Promise<void> {
  if (!isUuid(visitId)) return;
  const { error } = await db()
    .from("physio_appointments")
    .update({ session_id: sessionId })
    .eq("id", visitId)
    .eq("clinic_id", p.clinic_id)
    .eq("practitioner_id", p.id)
    .eq("patient_id", patientId);
  if (error) console.error(`session create: could not link the visit: ${error.code ?? "?"}`);
}

// ---------------------------------------------------------------- today

/**
 * GET /today?from=&to=
 * The caller's day: `from` and `to` are the start and end of their local day. The front
 * desk gets everyone's visits and nothing clinical.
 */
async function todayView(url: URL, p: Practitioner) {
  const { from, to } = visitRange(url.searchParams.get("from"), url.searchParams.get("to"));
  const rows = await visitsBetween(p.clinic_id, from, to, p.role === "front_desk" ? "all" : p.id);
  const visits = await visitAnswers(p.clinic_id, rows);
  if (p.role === "front_desk") return { visits, counts: null, to_sign: [], next: null };

  const [unsigned, unsignedCount, plans] = await Promise.all([
    db().from("physio_sessions").select("id,patient_id,session_date,status").eq("clinic_id", p.clinic_id).eq("practitioner_id", p.id)
      .in("status", ["recorded", "drafted"]).order("session_date", { ascending: true }).limit(5),
    db().from("physio_sessions").select("id", { count: "exact", head: true }).eq("clinic_id", p.clinic_id).eq("practitioner_id", p.id).in("status", ["recorded", "drafted"]),
    db().from("physio_plans").select("patient_id", { count: "exact", head: true }).eq("clinic_id", p.clinic_id).eq("updated_by", p.id).eq("published", false),
  ]);
  if (unsigned.error) throw dbFail("today unsigned read", unsigned.error);
  if (unsignedCount.error) throw dbFail("today unsigned count", unsignedCount.error);
  if (plans.error) throw dbFail("today plans count", plans.error);
  const names = await patientNames(p.clinic_id, (unsigned.data ?? []).map((s) => s.patient_id));

  // The next visit that has not been recorded yet, with what the therapist should know before it.
  const now = Date.now();
  const coming = visits.find((v) => v.state === "booked" && Date.parse(v.starts_at as string) + Number(v.minutes) * 60_000 > now);
  let next: Row | null = null;
  if (coming) {
    const patientId = (coming.patient as Row).id as string;
    const { data: patient, error } = await db().from("physio_patients").select("id,name,dob,condition,memory,practitioner_id").eq("id", patientId).eq("clinic_id", p.clinic_id).maybeSingle();
    if (error) throw dbFail("today patient read", error);
    if (patient && seesPatient(p, patient.practitioner_id)) {
      const { data: last, error: lastError } = await db().from("physio_sessions").select("session_date,visit_summary").eq("clinic_id", p.clinic_id).eq("patient_id", patientId)
        .order("session_date", { ascending: false }).order("created_at", { ascending: false }).limit(1);
      if (lastError) throw dbFail("today last session read", lastError);
      const memory = normaliseMemory(patient.memory);
      next = {
        visit_id: coming.id,
        starts_at: coming.starts_at,
        kind: coming.kind,
        note: coming.note,
        patient: { id: patient.id, name: patient.name, condition: patient.condition ?? null, age: ageOf(patient.dob) },
        personal: memory.social,
        precautions: memory.precautions,
        last_visit: last?.[0] ? { date: last[0].session_date, summary: last[0].visit_summary ?? null } : null,
      };
    }
  }
  return {
    visits,
    counts: { visits: visits.filter((v) => v.status === "booked").length, notes_to_sign: unsignedCount.count ?? 0, plans_to_share: plans.count ?? 0 },
    to_sign: (unsigned.data ?? []).map((s) => ({ session_id: s.id, patient_id: s.patient_id, patient_name: names.get(s.patient_id) ?? "", session_date: s.session_date, status: s.status })),
    next,
  };
}

// ---------------------------------------------------------------- portal (the patient's link, no sign-in)

const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

/** The patient a link belongs to. The token is the key: an unknown one tells the caller nothing. */
async function portalPatient(token: string): Promise<Row> {
  const missing = () => new HttpError(404, "link_not_found", "This link is no longer active. Ask your physiotherapist for a new one.");
  if (!SHARE_TOKEN_RE.test(token)) throw missing();
  const { data, error } = await db().from("physio_patients").select("id,clinic_id,name,share_token,share_expires_at").eq("share_token", token).maybeSingle();
  if (error) throw dbFail("portal lookup", error);
  // A link past its end date answers exactly like one that never existed.
  const expired = data?.share_expires_at ? Date.parse(data.share_expires_at) <= Date.now() : false;
  if (!data || data.share_token !== token || expired) {
    await sleep(250);
    throw missing();
  }
  return data;
}

/** The plan the practitioner published, or null. Nothing else about the patient may reach the portal. */
async function publishedPlan(patient: Row): Promise<Row | null> {
  const row = await loadPlanRow(patient.clinic_id, patient.id);
  if (!row || row.published !== true || isEmptyPlan(row.published_plan)) return null;
  return row.published_plan;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
const list = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

async function portalPractitionerName(patient: Row): Promise<string> {
  const { data: last } = await db()
    .from("physio_sessions")
    .select("practitioner_id")
    .eq("clinic_id", patient.clinic_id)
    .eq("patient_id", patient.id)
    .order("session_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (last?.practitioner_id) {
    const { data } = await db().from("physio_practitioners").select("name").eq("id", last.practitioner_id).eq("clinic_id", patient.clinic_id).maybeSingle();
    if (data?.name) return data.name;
  }
  const { data: owner } = await db()
    .from("physio_practitioners")
    .select("name")
    .eq("clinic_id", patient.clinic_id)
    .eq("role", "owner")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return owner?.name ?? "";
}

async function portalView(patient: Row) {
  const [clinic, plan, practitionerName] = await Promise.all([
    db().from("physio_clinics").select("name").eq("id", patient.clinic_id).maybeSingle(),
    publishedPlan(patient),
    portalPractitionerName(patient),
  ]);
  const answer = {
    patient_first_name: String(patient.name ?? "").trim().split(/\s+/)[0] ?? "",
    clinic_name: clinic.data?.name ?? "",
    practitioner_name: practitionerName,
    plan: null as Row | null,
    exercises: [] as Row[],
    timeline: [] as Row[],
    progress: [] as Row[],
    // The activities the patient is asked to score, and the scores they gave before.
    activities: { labels: [] as string[], history: [] as Row[] },
  };
  // Nothing reaches the patient until the practitioner publishes.
  if (!plan) return answer;

  const [videos, visits, progress] = await Promise.all([
    db().from("physio_videos").select("id,exercise_id,uploaded_by,storage_path,created_at").eq("clinic_id", patient.clinic_id).eq("patient_id", patient.id)
      .eq("status", "ready").order("created_at", { ascending: true }),
    db().from("physio_sessions").select("session_date,visit_summary,created_at").eq("clinic_id", patient.clinic_id).eq("patient_id", patient.id)
      .eq("status", "signed").order("session_date", { ascending: false }).order("created_at", { ascending: false }).limit(60),
    db().from("physio_progress").select("exercise_id,day,done,pain").eq("clinic_id", patient.clinic_id).eq("patient_id", patient.id)
      .gte("day", dayOffset(-13)).order("day", { ascending: false }).limit(1000),
  ]);
  if (videos.error) throw dbFail("portal videos read", videos.error);
  if (visits.error) throw dbFail("portal visits read", visits.error);
  if (progress.error) throw dbFail("portal progress read", progress.error);

  const labels = await activityLabels(patient.clinic_id as string, patient.id as string);
  if (labels.length) {
    const scored = (await patientOutcomes(patient.clinic_id as string, patient.id as string)).filter((o) => o.measure === "activities");
    answer.activities = { labels, history: scored.slice(-12).map((o) => ({ recorded_on: o.recorded_on, score: o.score, source: o.source })) };
  }

  const exercises = list(plan.exercises).filter((e) => typeof e.id === "string" && e.id);
  const shown = new Set(exercises.map((e) => e.id as string));
  const videoRows = (videos.data ?? []).filter((v) => shown.has(v.exercise_id));
  const urls = await signedVideoUrls(videoRows);
  const view: Row = plan.patient_view && typeof plan.patient_view === "object" ? plan.patient_view : {};

  answer.plan = {
    headline: str(view.headline),
    what_is_going_on: str(view.what_is_going_on),
    what_we_are_doing: strList(view.what_we_are_doing),
    what_you_do: strList(view.what_you_do),
    dos: strList(view.dos),
    donts: strList(view.donts),
    contact_us_if: strList(view.contact_us_if),
    goals: list(plan.goals).filter((g) => str(g.text).trim()).map((g) => ({ text: str(g.text), status: str(g.status) || "active" })),
    phases: list(plan.phases).map((ph) => ({ id: str(ph.id), name: str(ph.name), weeks: str(ph.weeks) })),
    current_phase: str(plan.current_phase),
  };
  answer.exercises = exercises.map((e) => ({
    id: e.id,
    name: str(e.name),
    sets: typeof e.sets === "number" ? e.sets : null,
    reps: typeof e.reps === "number" ? String(e.reps) : str(e.reps),
    hold_seconds: typeof e.hold_seconds === "number" ? e.hold_seconds : null,
    frequency: str(e.frequency),
    instructions: strList(e.instructions),
    cautions: str(e.cautions),
    videos: videoRows
      .filter((v) => v.exercise_id === e.id && urls.has(v.id))
      .map((v) => ({ id: v.id, url: urls.get(v.id) ?? "", uploaded_by: v.uploaded_by })),
  }));
  answer.timeline = (visits.data ?? [])
    .filter((v) => str(v.visit_summary).trim())
    .map((v) => ({ date: v.session_date, summary: str(v.visit_summary).trim() }));
  answer.progress = (progress.data ?? [])
    .filter((g) => shown.has(g.exercise_id))
    .map((g) => ({ exercise_id: g.exercise_id, day: g.day, done: g.done === true, pain: g.pain ?? null }));
  return answer;
}

async function portalProgress(req: Request, patient: Row) {
  const body = await readJson(req);
  const exerciseId = reqText(body, "exercise_id", 80, "The exercise");
  if (!exerciseIds(await publishedPlan(patient)).has(exerciseId)) throw bad("That exercise is not in your programme.");
  // The patient's own "today" can be a day ahead of UTC, so one day of slack is allowed.
  if (!isDate(body.day) || body.day > dayOffset(1) || body.day < dayOffset(-7)) {
    throw bad("day must be a date in the last 7 days, as YYYY-MM-DD.");
  }
  if (typeof body.done !== "boolean") throw bad("done must be true or false.");
  let pain: number | null = null;
  if (body.pain !== undefined && body.pain !== null && body.pain !== "") {
    if (typeof body.pain !== "number" || !Number.isInteger(body.pain) || body.pain < 0 || body.pain > 10) throw bad("pain must be a whole number from 0 to 10.");
    pain = body.pain;
  }
  const comment = optText(body, "comment", 500, "The comment", true) ?? null;
  const { error } = await db().from("physio_progress").upsert(
    { clinic_id: patient.clinic_id, patient_id: patient.id, exercise_id: exerciseId, day: body.day, done: body.done, pain, comment },
    { onConflict: "patient_id,exercise_id,day" },
  );
  if (error) throw dbFail("progress upsert", error);
  return { ok: true };
}

async function portalCreateVideo(req: Request, patient: Row) {
  const body = await readJson(req);
  const slot = await createVideoSlot(patient, body, "patient", exerciseIds(await publishedPlan(patient)));
  await audit({ clinic_id: patient.clinic_id, action: "video.create", entity: "video", entity_id: slot.id, meta: { by: "patient" } });
  return { video: { id: slot.id }, upload: { url: slot.url } };
}

async function portalReadyVideo(patient: Row, id: string) {
  // The patient can only confirm a video that they sent themselves, for their own record.
  const video = await loadVideo(patient.clinic_id, id);
  if (video.patient_id !== patient.id || video.uploaded_by !== "patient") throw notFound("video");
  await markVideoReady(video);
  return { ok: true };
}

async function portalRoute(req: Request, route: string[]): Promise<unknown> {
  const [, token, c, d, e] = route;
  const n = route.length;
  const m = req.method;
  let run: ((patient: Row) => Promise<unknown>) | null = null;
  if (n === 2 && m === "GET") run = (patient) => portalView(patient);
  else if (n === 3 && c === "progress" && m === "POST") run = (patient) => portalProgress(req, patient);
  else if (n === 3 && c === "outcomes" && m === "POST") run = (patient) => portalOutcome(req, patient);
  else if (n === 3 && c === "videos" && m === "POST") run = (patient) => portalCreateVideo(req, patient);
  else if (n === 5 && c === "videos" && e === "ready" && m === "POST") run = (patient) => portalReadyVideo(patient, d);
  if (!run) throw noRoute();
  return run(await portalPatient(token ?? ""));
}

// ---------------------------------------------------------------- admin

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type StoredKey = "sarvam_api_key" | "soniox_api_key" | "anthropic_api_key";

async function compareStoredKey(name: StoredKey, given: unknown): Promise<"same" | "different" | "missing"> {
  clearSecretCache(name);
  const stored = await getSecret(name);
  if (!stored) return "missing";
  const want = typeof given === "string" ? given.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(want)) return "different";
  return timingSafeEqual(await sha256Hex(stored), want) ? "same" : "different";
}

async function adminKeysCheck(body: Row) {
  return {
    sarvam: await compareStoredKey("sarvam_api_key", body.sarvam_sha256),
    soniox: await compareStoredKey("soniox_api_key", body.soniox_sha256),
    anthropic: await compareStoredKey("anthropic_api_key", body.anthropic_sha256),
  };
}

async function checkAnthropicKey(key: string): Promise<"accepted" | "rejected" | "unknown"> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.ok) return "accepted";
    if (res.status === 401 || res.status === 403) return "rejected";
    return "unknown";
  } catch (_) {
    return "unknown";
  }
}

/** The trimmed key, or null when none was sent. The value itself never appears in an answer or a log. */
function sentKey(body: Row, field: string, label: string): string | null {
  const v = body[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(`The ${label} key must be text.`);
  const key = v.trim();
  if (!key) return null;
  if (key.length < 8 || key.length > 400 || /\s/.test(key)) throw bad(`The ${label} key does not look like a key (unexpected length or spaces).`);
  return key;
}

async function storeAndCheck(name: StoredKey, key: string | null, check: (key: string) => Promise<"accepted" | "rejected" | "unknown">): Promise<string> {
  if (!key) return "not sent";
  await setSecret(name, key);
  const verdict = await check(key);
  return verdict === "accepted" ? "stored, key accepted" : verdict === "rejected" ? "stored, key rejected" : "stored, could not check";
}

async function adminKeys(body: Row) {
  // Every value is checked for shape before any is stored.
  const sarvam = sentKey(body, "sarvam_api_key", "Sarvam");
  const soniox = sentKey(body, "soniox_api_key", "Soniox");
  const anthropic = sentKey(body, "anthropic_api_key", "Anthropic");
  const answer = {
    sarvam: await storeAndCheck("sarvam_api_key", sarvam, checkSarvamKey),
    soniox: await storeAndCheck("soniox_api_key", soniox, checkSonioxKey),
    anthropic: await storeAndCheck("anthropic_api_key", anthropic, checkAnthropicKey),
  };
  clearSecretCache();
  await audit({ action: "keys.sync", entity: "secret", meta: answer });
  return answer;
}

async function adminTestAccount() {
  const email = `physio-test-${randomHex(8)}@example.test`;
  const password = randomToken(18); // 24 characters
  const made = await createAccount({
    name: "Test practitioner",
    email,
    password,
    newClinic: { name: `Test clinic ${randomHex(3)}`, is_test: true },
  });
  await audit({ clinic_id: made.clinicId, practitioner_id: made.userId, action: "test_account.create", entity: "clinic", entity_id: made.clinicId });
  return { email, password, clinic_id: made.clinicId };
}

/** What a test clinic wrote for the people who run the service: its feedback, and the record of its closing. */
async function removeTestTraces(clinicId: string, closureId: string | null = null): Promise<void> {
  await db().from("physio_feedback").delete().eq("clinic_id", clinicId);
  if (closureId) await db().from("physio_closures").delete().eq("id", closureId);
}

/** Removes one test clinic: stored videos, auth users, then the clinic row (everything else cascades). */
async function deleteTestClinic(clinicId: string): Promise<boolean> {
  const [members, videos] = await Promise.all([
    db().from("physio_practitioners").select("id").eq("clinic_id", clinicId),
    db().from("physio_videos").select("storage_path").eq("clinic_id", clinicId),
  ]);
  if (members.error || videos.error) {
    console.error(`test cleanup: could not read clinic ${clinicId}`);
    return false;
  }
  await removeStoredVideos((videos.data ?? []).map((v) => v.storage_path));
  const { data: clinicFiles } = await db().from("physio_files").select("storage_path").eq("clinic_id", clinicId);
  await removeStoredFiles((clinicFiles ?? []).map((f) => f.storage_path));
  const ids = (members.data ?? []).map((m) => m.id);
  if (ids.length) {
    await db().from("physio_usage").delete().in("practitioner_id", ids);
    await db().from("physio_day_summaries").delete().in("practitioner_id", ids);
  }
  let usersGone = true;
  for (const id of ids) {
    // Deleting the auth user also removes its practitioner row.
    const { error } = await db().auth.admin.deleteUser(id);
    if (error && (error as { status?: number }).status !== 404) {
      console.error(`test cleanup: could not delete auth user ${id}: status ${(error as { status?: number }).status ?? "?"}`);
      usersGone = false;
    }
  }
  // Leave the clinic for the next run if a user is still attached to it.
  if (!usersGone) return false;
  const { error } = await db().from("physio_clinics").delete().eq("id", clinicId).eq("is_test", true);
  if (error) {
    console.error(`test cleanup: could not delete clinic ${clinicId}: ${error.code ?? "?"}`);
    return false;
  }
  await db().from("physio_audit").delete().eq("clinic_id", clinicId);
  await removeTestTraces(clinicId);
  return true;
}

async function adminTestCleanup(body: Row) {
  let minutes = 60;
  if (body.older_than_minutes !== undefined && body.older_than_minutes !== null) {
    minutes = Number(body.older_than_minutes);
    if (typeof body.older_than_minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) throw bad("older_than_minutes must be a number, 0 or more.");
  }
  let query = db().from("physio_clinics").select("id").eq("is_test", true);
  if (minutes > 0) query = query.lt("created_at", new Date(Date.now() - minutes * 60_000).toISOString());
  const { data, error } = await query.order("created_at", { ascending: true }).limit(200);
  if (error) throw dbFail("test clinics read", error);
  // A few at a time, and only for as long as one request may reasonably run. Whatever
  // is left is picked up by the next call.
  const clinics = data ?? [];
  const stopAt = Date.now() + 90_000;
  let deleted = 0;
  for (let i = 0; i < clinics.length && Date.now() < stopAt; i += 4) {
    const done = await Promise.all(clinics.slice(i, i + 4).map((clinic) => deleteTestClinic(clinic.id).catch(() => false)));
    deleted += done.filter(Boolean).length;
  }
  forgetPractitioner();
  return { deleted_clinics: deleted };
}

async function adminRoute(req: Request, route: string[]): Promise<unknown> {
  const [, b, c] = route;
  const n = route.length;
  if (req.method !== "POST") throw noRoute();
  if (b === "keys" && n === 3 && c === "check") {
    await requireAdmin(req, { oidcOnly: true });
    return adminKeysCheck(await readJson(req));
  }
  if (b === "keys" && n === 2) {
    await requireAdmin(req, { oidcOnly: true });
    return adminKeys(await readJson(req));
  }
  if (b === "test-account" && n === 2) {
    await requireAdmin(req);
    return adminTestAccount();
  }
  if (b === "test-cleanup" && n === 2) {
    await requireAdmin(req);
    return adminTestCleanup(await readJson(req));
  }
  throw noRoute();
}

// ---------------------------------------------------------------- router

type SignedInHandler = (p: Practitioner) => Promise<unknown>;

/** Finds the handler for a signed-in route. The caller is authenticated before it runs. */
function signedInRoute(req: Request, url: URL, route: string[]): SignedInHandler | null {
  const m = req.method;
  const [a, b, c, d] = route;
  const n = route.length;

  if (a === "me" && n === 1) {
    if (m === "GET") return (p) => getMe(p);
    if (m === "PATCH") return (p) => patchMe(req, p);
  }
  if (a === "me" && n === 2 && b === "password" && m === "PATCH") return async (p) => changePassword(p, await readJson(req));
  if (a === "me" && b === "google" && n === 2) {
    if (m === "POST") return async (p) => connectGoogle(p, await readJson(req));
    if (m === "DELETE") return (p) => disconnectGoogle(p);
  }
  if (a === "me" && b === "two-step") {
    if (n === 2 && m === "POST") return (p) => startTwoStep(req, p);
    if (n === 2 && m === "DELETE") return (p) => stopTwoStep(p);
    if (n === 3 && c === "confirm" && m === "POST") return async (p) => confirmTwoStep(req, p, await readJson(req));
  }
  if (a === "clinic") {
    if (n === 1 && m === "GET") return (p) => getClinic(p);
    if (n === 1 && m === "PATCH") return (p) => patchClinic(req, p);
    if (n === 2 && b === "join-code" && m === "POST") return (p) => newClinicJoinCode(p);
    if (n === 2 && b === "activity" && m === "GET") return (p) => clinicActivity(url, p);
    if (n === 2 && b === "export" && m === "GET") return (p) => exportClinic(url, p);
    if (n === 2 && b === "close" && m === "POST") return (p) => closeClinic(req, p);
    if (n === 2 && b === "invites" && m === "GET") return (p) => listInvites(p);
    if (n === 2 && b === "invites" && m === "POST") return (p) => createInvite(req, p);
    if (n === 3 && b === "invites" && m === "DELETE") return (p) => deleteInvite(p, c);
    if (n === 3 && b === "members" && m === "PATCH") return (p) => patchMember(req, p, c);
    if (n === 4 && b === "members" && d === "handover" && m === "POST") return (p) => handOver(req, p, c);
    if (n === 4 && b === "members" && d === "reset" && m === "POST") return (p) => createReset(p, c);
    if (n === 4 && b === "members" && d === "two-step-off" && m === "POST") return (p) => ownerStopTwoStep(p, c);
  }
  if (a === "appointments") {
    if (n === 1 && m === "GET") return (p) => listVisits(url, p);
    if (n === 1 && m === "POST") return (p) => createVisit(req, p);
    if (n === 2 && m === "PATCH") return (p) => patchVisit(req, p, b);
    if (n === 2 && m === "DELETE") return (p) => deleteVisit(p, b);
  }
  if (a === "today" && n === 1 && m === "GET") return (p) => todayView(url, p);
  if (a === "formats") {
    if (n === 1 && m === "GET") return (p) => listFormats(p);
    if (n === 1 && m === "POST") return (p) => createFormat(req, p);
    if (n === 2 && m === "PATCH") return (p) => patchFormat(req, p, b);
    if (n === 2 && m === "DELETE") return (p) => deleteFormat(p, b);
  }
  if (a === "patients") {
    if (n === 1 && m === "GET") return (p) => listPatients(url, p);
    if (n === 1 && m === "POST") return (p) => createPatient(req, p);
    if (n === 2 && b === "sample" && m === "POST") return (p) => createSamplePatient(p);
    if (n === 2 && m === "GET") return (p) => patientDetail(p, b);
    if (n === 2 && m === "PATCH") return (p) => patchPatient(req, p, b);
    if (n === 2 && m === "DELETE") return (p) => deletePatient(p, b);
    if (n === 3 && c === "plan" && m === "PUT") return (p) => putPlan(req, p, b);
    if (n === 4 && c === "plan" && d === "generate" && m === "POST") return (p) => generatePatientPlan(req, p, b);
    if (n === 4 && c === "plan" && d === "publish" && m === "POST") return (p) => publishPlan(req, p, b);
    if (n === 4 && c === "exercises" && d === "describe" && m === "POST") return (p) => describePatientExercise(req, p, b);
    if (n === 3 && c === "documents" && m === "POST") return (p) => createDocument(req, p, b);
    if (n === 3 && c === "share" && m === "POST") return (p) => createShare(p, b);
    if (n === 3 && c === "share" && m === "DELETE") return (p) => revokeShare(p, b);
    if (n === 3 && c === "videos" && m === "POST") return (p) => createVideo(req, p, b);
    if (n === 3 && c === "files" && m === "POST") return (p) => createFile(req, p, b);
    if (n === 3 && c === "outcomes" && m === "POST") return (p) => createOutcome(req, p, b);
    if (n === 3 && c === "export" && m === "GET") return (p) => exportPatient(p, b);
  }
  if (a === "sessions") {
    if (n === 1 && m === "GET") return (p) => listSessions(url, p);
    if (n === 1 && m === "POST") return (p) => createSession(req, p);
    if (n === 2 && m === "GET") return (p) => getSession(p, b);
    if (n === 2 && m === "PATCH") return (p) => patchSession(req, p, b);
    if (n === 2 && m === "DELETE") return (p) => deleteSession(p, b);
    if (n === 3 && m === "POST") {
      if (c === "transcribe") return (p) => transcribeChunk(req, url, p, b);
      if (c === "assist") return (p) => assistSession(req, p, b);
      if (c === "note") return (p) => writeNote(req, p, b);
      if (c === "sign") return (p) => signSession(req, p, b);
    }
  }
  if (a === "documents" && n === 2) {
    if (m === "GET") return (p) => getDocument(p, b);
    if (m === "PATCH") return (p) => patchDocument(req, p, b);
    if (m === "DELETE") return (p) => deleteDocument(p, b);
  }
  if (a === "outcomes" && n === 2 && m === "DELETE") return (p) => deleteOutcome(p, b);
  if (a === "files") {
    if (n === 3 && c === "ready" && m === "POST") return (p) => readyFile(p, b);
    if (n === 2 && m === "DELETE") return (p) => deleteFile(p, b);
  }
  if (a === "videos") {
    if (n === 3 && c === "ready" && m === "POST") return (p) => readyVideo(p, b);
    if (n === 2 && m === "DELETE") return (p) => deleteVideo(p, b);
  }
  if (a === "day-summary" && n === 1 && m === "POST") return (p) => daySummary(req, p);
  if (a === "feedback" && n === 1 && m === "POST") return (p) => sendFeedback(req, p);
  return null;
}

// ---------------------------------------------------------------- practice patient, feedback, whole-clinic export and closing

const SAMPLE_NAME = "Sample Patient";

/**
 * A practice record made of invented data, so a new person can open a note, edit it, sign it
 * and build a plan before seeing a real patient. One for each person; asking again returns it.
 */
async function createSamplePatient(p: Practitioner) {
  const { data: found, error: findError } = await db().from("physio_patients").select("*").eq("clinic_id", p.clinic_id).eq("practitioner_id", p.id).eq("is_sample", true).limit(1);
  if (findError) throw dbFail("sample patient read", findError);
  if (found?.length) {
    const { data: last } = await db().from("physio_sessions").select("id").eq("clinic_id", p.clinic_id).eq("patient_id", found[0].id).order("created_at", { ascending: false }).limit(1);
    return { patient: patientShape(found[0]), session_id: last?.[0]?.id ?? null, created: false };
  }
  const { data: patient, error } = await db()
    .from("physio_patients")
    .insert({
      name: SAMPLE_NAME,
      condition: "Left knee pain (invented record for practice)",
      clinic_id: p.clinic_id,
      created_by: p.id,
      practitioner_id: p.id,
      memory: normaliseMemory(null),
      is_sample: true,
    })
    .select("*")
    .single();
  if (error) throw dbFail("sample patient insert", error);
  const format = await resolveFormat(p.clinic_id, "followup");
  const transcript = FAKE_TRANSCRIPT_LINES.join(" ");
  const draft = fakeNote({ format, transcript, patient: briefOf(patient), mode: "dictation" });
  const { data: session, error: sessionError } = await db()
    .from("physio_sessions")
    .insert({
      clinic_id: p.clinic_id,
      patient_id: patient.id,
      practitioner_id: p.id,
      mode: "dictation",
      format_id: format.id,
      format,
      status: "drafted",
      consent: null,
      session_date: localDay(p.clinic.settings.timezone),
      note: normaliseNote(draft.note, format),
      needs_review: draft.needs_review,
      visit_summary: draft.visit_summary,
      llm_provider: "fake",
      llm_model: "sample",
    })
    .select("id")
    .single();
  if (sessionError) throw dbFail("sample session insert", sessionError);
  const { error: segmentError } = await db().from("physio_segments").insert({ session_id: session.id, seq: 0, start_ms: 0, dur_ms: 0, text: transcript, provider: "fake" });
  if (segmentError) throw dbFail("sample transcript insert", segmentError);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "patient.create", entity: "patient", entity_id: patient.id, meta: { sample: true } });
  return { patient: patientShape(patient), session_id: session.id, created: true };
}

const FEEDBACK_A_DAY = 20;

async function sendFeedback(req: Request, p: Practitioner) {
  const body = await readJson(req);
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
  if (text.length < 3) throw bad("Write a few words first.");
  const page = typeof body.page === "string" ? body.page.replace(/[^a-z/_-]/gi, "").slice(0, 60) : "";
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { count, error: countError } = await db().from("physio_feedback").select("id", { count: "exact", head: true }).eq("practitioner_id", p.id).gte("created_at", since);
  if (countError) throw dbFail("feedback count", countError);
  if ((count ?? 0) >= FEEDBACK_A_DAY) throw new HttpError(429, "daily_limit", "Thank you, that is the limit for one day. Please send the rest tomorrow.");
  const { error } = await db().from("physio_feedback").insert({ clinic_id: p.clinic_id, practitioner_id: p.id, role: p.role, page, body: text, version: VERSION });
  if (error) throw dbFail("feedback insert", error);
  return { ok: true };
}

const EXPORT_PAGE = 20;

/**
 * Everything the clinic holds, a page of patients at a time (the app joins the pages into one file).
 * Files and videos are listed by name; their contents are downloaded from each patient's record.
 */
async function exportClinic(url: URL, p: Practitioner) {
  requireOwner(p);
  const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset") ?? 0)) || 0);
  const { data: ids, error, count } = await db()
    .from("physio_patients")
    .select("id", { count: "exact" })
    .eq("clinic_id", p.clinic_id)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .range(offset, offset + EXPORT_PAGE - 1);
  if (error) throw dbFail("clinic export read", error);
  const patients = [];
  // A few at a time: each patient is a dozen reads.
  for (let i = 0; i < (ids ?? []).length; i += 4) {
    patients.push(...(await Promise.all((ids ?? []).slice(i, i + 4).map((row) => exportPatient(p, row.id as string, true)))));
  }
  const total = count ?? offset + patients.length;
  const next = offset + patients.length < total && patients.length > 0 ? offset + patients.length : null;
  const answer: Row = { total, offset, next_offset: next, patients };
  if (offset === 0) {
    const { data: people, error: peopleError } = await db().from("physio_practitioners").select("name,email,role,suspended_at,created_at").eq("clinic_id", p.clinic_id).order("created_at", { ascending: true });
    if (peopleError) throw dbFail("clinic export people", peopleError);
    answer.exported_at = new Date().toISOString();
    answer.exported_by = p.name;
    answer.clinic = { name: p.clinic.name, settings: p.clinic.settings };
    answer.people = (people ?? []).map((m: Row) => ({ name: m.name, email: m.email, role: m.role, access_off: Boolean(m.suspended_at), joined: m.created_at }));
    await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "clinic.export", entity: "clinic", entity_id: p.clinic_id, meta: { patients: total } });
  }
  return answer;
}

const sameName = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().toLowerCase() : "");

/**
 * The owner closes the clinic: every record, file, video, invite and account of the clinic is deleted.
 * It cannot be undone. The clinic row goes first (everything that hangs from it goes with it), then the
 * stored files, then the sign-in accounts. What is kept: that the clinic existed and when it was closed.
 */
async function closeClinic(req: Request, p: Practitioner) {
  requireOwner(p);
  const body = await readJson(req);
  if (!sameName(body.confirm) || sameName(body.confirm) !== sameName(p.clinic.name)) throw bad("Type the clinic's name exactly as it is shown to confirm.");
  const clinicId = p.clinic_id;
  const [members, videos, files, patients] = await Promise.all([
    db().from("physio_practitioners").select("id").eq("clinic_id", clinicId),
    db().from("physio_videos").select("storage_path").eq("clinic_id", clinicId),
    db().from("physio_files").select("storage_path").eq("clinic_id", clinicId),
    db().from("physio_patients").select("id", { count: "exact", head: true }).eq("clinic_id", clinicId),
  ]);
  for (const [what, r] of [["people", members], ["videos", videos], ["files", files], ["patients", patients]] as const) {
    if (r.error) throw dbFail(`close clinic ${what} read`, r.error);
  }
  const ids = (members.data ?? []).map((m) => m.id as string);
  const { data: closure, error: closureError } = await db()
    .from("physio_closures")
    .insert({ clinic_id: clinicId, clinic_name: p.clinic.name, people: ids.length, patients: patients.count ?? 0 })
    .select("id")
    .single();
  if (closureError) throw dbFail("closure insert", closureError);
  const { error } = await db().from("physio_clinics").delete().eq("id", clinicId);
  if (error) {
    await db().from("physio_closures").delete().eq("id", closure.id);
    throw dbFail("clinic delete", error);
  }
  await Promise.all([
    removeStoredVideos((videos.data ?? []).map((v) => v.storage_path)),
    removeStoredFiles((files.data ?? []).map((f) => f.storage_path)),
    db().from("physio_audit").delete().eq("clinic_id", clinicId),
    ids.length ? db().from("physio_day_summaries").delete().in("practitioner_id", ids) : Promise.resolve(),
  ]);
  let left = 0;
  for (const id of ids) {
    forgetPractitioner(id);
    const { error: userError } = await db().auth.admin.deleteUser(id);
    if (userError && (userError as { status?: number }).status !== 404) left++;
  }
  if (left) {
    console.error(`close clinic: ${left} sign-in account(s) could not be deleted`);
    await db().from("physio_closures").update({ users_left: left }).eq("id", closure.id);
  }
  // A test clinic leaves nothing behind for the people who run the service to read.
  if (p.clinic.is_test) await removeTestTraces(clinicId, left ? null : closure.id);
  return { ok: true, closed: true };
}

async function handle(req: Request, url: URL, route: string[]): Promise<Response> {
  const m = req.method;
  const [a, b] = route;
  const n = route.length;

  if (a === "health" && n === 1 && m === "GET") return json(await health());
  if (a === "auth" && n === 2 && b === "providers" && m === "GET") return json(await signInProviders());
  if (a === "auth" && n === 3 && b === "google" && route[2] === "finish" && m === "POST") return json(await googleFinish(req, await readJson(req)));
  if (a === "auth" && n === 2 && m === "POST") {
    if (b === "signup") return json(await signup(await readJson(req)));
    if (b === "login") return json(await login(await readJson(req)));
    if (b === "google") return json(await googleSignIn(await readJson(req)));
    if (b === "refresh") return json(await refresh(await readJson(req)));
    if (b === "reset") return json(await resetPassword(await readJson(req)));
  }
  if (a === "auth" && n === 3 && b === "mfa" && route[2] === "verify" && m === "POST") return json(await verifyTwoStep(req, await readJson(req)));
  if (a === "portal" && n >= 2) return json(await portalRoute(req, route));
  if (a === "admin") return json(await adminRoute(req, route));

  const run = signedInRoute(req, url, route);
  if (!run) throw noRoute();
  const p = await requirePractitioner(req);
  if (p.role === "front_desk" && !frontDeskMay(m, route)) throw new HttpError(403, "forbidden", "The front desk cannot open clinical records.");
  if (p.clinic.settings.require_two_step && !p.two_step && !twoStepSetupRoute(m, route)) {
    // What is remembered about a person may be a minute old: ask again before refusing someone who has just set it up.
    const fresh = await loadPractitioner(p.id, true);
    if (!fresh?.two_step) throw new HttpError(403, "two_step_needed", "Your clinic requires two-step sign-in. Set it up in your profile to continue.");
  }
  return json(await run(p));
}

/** Requests arrive as /functions/v1/physio/... or /physio/...; the route is what follows the first "physio". */
function routeOf(pathname: string): string[] {
  const parts = pathname.split("/").filter(Boolean);
  const at = parts.indexOf("physio");
  return (at >= 0 ? parts.slice(at + 1) : parts).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch (_) {
      return part;
    }
  });
}

/** The route with ids and the patient's link token taken out, so it is safe to log. */
function loggable(route: string[]): string {
  return "/" + route.map((part, i) => (route[0] === "portal" && i === 1 ? ":token" : /^[a-z-]{1,24}$/.test(part) ? part : ":id")).join("/");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return withCors(req, new Response(null, { status: 204, headers: CORS }));
  const res = await answer(req);
  // An answer sent while the caller is still uploading never arrives (see body.ts).
  await drain(req);
  return withCors(req, res);
});

/** Runs the route and turns whatever it throws into an answer. */
async function answer(req: Request): Promise<Response> {
  let route: string[] = [];
  try {
    const url = new URL(req.url);
    route = routeOf(url.pathname);
    return await handle(req, url, route);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status >= 500) {
        console.error(`${req.method} ${loggable(route)} -> ${err.status} ${err.code}`);
        await logError({ method: req.method, route: loggable(route), status: err.status, code: err.code, version: VERSION });
      }
      return fail(err.status, err.code, err.message);
    }
    const name = err instanceof Error ? err.name : "Error";
    if (name === "TimeoutError" || name === "AbortError") {
      console.error(`${req.method} ${loggable(route)} -> 504 upstream_timeout`);
      await logError({ method: req.method, route: loggable(route), status: 504, code: "upstream_timeout", version: VERSION });
      return fail(504, "upstream_timeout", "The AI service took too long to answer. Try again.");
    }
    // The log gets the error's name and where in the code it was thrown, never its message:
    // a message can quote what it failed on (a JSON parse error quotes the text, for example).
    const at = err instanceof Error ? (err.stack ?? "").split("\n").find((l) => l.trim().startsWith("at "))?.trim().slice(0, 200) ?? "" : "";
    console.error(`${req.method} ${loggable(route)} -> 500 ${name} ${at}`);
    await logError({ method: req.method, route: loggable(route), status: 500, code: name, version: VERSION });
    return fail(500, "server_error", "Something went wrong on the server. Try again.");
  }
}
