// AI Scribe backend: one Supabase Edge Function that the web app talks to.
//
//   GET    /health                              public liveness check
//   POST   /login                               check the clinic access code
//   GET    /consent?lang=hi-IN                  consent wording in the patient's language
//   POST   /consent/audio?lang=hi-IN            the same wording, read aloud
//   POST   /encounters                          start a consultation (requires consent)
//   GET    /encounters                          recent consultations
//   GET    /encounters/:id                      one consultation with its transcript
//   PATCH  /encounters/:id                      save edits / finalise
//   DELETE /encounters/:id                      delete a consultation and its transcript
//   POST   /encounters/:id/transcribe           one audio chunk (<= 30 s) -> text
//   POST   /encounters/:id/summarise            transcript -> doctor's note + patient summary
//   POST   /encounters/:id/patient-summary      patient summary in another language
//   POST   /tts                                 read text aloud
//   GET    /selftest                            synthetic end-to-end test (separate token)
//
// Every route except /health and /selftest needs the clinic access code in the
// `x-access-code` header. Audio is passed to the speech service and never stored.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import {
  base64ToBytes,
  buildWav,
  bytesToBase64,
  CORS_HEADERS,
  errorResponse,
  HttpError,
  jsonResponse,
  parseWav,
  splitForSpeech,
  timingSafeEqual,
} from "./util.ts";
import { getLanguage, isLanguageCode, isSpokenLanguage, LANGUAGES } from "./languages.ts";
import { speechToText, textToSpeech, translateText } from "./sarvam.ts";
import { activeProvider, generateJson } from "./llm.ts";
import {
  buildLocaliseUserPrompt,
  buildNoteUserPrompt,
  buildTranslationCheckPrompt,
  CONSENT_SYSTEM_PROMPT,
  ENGLISH_LABELS,
  flattenForTranslation,
  groundingWarnings,
  hasWrongScript,
  isEmptyNote,
  LABELS_SYSTEM_PROMPT,
  lineProblem,
  LOCALISE_SYSTEM_PROMPT,
  normaliseClinicianNote,
  normaliseLabels,
  normalisePatientSummary,
  NOTE_SYSTEM_PROMPT,
  type PatientSummary,
  rebuildFromTranslation,
  reconcileSummaryWithPlan,
  type SummaryLabels,
  TRANSLATION_CHECK_PROMPT,
  translationCheckWarnings,
  translationWarnings,
  untranslatedItems,
} from "./prompts.ts";
import { CONSENT_ENGLISH, CONSENT_VERSION, consentToSpeech, flattenConsent, normaliseConsent, rebuildConsent } from "./consent.ts";
import { checkFixture, FIXTURES } from "./fixtures.ts";
import { MEDICINE_KEYTERMS } from "./keyterms.ts";

const VERSION = "1.0.0";
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const STT_MODE = "codemix"; // keeps English medical words in English letters inside Indian-language text
const STT_USE_KEYTERMS = true; // nudge recognition towards common medicine names (see keyterms.ts)
const LABELS_VERSION = "v3"; // bump when ENGLISH_LABELS in prompts.ts changes

// ---------------------------------------------------------------- database

let client: SupabaseClient | null = null;

function db(): SupabaseClient {
  if (client) return client;
  const url = Deno.env.get("SUPABASE_URL");
  let key = "";
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    key = keys.default ?? (Object.values(keys)[0] as string | undefined) ?? "";
  } catch (_) {
    key = "";
  }
  if (!key) key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !key) throw new HttpError(500, "not_configured", "The backend is missing its database credentials.");
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

const secretCache = new Map<string, { value: string | null; at: number }>();

async function getSecret(name: string): Promise<string | null> {
  const hit = secretCache.get(name);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  const { data, error } = await db().rpc("get_app_secret", { secret_name: name });
  if (error) {
    console.error("get_app_secret failed:", error.message);
    throw new HttpError(500, "secret_store_error", "The backend could not read its settings.");
  }
  const value = typeof data === "string" && data ? data : null;
  secretCache.set(name, { value, at: Date.now() });
  return value;
}

async function sarvamKey(): Promise<string> {
  const key = Deno.env.get("SARVAM_API_KEY") || (await getSecret("sarvam_api_key"));
  if (!key) throw new HttpError(500, "not_configured", "No Sarvam AI key is stored for this app.");
  return key;
}

async function audit(encounterId: string | null, event: string, detail: Record<string, unknown> = {}) {
  const { error } = await db().from("audit_log").insert({ encounter_id: encounterId, event, detail });
  if (error) console.error("audit insert failed:", event, error.message);
}

// ---------------------------------------------------------------- auth

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function requireAccess(req: Request) {
  const given = (req.headers.get("x-access-code") ?? "").trim().toUpperCase();
  const expected = await getSecret("access_code");
  if (!expected) throw new HttpError(500, "not_configured", "No access code is configured for this app.");
  if (!given || !timingSafeEqual(given, expected.toUpperCase())) {
    await sleep(500); // slows down guessing
    throw new HttpError(401, "bad_access_code", "That access code is not correct.");
  }
}

// ---------------------------------------------------------------- helpers

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch (_) {
    throw new HttpError(400, "bad_request", "The request body must be JSON.");
  }
}

function cleanText(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

async function loadEncounter(id: string): Promise<Row> {
  if (!UUID_RE.test(id)) throw new HttpError(404, "not_found", "That consultation does not exist.");
  const { data, error } = await db().from("encounters").select("*").eq("id", id).maybeSingle();
  if (error) throw new HttpError(500, "db_error", error.message);
  if (!data) throw new HttpError(404, "not_found", "That consultation does not exist. It may have been deleted.");
  return data;
}

async function loadSegments(id: string): Promise<Row[]> {
  const { data, error } = await db()
    .from("segments")
    .select("seq,text,language_code,start_seconds,duration_seconds")
    .eq("encounter_id", id)
    .order("seq", { ascending: true });
  if (error) throw new HttpError(500, "db_error", error.message);
  return data ?? [];
}

function transcriptOf(segments: Row[]): string {
  return segments.map((s) => (s.text ?? "").trim()).filter(Boolean).join("\n");
}

async function updateEncounter(id: string, patch: Row): Promise<Row> {
  const { data, error } = await db().from("encounters").update(patch).eq("id", id).select("*").single();
  if (error) throw new HttpError(500, "db_error", error.message);
  return data;
}

// ---------------------------------------------------------------- consent

/** True when every line of a consent statement is present and really translated. */
function consentIsTranslated(content: unknown, lang: string): boolean {
  const c = normaliseConsent(content);
  if (!c) return false;
  const lines = flattenConsent(c);
  return Object.entries(flattenConsent(CONSENT_ENGLISH)).every(([k, text]) => !lineProblem(text, lines[k], lang));
}

async function getConsent(lang: string) {
  if (lang === "en-IN") {
    return { language: lang, version: CONSENT_VERSION, content: CONSENT_ENGLISH, source: "master", translated: true };
  }
  const { data: cached } = await db()
    .from("consent_texts")
    .select("content,source")
    .eq("language_code", lang)
    .eq("version", CONSENT_VERSION)
    .maybeSingle();
  if (cached?.content && consentIsTranslated(cached.content, lang)) {
    return { language: lang, version: CONSENT_VERSION, content: cached.content, source: cached.source, translated: true };
  }
  const language = getLanguage(lang)!;
  const source = flattenConsent(CONSENT_ENGLISH);
  try {
    const key = await sarvamKey();
    let lines: Record<string, string> = {};
    let model = "sarvam-translate:v1";
    try {
      const user = `Target language: ${language.name} (${language.native}), language code ${language.code}.\n\nTranslate every value of this JSON object:\n${JSON.stringify(source, null, 2)}`;
      const r = await generateJson(key, CONSENT_SYSTEM_PROMPT, user, { maxTokens: 2500 });
      if (r.data && typeof r.data === "object") lines = { ...(r.data as Record<string, string>) };
      model = r.model;
    } catch (err) {
      if (err instanceof HttpError && err.code === "credits_exhausted") throw err;
      console.error("consent translation failed:", err instanceof Error ? err.message : err);
    }
    // Any line the model dropped or left in English goes to the translation model.
    await repairLines(key, source, lines, lang);
    const content = rebuildConsent(lines);
    if (content && consentIsTranslated(content, lang)) {
      // A new wording replaces any cached read-aloud audio made from the old one.
      await db().from("consent_texts").upsert({ language_code: lang, version: CONSENT_VERSION, content, source: `machine:${model}`, audio_mp3_base64: null });
      return { language: lang, version: CONSENT_VERSION, content, source: `machine:${model}`, translated: true };
    }
  } catch (err) {
    if (err instanceof HttpError && err.code === "credits_exhausted") throw err;
    console.error("consent translation failed:", err instanceof Error ? err.message : err);
  }
  // Never block the clinic: fall back to English, clearly flagged, to be explained verbally.
  return { language: lang, version: CONSENT_VERSION, content: CONSENT_ENGLISH, source: "master", translated: false };
}

async function getConsentAudio(lang: string) {
  const language = getLanguage(lang);
  if (!language?.tts) throw new HttpError(422, "tts_unavailable", `Read-aloud is not available for ${language?.name ?? lang}.`);
  const consent = await getConsent(lang);
  if (!consent.translated) throw new HttpError(422, "tts_unavailable", "The consent text is not available in this language yet.");
  if (lang !== "en-IN") {
    const { data } = await db()
      .from("consent_texts")
      .select("audio_mp3_base64")
      .eq("language_code", lang)
      .eq("version", CONSENT_VERSION)
      .maybeSingle();
    if (data?.audio_mp3_base64) return { audio_base64: data.audio_mp3_base64, mime: "audio/mpeg", cached: true };
  }
  const speech = await textToSpeech(await sarvamKey(), consentToSpeech(consent.content).slice(0, 2400), lang, { pace: 0.95 });
  if (lang !== "en-IN") {
    await db().from("consent_texts").update({ audio_mp3_base64: speech.audioBase64 }).eq("language_code", lang).eq("version", CONSENT_VERSION);
  }
  return { audio_base64: speech.audioBase64, mime: speech.mime, cached: false };
}

// ---------------------------------------------------------------- pipeline

async function transcribeChunk(
  enc: Row,
  seq: number,
  audio: Uint8Array,
  mime: string,
  meta: { start?: number; duration?: number; language?: string; keyterms?: boolean },
) {
  if (enc.status === "finalised") throw new HttpError(409, "finalised", "This consultation is finalised. Reopen it before adding audio.");
  const language = meta.language && isSpokenLanguage(meta.language) ? meta.language : enc.spoken_language;
  const useKeyterms = meta.keyterms ?? STT_USE_KEYTERMS;
  const result = await speechToText(await sarvamKey(), audio, { language, mode: STT_MODE, mime, keyterms: useKeyterms ? MEDICINE_KEYTERMS : undefined });
  const { error } = await db().from("segments").upsert({
    encounter_id: enc.id,
    seq,
    text: result.transcript,
    language_code: result.language_code,
    start_seconds: meta.start ?? null,
    duration_seconds: meta.duration ?? null,
  });
  if (error) throw new HttpError(500, "db_error", error.message);
  const end = (meta.start ?? 0) + (meta.duration ?? 0);
  const patch: Row = { stt_model: result.model };
  if (end > Number(enc.duration_seconds ?? 0)) patch.duration_seconds = Math.round(end * 10) / 10;
  if (enc.status === "consented") patch.status = "recording";
  await updateEncounter(enc.id, patch);
  return { seq, text: result.transcript, language_code: result.language_code };
}

async function summariseEncounter(enc: Row) {
  const segments = await loadSegments(enc.id);
  const transcript = transcriptOf(segments);
  if (transcript.replace(/\s/g, "").length < 15) {
    throw new HttpError(422, "transcript_too_short", "There is not enough speech in this recording to write a note.");
  }
  const spoken = getLanguage(enc.spoken_language)?.name ?? null;
  const draft = async () => {
    const r = await generateJson(
      await sarvamKey(),
      NOTE_SYSTEM_PROMPT,
      buildNoteUserPrompt({ transcript, patientAge: enc.patient_age, patientSex: enc.patient_sex, spokenLanguage: spoken }),
      { maxTokens: 6000 },
    );
    const out = (r.data ?? {}) as Row;
    return { r, out, note: normaliseClinicianNote(out.clinician_note) };
  };
  let { r, out, note } = await draft();
  // The model occasionally returns an empty note for a perfectly good transcript.
  // For anything longer than a few sentences, ask once more before believing it.
  if ((out.is_consultation === false || isEmptyNote(note)) && transcript.length > 200) {
    console.error(`empty note on first attempt (is_consultation=${out.is_consultation}, transcript ${transcript.length} chars); retrying`);
    const second = await draft();
    if (!isEmptyNote(second.note)) ({ r, out, note } = second);
  }
  // Two checks that do not rely on the model: every prescribed medicine and dose must
  // be in the transcript as written, and must reach the patient's summary.
  note.needs_review = [...new Set([...note.needs_review, ...groundingWarnings(note, transcript)])].slice(0, 15);
  const summary = reconcileSummaryWithPlan(note, normalisePatientSummary(out.patient_summary));
  const isConsultation = out.is_consultation !== false && !isEmptyNote(note);
  const updated = await updateEncounter(enc.id, {
    clinician_note: note,
    patient_summary_en: summary,
    patient_summary_local: null,
    patient_summary_language: null,
    status: "summarised",
    note_edited: false,
    llm_provider: r.provider,
    llm_model: r.model,
  });
  await audit(enc.id, "note_generated", { provider: r.provider, model: r.model, transcript_chars: transcript.length });
  return { encounter: updated, is_consultation: isConsultation };
}

/** Repair lines the model dropped, left in English or changed a number in, one at a time. */
async function repairLines(key: string, source: Record<string, string>, lines: Record<string, string>, lang: string, gender?: "Male" | "Female"): Promise<number> {
  let repaired = 0;
  for (const [k, text] of Object.entries(source)) {
    const problem = lineProblem(text, lines[k], lang);
    if (!problem || repaired >= 15) continue;
    try {
      const fixed = await translateText(key, text, lang, { speakerGender: gender });
      if (!fixed) continue;
      // Take the repair if it is clean, or if what we had was missing or untranslated.
      if (!lineProblem(text, fixed, lang) || problem !== "numbers") {
        lines[k] = fixed;
        repaired++;
      }
    } catch (err) {
      if (err instanceof HttpError && err.code === "credits_exhausted") throw err;
      console.error(`line repair failed for ${k}:`, err instanceof Error ? err.message : err);
    }
  }
  return repaired;
}

/** Headings of the patient handout in a language: translated once, then cached. */
async function getLabels(lang: string): Promise<{ labels: SummaryLabels; source: string }> {
  if (lang === "en-IN") return { labels: ENGLISH_LABELS, source: "master" };
  const { data: cached } = await db().from("label_texts").select("labels,source").eq("language_code", lang).eq("version", LABELS_VERSION).maybeSingle();
  if (cached?.labels && !hasWrongScript(JSON.stringify(cached.labels), lang)) return { labels: normaliseLabels(cached.labels), source: cached.source };
  const language = getLanguage(lang)!;
  const key = await sarvamKey();
  const source = { ...ENGLISH_LABELS } as Record<string, string>;
  let lines: Record<string, string> = {};
  let model = "sarvam-translate:v1";
  try {
    const r = await generateJson(key, LABELS_SYSTEM_PROMPT, `Target language: ${language.name} (${language.native}), language code ${language.code}.\n\nTranslate every value of this JSON object:\n${JSON.stringify(source, null, 2)}`, { maxTokens: 1500 });
    if (r.data && typeof r.data === "object") lines = { ...(r.data as Record<string, string>) };
    model = r.model;
  } catch (err) {
    if (err instanceof HttpError && err.code === "credits_exhausted") throw err;
    console.error("label translation failed:", err instanceof Error ? err.message : err);
  }
  await repairLines(key, source, lines, lang);
  // Headings do not end in a full stop.
  for (const k of Object.keys(source)) {
    if (k !== "disclaimer" && typeof lines[k] === "string") lines[k] = lines[k].trim().replace(/[.।॥۔]+$/u, "").trim();
  }
  const complete = Object.entries(source).every(([k, text]) => !lineProblem(text, lines[k], lang));
  const labels = normaliseLabels(lines);
  // Only a complete set is cached; an incomplete one is retried on the next visit.
  if (complete) await db().from("label_texts").upsert({ language_code: lang, version: LABELS_VERSION, labels, source: `machine:${model}` });
  return { labels, source: complete ? `machine:${model}` : "partial" };
}

async function localiseSummary(enc: Row, lang: string, override?: unknown) {
  const language = getLanguage(lang)!;
  const english: PatientSummary = normalisePatientSummary(override ?? enc.patient_summary_en);
  if (!english.summary && !english.medicines.length && !english.do.length) {
    throw new HttpError(422, "no_summary", "Write the note first. There is no patient summary to translate yet.");
  }
  let local: Row;
  if (lang === "en-IN") {
    local = { language: lang, labels: ENGLISH_LABELS, summary: english, warnings: [], model: null };
  } else {
    const key = await sarvamKey();
    const source = flattenForTranslation(english);
    const gender = /^f/i.test(enc.patient_sex ?? "") ? "Female" : /^m/i.test(enc.patient_sex ?? "") ? "Male" : undefined;
    const [{ labels }, r] = await Promise.all([
      getLabels(lang),
      generateJson(key, LOCALISE_SYSTEM_PROMPT, buildLocaliseUserPrompt(english, language, { patientSex: enc.patient_sex }), { maxTokens: 6000 }),
    ]);
    const lines = (r.data && typeof r.data === "object" ? { ...(r.data as Row) } : {}) as Record<string, string>;
    const repaired = await repairLines(key, source, lines, lang, gender);
    const summary = rebuildFromTranslation(english, lines);

    // Mechanical checks first, then a second model pass that compares meaning line by line.
    const warnings = translationWarnings(english, summary, lang);
    const left = untranslatedItems(english, summary);
    if (left.length) warnings.push(`Left in English: ${left.map((t) => `"${t}"`).join(", ")}.`);
    let meaningChecked = false;
    try {
      const check = await generateJson(key, TRANSLATION_CHECK_PROMPT, buildTranslationCheckPrompt(source, lines, language), { maxTokens: 1500 });
      warnings.push(...translationCheckWarnings(check.data, source));
      meaningChecked = true;
    } catch (err) {
      if (err instanceof HttpError && err.code === "credits_exhausted") throw err;
      console.error("translation meaning check failed:", err instanceof Error ? err.message : err);
    }
    local = { language: lang, labels, summary, warnings, model: r.model, repaired_lines: repaired, meaning_checked: meaningChecked };
  }
  const patch: Row = { patient_summary_local: local, patient_summary_language: lang, summary_language: lang };
  if (override) patch.patient_summary_en = english;
  const updated = await updateEncounter(enc.id, patch);
  await audit(enc.id, "patient_summary_localised", { language: lang, warnings: local.warnings.length });
  return { encounter: updated };
}

// ---------------------------------------------------------------- self test

async function buildFixtureAudio(lang: string): Promise<{ chunks: string[]; seconds: number; cached: boolean }> {
  const fixture = FIXTURES[lang];
  const name = `audio:${fixture.name}`;
  const { data: cached } = await db().from("test_fixtures").select("content,meta").eq("name", name).maybeSingle();
  if (cached?.content) {
    const parsed = JSON.parse(cached.content);
    return { chunks: parsed.chunks, seconds: parsed.seconds, cached: true };
  }
  const key = await sarvamKey();
  const rate = 16000;
  const gap = new Uint8Array(rate * 2 * 0.4); // 0.4 s of silence between speakers
  const turns: Uint8Array[] = [];
  for (const turn of fixture.turns) {
    const speech = await textToSpeech(key, turn.text, lang, {
      speaker: turn.speaker === "doctor" ? "shubh" : "priya",
      codec: "wav",
      sampleRate: rate,
    });
    const wav = parseWav(base64ToBytes(speech.audioBase64));
    if (wav.sampleRate !== rate) throw new HttpError(500, "fixture_error", `Unexpected sample rate ${wav.sampleRate}`);
    turns.push(wav.pcm);
  }
  // Pack whole turns into chunks of at most 27 seconds, exactly as the browser sends them.
  const maxBytes = rate * 2 * 27;
  const chunks: Uint8Array[] = [];
  let current: Uint8Array[] = [];
  let size = 0;
  const flush = () => {
    if (!size) return;
    const merged = new Uint8Array(size);
    let o = 0;
    for (const part of current) { merged.set(part, o); o += part.length; }
    chunks.push(merged);
    current = [];
    size = 0;
  };
  for (const pcm of turns) {
    let rest = pcm;
    while (rest.length > maxBytes) {
      flush();
      chunks.push(rest.subarray(0, maxBytes));
      rest = rest.subarray(maxBytes);
    }
    if (size + rest.length + gap.length > maxBytes) flush();
    current.push(rest, gap);
    size += rest.length + gap.length;
  }
  flush();
  const seconds = chunks.reduce((n, c) => n + c.length, 0) / (rate * 2);
  const encoded = chunks.map((c) => bytesToBase64(buildWav(c, rate)));
  await db().from("test_fixtures").upsert({ name, content: JSON.stringify({ chunks: encoded, seconds }), meta: { language: lang, seconds } });
  return { chunks: encoded, seconds, cached: false };
}

async function selfTest(url: URL) {
  const token = url.searchParams.get("token") ?? "";
  const expected = await getSecret("selftest_token");
  if (!expected || !timingSafeEqual(token, expected)) {
    await sleep(500);
    throw new HttpError(401, "bad_token", "Self-test token is missing or wrong.");
  }
  const step = url.searchParams.get("step") ?? "status";
  const lang = url.searchParams.get("lang") ?? "hi-IN";
  const started = Date.now();
  const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  if (step === "status") {
    const { count } = await db().from("encounters").select("id", { count: "exact", head: true });
    return { ok: true, step, version: VERSION, note_model: activeProvider(), fixtures: Object.keys(FIXTURES), encounters: count ?? 0 };
  }
  if (step === "cleanup") {
    const { data, error } = await db().from("encounters").delete().eq("is_test", true).select("id");
    if (error) throw new HttpError(500, "db_error", error.message);
    return { ok: true, step, deleted: data?.length ?? 0 };
  }
  if (step === "consent") {
    const consent = await getConsent(lang);
    return { ok: consent.translated, step, lang, consent, took: took() };
  }
  if (step === "prewarm") {
    // Translate and cache the consent wording and the handout headings for one language.
    if (!isLanguageCode(lang)) throw new HttpError(400, "bad_request", "Unknown language.");
    const consent = await getConsent(lang);
    const labels = await getLabels(lang);
    return { ok: consent.translated && labels.source !== "partial", step, lang, consent_source: consent.source, consent_title: consent.content.title, consent_agree: consent.content.agree, consent_decline: consent.content.decline, labels: labels.labels, labels_source: labels.source, took: took() };
  }

  const fixture = FIXTURES[lang];
  if (!fixture) throw new HttpError(400, "bad_request", `No self-test script for ${lang}. Available: ${Object.keys(FIXTURES).join(", ")}`);

  if (step === "fixture") {
    const audio = await buildFixtureAudio(lang);
    return { ok: true, step, lang, chunks: audio.chunks.length, seconds: audio.seconds, cached: audio.cached, took: took() };
  }
  if (step === "stt") {
    const audio = await buildFixtureAudio(lang);
    const { data: enc, error } = await db().from("encounters").insert({
      patient_label: `Self-test ${fixture.name}`,
      clinician_name: "Self-test",
      spoken_language: url.searchParams.get("spoken") ?? "unknown",
      summary_language: url.searchParams.get("summary") ?? lang,
      consent_given: true,
      consent_at: new Date().toISOString(),
      consent_method: "verbal_confirmed_by_clinician",
      consent_language: lang,
      consent_text_version: CONSENT_VERSION,
      is_test: true,
    }).select("*").single();
    if (error) throw new HttpError(500, "db_error", error.message);
    const results = [];
    let start = 0;
    for (let i = 0; i < audio.chunks.length; i++) {
      const bytes = base64ToBytes(audio.chunks[i]);
      const duration = (bytes.length - 44) / 32000;
      const keyterms = url.searchParams.has("keyterms") ? url.searchParams.get("keyterms") === "1" : undefined;
      results.push(await transcribeChunk(enc, i, bytes, "audio/wav", { start, duration, keyterms }));
      start += duration;
    }
    return { ok: results.some((r) => r.text.length > 0), step, lang, encounter_id: enc.id, segments: results, took: took() };
  }

  if (step === "loopback") {
    // Calls this backend's own public address exactly as the browser does: raw WAV
    // uploads, JSON requests and the access-code header, through the API gateway.
    const audio = await buildFixtureAudio(lang);
    const summaryLang = url.searchParams.get("summary") ?? lang;
    const base = `${Deno.env.get("SUPABASE_URL")}/functions/v1/scribe`;
    const code = (await getSecret("access_code")) ?? "";
    const call = async (method: string, path: string, body?: unknown, raw?: Uint8Array) => {
      const headers: Record<string, string> = { "x-access-code": code };
      let payload: BodyInit | undefined;
      if (raw) { headers["content-type"] = "audio/wav"; payload = raw as unknown as BodyInit; }
      else if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
      const res = await fetch(base + path, { method, headers, body: payload });
      return { status: res.status, body: (await res.json().catch(() => null)) as Row | null };
    };
    const steps: { name: string; pass: boolean; detail?: string }[] = [];
    const step_ = (name: string, pass: boolean, detail?: string) => steps.push(detail ? { name, pass, detail } : { name, pass });

    const wrong = await fetch(base + "/login", { method: "POST", headers: { "x-access-code": "WRONG-CODE-0000", "content-type": "application/json" }, body: "{}" });
    step_("a wrong access code is refused", wrong.status === 401, String(wrong.status));
    await wrong.body?.cancel();

    const consent = { method: "verbal_confirmed_by_clinician", language: lang };
    const refused = await call("POST", "/encounters", { patient_label: "Self-test loopback", consent: { ...consent, given: false } });
    step_("no consultation can be created without consent", refused.status === 403, String(refused.status));

    const created = await call("POST", "/encounters", {
      patient_label: `Self-test loopback ${fixture.name}`, clinician_name: "Self-test", spoken_language: "unknown",
      summary_language: summaryLang, consent: { ...consent, given: true },
    });
    const id = created.body?.encounter?.id as string | undefined;
    step_("a consultation is created once consent is given", created.status === 201 && Boolean(id), String(created.status));
    if (!id) return { ok: false, step, lang, steps, took: took() };
    await db().from("encounters").update({ is_test: true }).eq("id", id);

    let start = 0;
    const texts: string[] = [];
    for (let i = 0; i < audio.chunks.length; i++) {
      const bytes = base64ToBytes(audio.chunks[i]);
      const duration = (bytes.length - 44) / 32000;
      const r = await call("POST", `/encounters/${id}/transcribe?seq=${i}&start=${start.toFixed(2)}&dur=${duration.toFixed(2)}&lang=unknown`, undefined, bytes);
      step_(`audio chunk ${i + 1} (${duration.toFixed(1)} s, raw WAV upload) is transcribed`, r.status === 200 && Boolean(r.body?.text), `${r.status} ${r.body?.language_code ?? r.body?.error?.code ?? ""}`);
      texts.push(r.body?.text ?? "");
      start += duration;
    }

    const tooBig = await call("POST", `/encounters/${id}/transcribe?seq=99`, undefined, new Uint8Array(500));
    step_("an empty audio chunk is rejected", tooBig.status === 400, String(tooBig.status));

    const written = await call("POST", `/encounters/${id}/summarise`, {});
    const checks = checkFixture(fixture, { n: written.body?.encounter?.clinician_note, s: written.body?.encounter?.patient_summary_en });
    step_("the note is written", written.status === 200 && written.body?.is_consultation === true, String(written.status));
    step_(`the note contains the facts of the scripted consultation (${checks.filter((c) => c.pass).length}/${checks.length})`, checks.every((c) => c.pass), checks.filter((c) => !c.pass).map((c) => c.label).join("; "));

    const local = await call("POST", `/encounters/${id}/patient-summary`, { language: summaryLang });
    const warnings = (local.body?.encounter?.patient_summary_local?.warnings ?? []) as string[];
    step_(`the patient summary is written in ${summaryLang}`, local.status === 200 && Boolean(local.body?.encounter?.patient_summary_local?.summary?.summary), String(local.status));
    step_("the translation keeps every medicine, number and list item", warnings.length === 0, warnings.join(" "));

    const edited = await call("PATCH", `/encounters/${id}`, { clinician_note: { ...(written.body?.encounter?.clinician_note ?? {}), assessment: "Edited by self-test" }, status: "finalised" });
    step_("edits are saved and the note can be finalised", edited.status === 200 && edited.body?.encounter?.status === "finalised" && edited.body?.encounter?.clinician_note?.assessment === "Edited by self-test", String(edited.status));

    const late = await call("POST", `/encounters/${id}/transcribe?seq=50&start=0&dur=1`, undefined, base64ToBytes(audio.chunks[0]).subarray(0, 44 + 32000));
    step_("a finalised consultation refuses new audio", late.status === 409, String(late.status));

    const fetched = await call("GET", `/encounters/${id}`);
    step_("the consultation can be read back with its transcript", fetched.status === 200 && (fetched.body?.segments?.length ?? 0) === audio.chunks.length, String(fetched.status));

    const result = {
      transcript: texts.join("\n"),
      clinician_note: written.body?.encounter?.clinician_note ?? null,
      patient_summary_en: written.body?.encounter?.patient_summary_en ?? null,
      patient_summary_local: local.body?.encounter?.patient_summary_local ?? null,
      failed_checks: checks.filter((c) => !c.pass),
    };

    if (url.searchParams.get("keep") !== "1") {
      const removed = await call("DELETE", `/encounters/${id}?reason=self_test`);
      const gone = await call("GET", `/encounters/${id}`);
      step_("deleting removes the consultation and its transcript", removed.status === 200 && gone.status === 404, `${removed.status}/${gone.status}`);
      const { count } = await db().from("segments").select("seq", { count: "exact", head: true }).eq("encounter_id", id);
      step_("no transcript segments remain after deletion", (count ?? 0) === 0, String(count));
    }
    const failed = steps.filter((x) => !x.pass);
    return { ok: failed.length === 0, step, lang, summary_language: summaryLang, passed: steps.length - failed.length, total: steps.length, steps, ...result, took: took() };
  }

  const id = url.searchParams.get("encounter_id") ?? "";
  const enc = await loadEncounter(id);
  if (!enc.is_test) throw new HttpError(403, "forbidden", "The self test only works on its own test consultations.");

  if (step === "note") {
    const r = await summariseEncounter(enc);
    const checks = checkFixture(fixture, { n: r.encounter.clinician_note, s: r.encounter.patient_summary_en });
    return {
      ok: checks.every((c) => c.pass),
      step, lang, encounter_id: id,
      passed: checks.filter((c) => c.pass).length, total: checks.length, checks,
      model: r.encounter.llm_model,
      clinician_note: r.encounter.clinician_note,
      patient_summary_en: r.encounter.patient_summary_en,
      took: took(),
    };
  }
  if (step === "local") {
    const target = url.searchParams.get("summary") ?? enc.summary_language;
    if (!isLanguageCode(target)) throw new HttpError(400, "bad_request", "Unknown summary language.");
    const r = await localiseSummary(enc, target);
    return { ok: (r.encounter.patient_summary_local?.warnings ?? []).length === 0, step, lang: target, encounter_id: id, patient_summary_local: r.encounter.patient_summary_local, took: took() };
  }
  throw new HttpError(400, "bad_request", "Unknown step. Use status, consent, prewarm, fixture, loopback, stt, note, local or cleanup.");
}

// ---------------------------------------------------------------- routes

async function handle(req: Request, url: URL, route: string[]): Promise<Response> {
  const [head, id, action] = route;
  const method = req.method;

  if (head === "health" && method === "GET") {
    return jsonResponse({ ok: true, service: "ai-scribe", version: VERSION, note_model: activeProvider(), time: new Date().toISOString() });
  }
  if (head === "selftest" && method === "GET") {
    return jsonResponse(await selfTest(url));
  }

  await requireAccess(req);

  if (head === "login" && method === "POST") {
    return jsonResponse({ ok: true, note_model: activeProvider(), consent_version: CONSENT_VERSION, languages: LANGUAGES });
  }

  if (head === "consent") {
    const lang = url.searchParams.get("lang") ?? "";
    if (!isLanguageCode(lang)) throw new HttpError(400, "bad_request", "Choose a supported language.");
    if (!id && method === "GET") {
      const consent = await getConsent(lang);
      return jsonResponse({ ...consent, english: CONSENT_ENGLISH, can_read_aloud: Boolean(getLanguage(lang)?.tts) && consent.translated });
    }
    if (id === "audio" && method === "POST") return jsonResponse(await getConsentAudio(lang));
  }

  if (head === "tts" && method === "POST") {
    const body = await readJson(req);
    const lang = body.language;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!isLanguageCode(lang) || !getLanguage(lang)?.tts) throw new HttpError(422, "tts_unavailable", "Read-aloud is not available for this language.");
    if (!text) throw new HttpError(400, "bad_request", "There is no text to read.");
    const parts = splitForSpeech(text.slice(0, 6000), 2000).slice(0, 3);
    const key = await sarvamKey();
    const audio = [];
    for (const part of parts) {
      const speech = await textToSpeech(key, part, lang, { pace: 0.95 });
      audio.push({ audio_base64: speech.audioBase64, mime: speech.mime });
    }
    return jsonResponse({ parts: audio });
  }

  if (head === "encounters") {
    if (!id && method === "POST") {
      const body = await readJson(req);
      const consent = (body.consent && typeof body.consent === "object" ? body.consent : {}) as Row;
      const label = cleanText(body.patient_label, 120);
      if (!label) throw new HttpError(400, "bad_request", "Enter the patient's name or ID.");
      if (consent.given !== true) {
        throw new HttpError(403, "consent_required", "A consultation can only be recorded after the patient has agreed.");
      }
      if (!["patient_tapped", "verbal_confirmed_by_clinician"].includes(consent.method)) {
        throw new HttpError(400, "bad_request", "Say how consent was given.");
      }
      if (!isLanguageCode(consent.language)) throw new HttpError(400, "bad_request", "Unknown consent language.");
      const spoken = isSpokenLanguage(body.spoken_language) ? body.spoken_language : "unknown";
      const summaryLang = isLanguageCode(body.summary_language) ? body.summary_language : consent.language;
      const { data, error } = await db().from("encounters").insert({
        patient_label: label,
        patient_age: cleanText(body.patient_age, 20) || null,
        patient_sex: cleanText(body.patient_sex, 20) || null,
        clinician_name: cleanText(body.clinician_name, 80),
        spoken_language: spoken,
        summary_language: summaryLang,
        consent_given: true,
        consent_at: new Date().toISOString(),
        consent_method: consent.method,
        consent_language: consent.language,
        consent_text_version: CONSENT_VERSION,
      }).select("*").single();
      if (error) throw new HttpError(500, "db_error", error.message);
      await audit(data.id, "consent_recorded", { method: consent.method, language: consent.language, version: CONSENT_VERSION });
      return jsonResponse({ encounter: data }, 201);
    }

    if (!id && method === "GET") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
      const { data, error } = await db()
        .from("encounters")
        .select("id,created_at,updated_at,clinician_name,patient_label,patient_age,patient_sex,status,spoken_language,summary_language,duration_seconds,consent_at")
        .eq("is_test", false)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw new HttpError(500, "db_error", error.message);
      return jsonResponse({ encounters: data ?? [] });
    }

    if (id && !action && method === "GET") {
      const enc = await loadEncounter(id);
      const segments = await loadSegments(id);
      return jsonResponse({ encounter: enc, segments, transcript: transcriptOf(segments) });
    }

    if (id && !action && method === "PATCH") {
      const enc = await loadEncounter(id);
      const body = await readJson(req);
      const patch: Row = {};
      const events: string[] = [];
      if ("clinician_note" in body) { patch.clinician_note = normaliseClinicianNote(body.clinician_note); patch.note_edited = true; events.push("note_edited"); }
      if ("patient_summary_en" in body) { patch.patient_summary_en = normalisePatientSummary(body.patient_summary_en); patch.note_edited = true; events.push("summary_edited"); }
      if ("patient_summary_local" in body && body.patient_summary_local && typeof body.patient_summary_local === "object") {
        const l = body.patient_summary_local as Row;
        if (!isLanguageCode(l.language)) throw new HttpError(400, "bad_request", "Unknown summary language.");
        patch.patient_summary_local = {
          language: l.language,
          labels: normaliseLabels(l.labels),
          summary: normalisePatientSummary(l.summary),
          warnings: Array.isArray(l.warnings) ? l.warnings.filter((w: unknown) => typeof w === "string").slice(0, 20) : [],
          model: typeof l.model === "string" ? l.model : null,
          edited: true,
        };
        patch.patient_summary_language = l.language;
        events.push("local_summary_edited");
      }
      if ("patient_label" in body) { const v = cleanText(body.patient_label, 120); if (v) patch.patient_label = v; }
      if ("patient_age" in body) patch.patient_age = cleanText(body.patient_age, 20) || null;
      if ("patient_sex" in body) patch.patient_sex = cleanText(body.patient_sex, 20) || null;
      if ("summary_language" in body && isLanguageCode(body.summary_language)) patch.summary_language = body.summary_language;
      if ("duration_seconds" in body && Number.isFinite(Number(body.duration_seconds))) {
        patch.duration_seconds = Math.max(0, Math.round(Number(body.duration_seconds) * 10) / 10);
      }
      if ("status" in body) {
        const status = body.status;
        if (!["recorded", "summarised", "finalised"].includes(status as string)) throw new HttpError(400, "bad_request", "Unknown status.");
        if (status === "finalised" && !(patch.clinician_note ?? enc.clinician_note)) {
          throw new HttpError(409, "no_note", "Write the note before finalising.");
        }
        patch.status = status;
        patch.finalised_at = status === "finalised" ? new Date().toISOString() : null;
        events.push(status === "finalised" ? "finalised" : `status_${status}`);
      }
      if (!Object.keys(patch).length) return jsonResponse({ encounter: enc });
      const updated = await updateEncounter(id, patch);
      for (const e of events) await audit(id, e);
      return jsonResponse({ encounter: updated });
    }

    if (id && !action && method === "DELETE") {
      const enc = await loadEncounter(id);
      const { error } = await db().from("encounters").delete().eq("id", id);
      if (error) throw new HttpError(500, "db_error", error.message);
      const reason = cleanText(url.searchParams.get("reason"), 60) || "deleted_by_clinician";
      await audit(id, "encounter_deleted", { reason, status_at_deletion: enc.status });
      return jsonResponse({ deleted: true });
    }

    if (id && action === "transcribe" && method === "POST") {
      const enc = await loadEncounter(id);
      const seq = Number(url.searchParams.get("seq"));
      if (!Number.isInteger(seq) || seq < 0 || seq > 100000) throw new HttpError(400, "bad_request", "seq must be a whole number.");
      const start = Number(url.searchParams.get("start"));
      const duration = Number(url.searchParams.get("dur"));
      let audio: Uint8Array;
      let mime = "audio/wav";
      const contentType = req.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const body = await readJson(req);
        if (typeof body.audio_base64 !== "string") throw new HttpError(400, "bad_request", "audio_base64 is required.");
        audio = base64ToBytes(body.audio_base64);
        if (typeof body.mime === "string") mime = body.mime;
      } else {
        audio = new Uint8Array(await req.arrayBuffer());
        if (contentType.startsWith("audio/")) mime = contentType.split(";")[0];
      }
      if (audio.length < 1000) throw new HttpError(400, "bad_request", "The audio chunk is empty.");
      if (audio.length > MAX_AUDIO_BYTES) throw new HttpError(413, "too_large", "The audio chunk is too large. Chunks must be 30 seconds or shorter.");
      const result = await transcribeChunk(enc, seq, audio, mime, {
        start: Number.isFinite(start) ? start : undefined,
        duration: Number.isFinite(duration) ? duration : undefined,
        language: url.searchParams.get("lang") ?? undefined,
      });
      return jsonResponse(result);
    }

    if (id && action === "summarise" && method === "POST") {
      const enc = await loadEncounter(id);
      const r = await summariseEncounter(enc);
      const segments = await loadSegments(id);
      return jsonResponse({ ...r, transcript: transcriptOf(segments) });
    }

    if (id && action === "patient-summary" && method === "POST") {
      const enc = await loadEncounter(id);
      const body = await readJson(req);
      const lang = body.language ?? enc.summary_language;
      if (!isLanguageCode(lang)) throw new HttpError(400, "bad_request", "Choose a supported language.");
      return jsonResponse(await localiseSummary(enc, lang, body.patient_summary_en));
    }
  }

  throw new HttpError(404, "not_found", "No such endpoint.");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const at = parts.indexOf("scribe");
  const route = at >= 0 ? parts.slice(at + 1) : parts;
  try {
    return await handle(req, url, route);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status >= 500) console.error(`${req.method} ${url.pathname} -> ${err.status} ${err.code}: ${err.message}`);
      return errorResponse(err.status, err.code, err.message);
    }
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.error(`${req.method} ${url.pathname} failed:`, err);
    return timedOut
      ? errorResponse(504, "upstream_timeout", "The AI service took too long to answer. Try again.")
      : errorResponse(500, "internal_error", "Something went wrong on the server. Try again.");
  }
});
