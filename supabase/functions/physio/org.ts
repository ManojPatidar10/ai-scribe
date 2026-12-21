// The organisation rules of the physio app: roles, who may open which patient, clinic
// settings, invites and visits in the schedule.
//
// Everything here is plain logic with no database or network use, so it is unit tested
// directly (tests/unit/physio-org.test.mjs).

import { HttpError } from "../scribe/util.ts";

type Row = Record<string, unknown>;

const bad = (message: string) => new HttpError(400, "bad_request", message);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

// ---------------------------------------------------------------- roles

/** `member` is a therapist. The name is kept from the first version of the app. */
export type Role = "owner" | "member" | "front_desk";
export const ROLES: readonly Role[] = ["owner", "member", "front_desk"];
export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);

// ---------------------------------------------------------------- clinic settings

export interface ClinicSettings {
  /** A therapist sees only the patients they are the therapist of. The owner sees everyone. */
  own_patients_only: boolean;
  /** Days a patient link works before it has to be made again. */
  link_days: number;
  /** Minutes without use before the app signs a person out. 0 turns this off. */
  idle_minutes: number;
  /** Whether the shared clinic code can be used to sign up. Off means invites only. */
  join_code_on: boolean;
  /** Days a signed note's transcript is kept before it is deleted. 0 keeps it for as long as the note. */
  transcript_days: number;
  /** Everyone in the clinic must set up two-step sign-in before they can open anything else. */
  require_two_step: boolean;
  /** The clinic's time zone. A day's limits run from its midnight to its midnight. */
  timezone: string;
  /** Most hours of audio the whole clinic may record in one day. 0 means no clinic limit. */
  daily_audio_hours: number;
}

export const DEFAULT_SETTINGS: ClinicSettings = { own_patients_only: true, link_days: 30, idle_minutes: 30, join_code_on: false, transcript_days: 0, require_two_step: false, timezone: "Australia/Sydney", daily_audio_hours: 0 };

const LIMITS = { link_days: [1, 365], idle_minutes: [0, 720], transcript_days: [0, 3650], daily_audio_hours: [0, 2000] } as const;

/** Whether this is a time zone name the runtime knows, such as "Australia/Perth". */
export function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string" || !v || v.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: v });
    return true;
  } catch (_) {
    return false;
  }
}

/** The date in a time zone at a moment, as YYYY-MM-DD. */
export function localDay(timeZone: string, at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: isTimeZone(timeZone) ? timeZone : "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function wholeBetween(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** What is stored for a clinic, with every missing or damaged value replaced by its default. */
export function normaliseSettings(raw: unknown): ClinicSettings {
  const s = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
  return {
    own_patients_only: typeof s.own_patients_only === "boolean" ? s.own_patients_only : DEFAULT_SETTINGS.own_patients_only,
    link_days: wholeBetween(s.link_days, ...LIMITS.link_days) ?? DEFAULT_SETTINGS.link_days,
    idle_minutes: wholeBetween(s.idle_minutes, ...LIMITS.idle_minutes) ?? DEFAULT_SETTINGS.idle_minutes,
    join_code_on: typeof s.join_code_on === "boolean" ? s.join_code_on : DEFAULT_SETTINGS.join_code_on,
    transcript_days: wholeBetween(s.transcript_days, ...LIMITS.transcript_days) ?? DEFAULT_SETTINGS.transcript_days,
    require_two_step: typeof s.require_two_step === "boolean" ? s.require_two_step : DEFAULT_SETTINGS.require_two_step,
    timezone: isTimeZone(s.timezone) ? s.timezone : DEFAULT_SETTINGS.timezone,
    daily_audio_hours: wholeBetween(s.daily_audio_hours, ...LIMITS.daily_audio_hours) ?? DEFAULT_SETTINGS.daily_audio_hours,
  };
}

/** The settings named in a request, checked. Settings that are not named are left as they are. */
export function settingsChange(raw: unknown): Partial<ClinicSettings> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("Send the settings as an object.");
  const s = raw as Row;
  const out: Partial<ClinicSettings> = {};
  for (const key of ["own_patients_only", "join_code_on", "require_two_step"] as const) {
    if (s[key] === undefined) continue;
    if (typeof s[key] !== "boolean") throw bad(`Send ${key} as true or false.`);
    out[key] = s[key] as boolean;
  }
  if (s.timezone !== undefined) {
    if (!isTimeZone(s.timezone)) throw bad("Send timezone as a time zone name, like Australia/Sydney.");
    out.timezone = s.timezone;
  }
  for (const key of ["link_days", "idle_minutes", "transcript_days", "daily_audio_hours"] as const) {
    if (s[key] === undefined) continue;
    const [min, max] = LIMITS[key];
    const n = wholeBetween(s[key], min, max);
    if (n === null) throw bad(`Send ${key} as a whole number from ${min} to ${max}.`);
    out[key] = n;
  }
  return out;
}

// ---------------------------------------------------------------- who may open what

export interface Viewer {
  id: string;
  role: Role;
  clinic: { settings: ClinicSettings };
}

/**
 * Whether this person may open a patient's clinical record: notes, transcripts, plan,
 * letters and videos. `therapistId` is the patient's therapist, or null when that person
 * has left and the owner has not handed the patient on yet.
 */
export function seesPatient(viewer: Viewer, therapistId: string | null | undefined): boolean {
  if (viewer.role === "owner") return true;
  if (viewer.role !== "member") return false; // the front desk never opens a clinical record
  if (!viewer.clinic.settings.own_patients_only) return true;
  return Boolean(therapistId) && therapistId === viewer.id;
}

/**
 * The routes the front desk may use: the schedule, and patients' names and contact
 * details. Every other signed-in route is clinical and is refused.
 */
export function frontDeskMay(method: string, route: string[]): boolean {
  const [a] = route;
  const n = route.length;
  if (a === "me") return true; // their own name, password and two-step sign-in
  if (a === "feedback" && n === 1) return method === "POST"; // anyone may tell us what went wrong
  if (a === "clinic" && n === 1 && method === "GET") return true;
  if (a === "today" && n === 1 && method === "GET") return true;
  if (a === "appointments" && n <= 2) return true;
  if (a === "patients" && n === 1) return method === "GET" || method === "POST";
  if (a === "patients" && n === 2) return method === "PATCH"; // contact details only; the handler limits the fields
  return false;
}

/**
 * The routes a person may still use when the clinic requires two-step sign-in and they
 * have not set it up: their own profile (which is where it is set up) and the clinic's name and settings.
 */
export function twoStepSetupRoute(method: string, route: string[]): boolean {
  const [a] = route;
  if (a === "me") return true;
  return a === "clinic" && route.length === 1 && method === "GET";
}

/** The patient fields the front desk may set. Clinical fields (condition, memory) are not among them. */
export const FRONT_DESK_PATIENT_FIELDS: readonly string[] = ["name", "dob", "sex", "phone", "email", "practitioner_id"];

// ---------------------------------------------------------------- invites

export const INVITE_DAYS = 7;
/** A password reset link from the owner works for this long. */
export const RESET_MINUTES = 60;
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

/** SHA-256 of a link token, as hex. Only this is stored, never the token. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Why an invite cannot be used by this email address now, or null when it can. */
export function inviteProblem(invite: { email: string; used_at: unknown; expires_at: unknown }, email: string, now = Date.now()): null | "used" | "expired" | "email" {
  if (invite.used_at) return "used";
  const ends = Date.parse(String(invite.expires_at ?? ""));
  if (!Number.isFinite(ends) || ends <= now) return "expired";
  if (invite.email.trim().toLowerCase() !== email.trim().toLowerCase()) return "email";
  return null;
}

// ---------------------------------------------------------------- visits

export const VISIT_KINDS = ["first", "follow_up", "review"] as const;
export const VISIT_STATUSES = ["booked", "cancelled", "no_show"] as const;
const TWO_YEARS_MS = 2 * 366 * 86_400_000;

/** A moment sent as text. It must say which time zone it is in, so 9:00 means the clinic's 9:00. */
export function instant(v: unknown, label: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    throw bad(`Send ${label} as a date and time with a time zone, like 2027-01-15T09:00:00+11:00.`);
  }
  const at = Date.parse(v);
  if (!Number.isFinite(at)) throw bad(`${label} is not a real date and time.`);
  return new Date(at).toISOString();
}

/** Validates the visit fields present in `body`. When creating, the patient and the start are required. */
export function visitFields(body: Row, creating: boolean, now = Date.now()): Row {
  const out: Row = {};
  if (creating) {
    if (!isUuid(body.patient_id)) throw bad("Choose the patient this visit is for.");
    out.patient_id = body.patient_id;
  }
  if (body.practitioner_id !== undefined) {
    if (!isUuid(body.practitioner_id)) throw bad("Choose the therapist for this visit.");
    out.practitioner_id = body.practitioner_id;
  }
  if (creating || body.starts_at !== undefined) {
    const at = instant(body.starts_at, "The start of the visit");
    if (Math.abs(Date.parse(at) - now) > TWO_YEARS_MS) throw bad("Choose a date within two years of today.");
    out.starts_at = at;
  }
  if (body.minutes !== undefined) {
    const minutes = wholeBetween(body.minutes, 5, 480);
    if (minutes === null) throw bad("Send the length of the visit as whole minutes, from 5 to 480.");
    out.minutes = minutes;
  } else if (creating) out.minutes = 30;
  if (body.kind !== undefined) {
    if (!(VISIT_KINDS as readonly unknown[]).includes(body.kind)) throw bad("The kind of visit must be first, follow_up or review.");
    out.kind = body.kind;
  }
  if (body.note !== undefined) {
    if (body.note !== null && typeof body.note !== "string") throw bad("Send the note as text.");
    const note = String(body.note ?? "").replace(/\s+/g, " ").trim();
    if (note.length > 300) throw bad("The note is too long. Use 300 characters or fewer.");
    out.note = note || null;
  }
  if (!creating && body.status !== undefined) {
    if (!(VISIT_STATUSES as readonly unknown[]).includes(body.status)) throw bad("The status must be booked, cancelled or no_show.");
    out.status = body.status;
  }
  return out;
}

/** Whether two visits share any time. One ending as the next starts is not a clash. */
export function overlaps(aStart: number, aMinutes: number, bStart: number, bMinutes: number): boolean {
  return aStart < bStart + bMinutes * 60_000 && bStart < aStart + aMinutes * 60_000;
}

/** The `from` and `to` of a schedule request: two moments, in order, at most 62 days apart. */
export function visitRange(from: unknown, to: unknown): { from: string; to: string } {
  const a = instant(from, "from");
  const b = instant(to, "to");
  const span = Date.parse(b) - Date.parse(a);
  if (span <= 0) throw bad("`to` must be after `from`.");
  if (span > 62 * 86_400_000) throw bad("Ask for 62 days or fewer at a time.");
  return { from: a, to: b };
}

/**
 * What the schedule shows for a visit: its own status unless it is booked, in which case
 * the linked session decides. A session that exists but is not signed is a note to sign.
 */
export function visitState(status: unknown, sessionStatus: unknown): "cancelled" | "no_show" | "signed" | "to_sign" | "booked" {
  if (status === "cancelled" || status === "no_show") return status;
  if (sessionStatus === "signed") return "signed";
  if (typeof sessionStatus === "string" && sessionStatus) return "to_sign";
  return "booked";
}

// ---------------------------------------------------------------- Google sign-in

/** The secret the browser keeps while it is away at Google (PKCE code verifier). */
export const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** The name to give a person who arrives through Google: what Google says, else the start of their address. */
export function googleName(user: { email?: unknown; user_metadata?: Record<string, unknown> | null }): string {
  const meta = user.user_metadata ?? {};
  const said = [meta.full_name, meta.name].find((v) => typeof v === "string" && v.trim());
  const name = (typeof said === "string" ? said : String(user.email ?? "").split("@")[0]).replace(/\s+/g, " ").trim();
  return (name || "New person").slice(0, 120);
}

/**
 * Whether the sign-in service made this person just now for a Google sign-in, so that
 * removing them loses nothing: they are minutes old and have no way in but Google.
 */
export function strayGoogleUser(user: { created_at?: unknown; identities?: unknown; app_metadata?: Record<string, unknown> | null }, now = Date.now()): boolean {
  const made = Date.parse(String(user.created_at ?? ""));
  if (!Number.isFinite(made) || now - made > 10 * 60_000 || now - made < -60_000) return false;
  const providers = Array.isArray(user.app_metadata?.providers) ? (user.app_metadata!.providers as unknown[]) : [];
  const identities = Array.isArray(user.identities) ? (user.identities as { provider?: unknown }[]) : [];
  const all = [...providers, ...identities.map((i) => i?.provider)];
  return all.length > 0 && all.every((p) => p === "google");
}

