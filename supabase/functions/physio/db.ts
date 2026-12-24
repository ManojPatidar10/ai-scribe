// Database access for the physio backend: the admin client, Vault secrets, the audit
// log and the daily usage caps. Nothing in this file knows about HTTP routes.
//
// All physio tables have row level security on and no policies, so only the admin
// client below (secret key) can read or write them. Tenancy is therefore enforced in
// code: every query in index.ts filters by the caller's clinic_id.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { HttpError } from "../scribe/util.ts";

// deno-lint-ignore no-explicit-any
export type Row = Record<string, any>;

/** Public by design (it is in the browser bundle of every Supabase app); used only to sign users in. */
const PUBLISHABLE_FALLBACK = "sb_publishable_Vc7aKhjMFqcucMALu_OGkg_Ul0FZUEj";

export const VIDEO_BUCKET = "physio-videos";

function keyFromEnv(jsonName: string, plainName: string): string {
  let key = "";
  try {
    const keys = JSON.parse(Deno.env.get(jsonName) ?? "{}");
    if (keys && typeof keys === "object") {
      const first = keys.default ?? Object.values(keys)[0];
      if (typeof first === "string") key = first;
    }
  } catch (_) {
    key = "";
  }
  return key || Deno.env.get(plainName) || "";
}

function projectUrl(): string {
  const url = Deno.env.get("SUPABASE_URL");
  if (!url) throw new HttpError(500, "not_configured", "The backend is missing its database address.");
  return url;
}

let admin: SupabaseClient | null = null;

/** The admin client. Never sign a user in on it: that would swap its key for the user's token. */
export function db(): SupabaseClient {
  if (admin) return admin;
  const key = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  if (!key) throw new HttpError(500, "not_configured", "The backend is missing its database credentials.");
  admin = createClient(projectUrl(), key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  return admin;
}

/** A throwaway client with the publishable key, for signInWithPassword and refreshSession only. */
export function publicClient(): SupabaseClient {
  const key = keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY") || PUBLISHABLE_FALLBACK;
  return createClient(projectUrl(), key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

/** Where the sign-in service is, and the publishable key it expects on every call. */
export function authService(): { url: string; key: string } {
  return { url: `${projectUrl()}/auth/v1`, key: keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY") || PUBLISHABLE_FALLBACK };
}

/** A failed query: log the Postgres code (never row data) and answer with a generic 500. */
export function dbFail(where: string, error: { code?: string; message?: string } | null): HttpError {
  console.error(`db ${where} failed: ${error?.code ?? "?"}`);
  return new HttpError(500, "server_error", "Something went wrong on the server. Try again.");
}

// ---------------------------------------------------------------- secrets (Supabase Vault)

/** Keys that the key-sync job can replace at any time are re-read after a minute. */
const SHORT_LIVED = new Set(["sarvam_api_key", "soniox_api_key", "anthropic_api_key"]);
const SHORT_TTL_MS = 60_000;
const LONG_TTL_MS = 5 * 60_000;

const secretCache = new Map<string, { value: string | null; at: number }>();

export async function getSecret(name: string): Promise<string | null> {
  const ttl = SHORT_LIVED.has(name) ? SHORT_TTL_MS : LONG_TTL_MS;
  const hit = secretCache.get(name);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const { data, error } = await db().rpc("get_app_secret", { secret_name: name });
  if (error) {
    console.error(`get_app_secret failed: ${error.code ?? "?"}`);
    throw new HttpError(500, "server_error", "The backend could not read its settings. Try again.");
  }
  const value = typeof data === "string" && data.trim() ? data.trim() : null;
  secretCache.set(name, { value, at: Date.now() });
  return value;
}

/** Forget one cached secret, or all of them. Called after /admin/keys stores a new key. */
export function clearSecretCache(name?: string): void {
  if (name) secretCache.delete(name);
  else secretCache.clear();
}

/** Stores a speech or writing key in Vault (the SQL function allows only those three names). */
export async function setSecret(name: "sarvam_api_key" | "soniox_api_key" | "anthropic_api_key", value: string): Promise<void> {
  const { error } = await db().rpc("set_app_secret", { secret_name: name, secret_value: value });
  clearSecretCache(name);
  if (error) {
    console.error(`set_app_secret failed for ${name}: ${error.code ?? "?"}`);
    throw new HttpError(500, "server_error", "The key could not be stored.");
  }
}

// ---------------------------------------------------------------- audit

export interface AuditEntry {
  clinic_id?: string | null;
  practitioner_id?: string | null;
  action: string;
  entity?: string | null;
  entity_id?: string | null;
  /** Counts, ids and codes only. Never names, note text, emails, tokens or keys. */
  meta?: Row | null;
}

/** Who did what, when. A failed audit write is logged and never fails the request. */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    const { error } = await db().from("physio_audit").insert({
      clinic_id: entry.clinic_id ?? null,
      practitioner_id: entry.practitioner_id ?? null,
      action: entry.action,
      entity: entry.entity ?? null,
      entity_id: entry.entity_id ?? null,
      meta: entry.meta ?? null,
    });
    if (error) console.error(`audit insert failed: ${entry.action} ${error.code ?? "?"}`);
  } catch (_) {
    console.error(`audit insert failed: ${entry.action}`);
  }
}

// ---------------------------------------------------------------- daily usage caps

export const DAILY_AUDIO_SECONDS = 8 * 60 * 60;
export const DAILY_GENERATIONS = 400;

/** Today's date in UTC as YYYY-MM-DD. Usage is counted per UTC day. */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

function dailyLimit(what: string): HttpError {
  return new HttpError(429, "daily_limit", `You have reached today's limit for ${what}. It resets at midnight.`);
}

async function addUsage(practitionerId: string, audioSeconds: number, generations: number, day: string): Promise<{ audio_seconds: number; generations: number }> {
  const { data, error } = await db().rpc("physio_add_usage", {
    p_practitioner: practitionerId,
    p_day: day,
    p_audio: audioSeconds,
    p_generations: generations,
  });
  if (error) throw dbFail("physio_add_usage", error);
  const row: Row = (Array.isArray(data) ? data[0] : data) ?? {};
  return { audio_seconds: Number(row.audio_seconds ?? 0), generations: Number(row.generations ?? 0) };
}

// A ceiling for the whole app in one day: a brake on runaway cost, not a plan limit.
// Change it with PHYSIO_APP_DAILY_AUDIO_HOURS and PHYSIO_APP_DAILY_GENERATIONS.
const APP_DAILY_AUDIO_HOURS = 1000;
const APP_DAILY_GENERATIONS = 50_000;

function appLimit(name: string, fallback: number): number {
  const n = Number(Deno.env.get(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const appTotals = new Map<string, { at: number; audio: number; generations: number }>();

/**
 * Throws 429 `daily_limit` when the whole app has used its day. `day` is the date the caller's
 * usage is counted under (their clinic's own date), so the ceiling is over the same rows.
 * Read at most once a minute for each date; a failed read never blocks work.
 */
async function checkAppCap(day: string): Promise<void> {
  let known = appTotals.get(day);
  if (!known || Date.now() - known.at > 60_000) {
    const { data, error } = await db().rpc("physio_usage_day", { p_day: day });
    if (error) {
      console.error(`physio_usage_day failed: ${error.code ?? "?"}`);
      return;
    }
    const row: Row = (Array.isArray(data) ? data[0] : data) ?? {};
    if (appTotals.size > 8) appTotals.clear();
    known = { at: Date.now(), audio: Number(row.audio_seconds ?? 0), generations: Number(row.generations ?? 0) };
    appTotals.set(day, known);
  }
  const over =
    known.audio >= appLimit("PHYSIO_APP_DAILY_AUDIO_HOURS", APP_DAILY_AUDIO_HOURS) * 3600 ||
    known.generations >= appLimit("PHYSIO_APP_DAILY_GENERATIONS", APP_DAILY_GENERATIONS);
  if (over) {
    console.error("app daily ceiling reached");
    throw new HttpError(429, "daily_limit", "The service has reached its limit for today. It resets at midnight. Tell the clinic owner.");
  }
}

const clinicTotals = new Map<string, { at: number; day: string; audio: number }>();

/**
 * The clinic's own ceiling on a day's recorded audio (clinic setting daily_audio_hours).
 * Read at most once a minute for each clinic; a failed read never blocks work.
 */
export async function checkClinicCap(clinicId: string, day: string, hours: number): Promise<void> {
  if (!(hours > 0)) return;
  let known = clinicTotals.get(clinicId);
  if (!known || known.day !== day || Date.now() - known.at > 60_000) {
    const { data, error } = await db().rpc("physio_clinic_usage", { p_clinic: clinicId, p_day: day });
    if (error) {
      console.error(`physio_clinic_usage failed: ${error.code ?? "?"}`);
      return;
    }
    if (clinicTotals.size > 2000) clinicTotals.clear();
    known = { at: Date.now(), day, audio: Number(data ?? 0) };
    clinicTotals.set(clinicId, known);
  }
  if (known.audio >= hours * 3600) {
    throw new HttpError(429, "daily_limit", `Your clinic has reached its limit of ${hours} hours of recording for today. It resets at midnight. The clinic owner can raise it.`);
  }
}

/**
 * Call before sending audio to the speech service. Throws 429 `daily_limit` at the cap.
 * `day` is the clinic's own date, so the limit runs from midnight to midnight where the clinic is.
 */
export async function checkAudioCap(practitionerId: string, day: string = utcDay()): Promise<void> {
  await checkAppCap(day);
  const { data, error } = await db()
    .from("physio_usage")
    .select("audio_seconds")
    .eq("practitioner_id", practitionerId)
    .eq("day", day)
    .maybeSingle();
  if (error) throw dbFail("usage read", error);
  if (Number(data?.audio_seconds ?? 0) >= DAILY_AUDIO_SECONDS) throw dailyLimit("recorded audio (8 hours)");
}

/** Call after the speech service answered. A failure here is logged; the transcript is already paid for. */
export async function addAudioUsage(practitionerId: string, seconds: number, day: string = utcDay()): Promise<void> {
  if (!(seconds > 0)) return;
  try {
    await addUsage(practitionerId, Math.round(seconds * 1000) / 1000, 0, day);
  } catch (_) {
    // dbFail has already logged the code.
  }
}

/**
 * Counts one model generation and throws 429 `daily_limit` once the day's cap is passed.
 * The count is taken before the model call, in one atomic statement, so requests that
 * arrive together cannot slip past the cap.
 */
export async function countGeneration(practitionerId: string, day: string = utcDay()): Promise<void> {
  await checkAppCap(day);
  const totals = await addUsage(practitionerId, 0, 1, day);
  if (totals.generations > DAILY_GENERATIONS) throw dailyLimit("drafting (400 a day)");
}

// ---------------------------------------------------------------- operator records

export interface AiUsageRow {
  task: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

/** Counts one paid model call (token numbers only). A failure here never stops the work. */
export async function addAiUsage(clinicId: string, practitionerId: string, day: string, u: AiUsageRow): Promise<void> {
  try {
    const { error } = await db().rpc("physio_add_ai_usage", {
      p_day: day,
      p_clinic: clinicId,
      p_practitioner: practitionerId,
      p_task: u.task,
      p_model: u.model,
      p_in: u.input_tokens,
      p_out: u.output_tokens,
      p_cache_read: u.cache_read_tokens,
      p_cache_write: u.cache_write_tokens,
    });
    if (error) console.error(`physio_add_ai_usage failed: ${error.code ?? "?"}`);
  } catch (_) {
    console.error("physio_add_ai_usage failed");
  }
}

/** Writes one server error to the log table: the route pattern and the code, never content. Never throws. */
export async function logError(entry: { method: string; route: string; status: number; code: string; version: string }): Promise<void> {
  try {
    const { error } = await db().from("physio_errors").insert({
      method: entry.method.slice(0, 10),
      route: entry.route.slice(0, 120),
      status: entry.status,
      code: entry.code.slice(0, 60),
      version: entry.version,
    });
    if (error) console.error(`error log failed: ${error.code ?? "?"}`);
  } catch (_) {
    console.error("error log failed");
  }
}

/** How many server errors were logged in the last hour, or null when that could not be read. */
export async function errorsLastHour(): Promise<number | null> {
  try {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { count, error } = await db().from("physio_errors").select("id", { count: "exact", head: true }).gte("at", since);
    return error ? null : count ?? 0;
  } catch (_) {
    return null;
  }
}
