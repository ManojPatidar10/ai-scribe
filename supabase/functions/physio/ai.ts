// Model calls for the physio app. Every function here takes an AiContext (keys arrive
// in it; nothing reads the environment or the database) and returns a Generated<T>:
// the value in the exact shape of docs/physio/SPEC.md, plus which provider wrote it.
//
//   - ctx.fake: canned output from fake.ts, no network call, provider "fake".
//   - ctx.anthropicKey present: Claude writes; on any failure Sarvam is the fallback.
//   - otherwise Sarvam writes, with one retry.
//
// The model's reply is never trusted as it comes: it is forced into shape by the
// normalisers in prompts.ts and then checked against the transcript or the record by
// code (numbers, medicines, diagnoses). Anything that cannot be traced is flagged for
// the practitioner in `needs_review`; nothing is silently removed.
//
// Nothing here logs a patient name, a transcript, a note, a model reply or a key.

import { chat as sarvamChat } from "../scribe/sarvam.ts";
import { extractJson, HttpError } from "../scribe/util.ts";
import type {
  AssistInput, AssistSuggestions, DayInput, DaySummary, DocumentDraft, DocumentInput, Exercise, ExerciseInput, MemoryInput,
  Note, NoteInput, PatientMemory, Plan, PlanInput,
} from "./prompts.ts";
import {
  ASSIST_SYSTEM_PROMPT, buildAssistUserPrompt, buildDaySummaryUserPrompt, buildDocumentUserPrompt, buildExerciseUserPrompt,
  buildMemoryUserPrompt, buildNoteUserPrompt, buildPlanUserPrompt, clipTranscript, countWords, DAY_SUMMARY_SYSTEM_PROMPT,
  diagnosisWarnings, DOCUMENT_LABELS, DOCUMENT_SYSTEM_PROMPT, EMPTY_NOTE_NUDGE, emptyNote, emptyPlan, EXERCISE_NOT_RECOGNISED,
  EXERCISE_SYSTEM_PROMPT, finishDaySummary, groundingWarnings, hasUncertainMarker, isDocumentType, isEmptyNote, JSON_NUDGE,
  MEMORY_SYSTEM_PROMPT, normaliseAssist, normaliseDaySummary, normaliseDocument, normaliseExercise, normaliseMemory,
  normaliseNeedsReview, normaliseNote, normalisePlan, normaliseVisitSummary, NOTE_SYSTEM_PROMPT, NOTE_TRANSCRIPT_LIMIT,
  PLAN_SYSTEM_PROMPT, planGroundingWarnings, planSourceText, reconcilePlanWithPrevious, similarity, stripListMarker,
  tidyModelNote, visitSummaryWarnings,
} from "./prompts.ts";
import { FAKE_MODEL, fakeAssist, fakeDaySummary, fakeDocument, fakeExercise, fakeMemory, fakeNote, fakePlan } from "./fake.ts";

export { fakeTranscript } from "./fake.ts";
export type { NoteFormat, Section } from "./formats.ts";
export type {
  AssistInput, AssistSuggestions, DayInput, DayInputSession, DaySession, DaySummary, DocumentDraft, DocumentInput, DocumentType,
  Exercise, ExerciseInput, Goal, GoalStatus, MemoryInput, Note, NoteInput, NoteSection, PatientBrief, PatientMemory, PatientView,
  Phase, Plan, PlanInput, ProgressEntry, SessionMode, SessionNote,
} from "./prompts.ts";

export interface AiContext {
  /** Always present: Sarvam is the fallback. */
  sarvamKey: string;
  /** When present, Claude writes and Sarvam is the fallback. */
  anthropicKey?: string | null;
  /** Default "claude-sonnet-5-5". */
  anthropicModel?: string;
  /** Return canned output and make no network call. */
  fake?: boolean;
}

export interface Generated<T> {
  value: T;
  provider: "anthropic" | "sarvam" | "fake";
  model: string;
}

export interface NoteDraft {
  note: Note;
  needs_review: string[];
  visit_summary: string;
}

export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------------
// The one place a model is called
// ---------------------------------------------------------------------------------

export interface ModelReply {
  /** The JSON object the model returned. */
  data: Record<string, unknown>;
  provider: "anthropic" | "sarvam";
  model: string;
}

/** A failure whose message is safe to log: it never contains anything the model or the patient said. */
class ModelFailure extends Error {}

function isTimeout(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

/** A short reason for the log. Deliberately not err.message: a JSON parse error quotes the reply. */
function reason(err: unknown): string {
  if (err instanceof ModelFailure) return err.message;
  if (err instanceof HttpError) return err.code;
  if (isTimeout(err)) return "timeout";
  return err instanceof Error ? err.name : "error";
}

function asJsonObject(content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = extractJson(content);
  } catch (_) {
    throw new ModelFailure("unreadable reply");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ModelFailure("reply was not a JSON object");
  return parsed as Record<string, unknown>;
}

async function anthropicJson(ctx: AiContext, system: string, user: string, maxTokens: number): Promise<ModelReply> {
  const model = ctx.anthropicModel || DEFAULT_ANTHROPIC_MODEL;
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": String(ctx.anthropicKey),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch (_) {
      // nothing to release
    }
    throw new ModelFailure(`status ${res.status}`);
  }
  const body = await res.json();
  const blocks: unknown[] = Array.isArray(body?.content) ? body.content : [];
  const content = blocks
    .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
    .join("");
  if (!content.trim()) throw new ModelFailure("empty reply");
  return { data: asJsonObject(content), provider: "anthropic", model: typeof body?.model === "string" && body.model ? body.model : model };
}

async function sarvamJson(ctx: AiContext, system: string, user: string, maxTokens: number): Promise<ModelReply> {
  const r = await sarvamChat(ctx.sarvamKey, system, user, { maxTokens, json: true });
  return { data: asJsonObject(r.content), provider: "sarvam", model: r.model };
}

/** Trying again will not help when the account is out of credit, the key is refused or the service timed out. */
function worthRetrying(err: unknown): boolean {
  if (isTimeout(err)) return false;
  return !(err instanceof HttpError && ["credits_exhausted", "speech_key_rejected"].includes(err.code));
}

/** Turn whatever went wrong into an error with a sentence a practitioner can read. Never includes upstream text. */
function userError(err: unknown): HttpError {
  if (err instanceof HttpError && err.code === "credits_exhausted") {
    return new HttpError(402, "credits_exhausted", "The writing service has run out of credit, so nothing could be written. Nothing was lost. Try again once it has been topped up.");
  }
  if (err instanceof HttpError && err.code === "speech_key_rejected") {
    return new HttpError(502, "upstream_error", "The writing service did not accept its key. Nothing was lost. Please contact support.");
  }
  if (err instanceof HttpError && err.code === "rate_limited") {
    return new HttpError(502, "upstream_error", "The writing service is busy. Wait a few seconds and try again.");
  }
  if (isTimeout(err)) return new HttpError(502, "upstream_error", "The writing service took too long to answer. Try again.");
  return new HttpError(502, "upstream_error", "The writing service did not return a usable reply. Try again.");
}

/**
 * Ask a model for one JSON object.
 *   - With an Anthropic key: Claude; on any failure (HTTP error, timeout, empty or
 *     unreadable reply) one call to Sarvam.
 *   - Without: Sarvam; if the reply cannot be used, one more call with a "valid JSON
 *     only" nudge. No second call when Sarvam is out of credit or refuses the key.
 * Throws HttpError(402, "credits_exhausted") or HttpError(502, "upstream_error").
 */
export async function callModel(ctx: AiContext, system: string, user: string, maxTokens: number): Promise<ModelReply> {
  if (ctx.anthropicKey) {
    try {
      return await anthropicJson(ctx, system, user, maxTokens);
    } catch (err) {
      console.error(`physio ai: anthropic failed (${reason(err)}); falling back to sarvam`);
    }
    try {
      return await sarvamJson(ctx, system, user, maxTokens);
    } catch (err) {
      console.error(`physio ai: sarvam fallback failed (${reason(err)})`);
      throw userError(err);
    }
  }
  let last: unknown = null;
  let nudge = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await sarvamJson(ctx, system, user + nudge, maxTokens);
    } catch (err) {
      last = err;
      console.error(`physio ai: sarvam attempt ${attempt} failed (${reason(err)})`);
      if (!worthRetrying(err)) break;
      nudge = err instanceof ModelFailure || (err instanceof HttpError && err.code === "empty_model_reply") ? JSON_NUDGE : "";
    }
  }
  throw userError(last);
}

function canned<T>(value: T): Generated<T> {
  return { value, provider: "fake", model: FAKE_MODEL };
}

/** For an answer that needed no model call: the provider that would have been used. */
function withoutCall<T>(ctx: AiContext, value: T): Generated<T> {
  return { value, provider: ctx.anthropicKey ? "anthropic" : "sarvam", model: "none" };
}

function wrote<T>(reply: ModelReply, value: T): Generated<T> {
  return { value, provider: reply.provider, model: reply.model };
}

function unique(list: string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const k = item.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item.trim());
  }
  return out.slice(0, max);
}

// ---------------------------------------------------------------------------------
// Session note
// ---------------------------------------------------------------------------------

/** Below this many words there is nothing to write from, so no model is called. */
const MIN_WORDS = 3;
/** An empty note for a transcript longer than this is retried once. */
const EMPTY_NOTE_RETRY_WORDS = 40;
const ASSIST_MIN_WORDS = 12;

function readNote(data: Record<string, unknown>, input: NoteInput): NoteDraft {
  return {
    note: tidyModelNote(normaliseNote(data, input.format)),
    needs_review: normaliseNeedsReview(data.needs_review),
    visit_summary: normaliseVisitSummary(data.visit_summary),
  };
}

export async function generateNote(ctx: AiContext, input: NoteInput): Promise<Generated<NoteDraft>> {
  if (ctx.fake) return canned(fakeNote(input));
  const transcript = typeof input.transcript === "string" ? input.transcript.trim() : "";
  const words = countWords(transcript);
  if (words < MIN_WORDS) {
    return withoutCall(ctx, {
      note: emptyNote(input.format),
      needs_review: ["There is no transcript for this session yet, so the note is empty. Record or dictate the session, or write the note by hand."],
      visit_summary: "",
    });
  }
  const prompt = buildNoteUserPrompt({ ...input, transcript, mode: input.mode === "dictation" ? "dictation" : "live" });
  let reply = await callModel(ctx, NOTE_SYSTEM_PROMPT, prompt, 4000);
  let draft = readNote(reply.data, input);
  if (isEmptyNote(draft.note) && words > EMPTY_NOTE_RETRY_WORDS) {
    try {
      const second = await callModel(ctx, NOTE_SYSTEM_PROMPT, prompt + EMPTY_NOTE_NUDGE, 4000);
      reply = second;
      draft = readNote(second.data, input);
    } catch (err) {
      console.error(`physio ai: retry of an empty note failed (${reason(err)})`);
    }
  }

  const first: string[] = [];
  const checks: string[] = [];
  if (isEmptyNote(draft.note)) {
    draft.visit_summary = "";
    first.push(
      words > EMPTY_NOTE_RETRY_WORDS
        ? "The note could not be written from this recording. Read the transcript and write the note by hand, or try again."
        : "The recording is very short and nothing in it could be put in the note.",
    );
  } else {
    const memory = input.patient?.memory ? normaliseMemory(input.patient.memory) : null;
    const known = [input.patient?.condition ?? "", memory?.summary ?? "", ...(memory?.history ?? [])].join("\n");
    const source = `${transcript}\n${input.patient?.age ?? ""}`;
    checks.push(...groundingWarnings(draft.note, source));
    checks.push(...diagnosisWarnings(draft.note, transcript, known));
    checks.push(...visitSummaryWarnings(draft.visit_summary, source, known));
    if (hasUncertainMarker(draft.note) && !draft.needs_review.length) {
      checks.push("Some lines are marked [?] because they were unclear. Check them against what was said.");
    }
  }
  if (clipTranscript(transcript, NOTE_TRANSCRIPT_LIMIT).clipped) {
    checks.push("The recording was too long to read in one go, so part of the middle was left out. Check that nothing from the middle of the session is missing.");
  }
  draft.needs_review = unique([...first, ...draft.needs_review, ...checks], 30);
  return wrote(reply, draft);
}

// ---------------------------------------------------------------------------------
// Treatment plan and home programme
// ---------------------------------------------------------------------------------

function planIsEmpty(plan: Plan): boolean {
  return !plan.diagnosis && !plan.goals.length && !plan.phases.length && !plan.exercises.length && !plan.frequency && !plan.exit_criteria.length;
}

/** Tidy the lists a model wrote: no bullet marks, and no "[?]" in anything the patient reads. */
function tidyModelPlan(plan: Plan): { plan: Plan; uncertainPatientText: boolean } {
  const list = (items: string[]) => items.map(stripListMarker).filter(Boolean);
  let uncertain = false;
  const plain = (s: string) => {
    if (!s.includes("[?]")) return s;
    uncertain = true;
    return s.replace(/\s*\[\?\]/g, "").trim();
  };
  const out: Plan = {
    ...plan,
    exit_criteria: list(plan.exit_criteria),
    phases: plan.phases.map((p) => ({ ...p, treatments: list(p.treatments), progress_when: list(p.progress_when) })),
    exercises: plan.exercises.map((e) => ({ ...e, instructions: list(e.instructions).map(plain), cautions: plain(e.cautions) })),
    patient_view: {
      headline: plain(plan.patient_view.headline),
      what_is_going_on: plain(plan.patient_view.what_is_going_on),
      what_we_are_doing: list(plan.patient_view.what_we_are_doing).map(plain),
      what_you_do: list(plan.patient_view.what_you_do).map(plain),
      dos: list(plan.patient_view.dos).map(plain),
      donts: list(plan.patient_view.donts).map(plain),
      contact_us_if: list(plan.patient_view.contact_us_if).map(plain),
    },
    needs_review: list(plan.needs_review),
  };
  return { plan: out, uncertainPatientText: uncertain };
}

export async function generatePlan(ctx: AiContext, input: PlanInput): Promise<Generated<Plan>> {
  if (ctx.fake) return canned(fakePlan(input));
  const current = input.current_plan ? normalisePlan(input.current_plan) : null;
  const sessions = Array.isArray(input.sessions) ? input.sessions : [];
  const hasNotes = sessions.some((s) => s && !isEmptyNote(s.note));
  if (!hasNotes && (!current || planIsEmpty(current))) {
    const plan = emptyPlan();
    plan.needs_review = ["There are no session notes for this patient yet, so there is nothing to build a plan from. Write a note first, or fill in the plan by hand."];
    return withoutCall(ctx, plan);
  }
  const reply = await callModel(ctx, PLAN_SYSTEM_PROMPT, buildPlanUserPrompt({ ...input, sessions, current_plan: current }), 6000);
  const tidied = tidyModelPlan(reconcilePlanWithPrevious(normalisePlan(reply.data, current), current));
  const plan = tidied.plan;
  const checks: string[] = [];
  if (planIsEmpty(plan)) checks.push("The plan could not be written from the notes. Try again, or fill it in by hand.");
  else checks.push(...planGroundingWarnings(plan, planSourceText({ ...input, sessions, current_plan: current })));
  if (tidied.uncertainPatientText) checks.push("Something uncertain in the notes reached the patient view or the exercise instructions. Check them before you publish.");
  plan.needs_review = unique([...plan.needs_review, ...checks], 30);
  return wrote(reply, plan);
}

function newExerciseId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let id = "e";
  for (const b of bytes) id += (b % 36).toString(36);
  return id;
}

export async function describeExercise(ctx: AiContext, input: ExerciseInput): Promise<Generated<Exercise>> {
  const name = typeof input?.name === "string" ? input.name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  if (!name) throw new HttpError(400, "bad_request", "Type the name of the exercise first.");
  if (ctx.fake) return canned(fakeExercise({ ...input, name }));
  const reply = await callModel(ctx, EXERCISE_SYSTEM_PROMPT, buildExerciseUserPrompt({ ...input, name }), 900);
  const ex = normaliseExercise(reply.data);
  // The id is ours (unique enough to join any plan), the video is never the model's to set,
  // and the model may tidy the spelling of the name but not swap it for another exercise.
  ex.id = newExerciseId();
  ex.video_id = null;
  if (!ex.name || similarity(ex.name, name) < 0.34) ex.name = name;
  ex.instructions = ex.instructions.map(stripListMarker).filter(Boolean).slice(0, 6);
  if (!ex.instructions.length) {
    ex.sets = null;
    ex.reps = "";
    ex.hold_seconds = null;
    ex.frequency = "";
    ex.cautions = EXERCISE_NOT_RECOGNISED;
  }
  return wrote(reply, ex);
}

// ---------------------------------------------------------------------------------
// Documents, live assistant, end of day, patient memory
// ---------------------------------------------------------------------------------

export async function generateDocument(ctx: AiContext, input: DocumentInput): Promise<Generated<DocumentDraft>> {
  if (!isDocumentType(input?.type)) throw new HttpError(400, "bad_request", "Choose which kind of document to write.");
  if (ctx.fake) return canned(fakeDocument(input));
  const reply = await callModel(ctx, DOCUMENT_SYSTEM_PROMPT, buildDocumentUserPrompt(input), 3000);
  const doc = normaliseDocument(reply.data);
  // Plain text only: take out Markdown emphasis and heading marks a model may add.
  doc.body = doc.body.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/^#{1,6}\s+/gm, "").trim();
  if (!doc.body) throw new HttpError(502, "upstream_error", "The document could not be written. Try again.");
  if (!doc.title) doc.title = DOCUMENT_LABELS[input.type];
  return wrote(reply, doc);
}

export async function assist(ctx: AiContext, input: AssistInput): Promise<Generated<AssistSuggestions>> {
  if (ctx.fake) return canned(fakeAssist(input));
  const transcript = typeof input.transcript === "string" ? input.transcript : "";
  // A few words of greeting are not worth a paid call, and a model handed almost nothing tends to pad.
  if (countWords(transcript) < ASSIST_MIN_WORDS) return withoutCall(ctx, { questions: [], gaps: [], goals: [] });
  const reply = await callModel(ctx, ASSIST_SYSTEM_PROMPT, buildAssistUserPrompt({ ...input, transcript }), 700);
  return wrote(reply, normaliseAssist(reply.data));
}

export async function summariseDay(ctx: AiContext, input: DayInput): Promise<Generated<DaySummary>> {
  if (ctx.fake) return canned(fakeDaySummary(input));
  const sessions = Array.isArray(input.sessions) ? input.sessions : [];
  const day: DayInput = { date: input.date, sessions };
  if (!sessions.some((s) => s && !isEmptyNote(s.note))) {
    return withoutCall(ctx, finishDaySummary({ headline: "", sessions: [], outstanding: [] }, day));
  }
  const reply = await callModel(ctx, DAY_SUMMARY_SYSTEM_PROMPT, buildDaySummaryUserPrompt(day), 2000);
  return wrote(reply, finishDaySummary(normaliseDaySummary(reply.data), day));
}

export async function updateMemory(ctx: AiContext, input: MemoryInput): Promise<Generated<PatientMemory>> {
  if (ctx.fake) return canned(fakeMemory(input));
  const previous = normaliseMemory(input.memory ?? null);
  if (isEmptyNote(input.note)) return withoutCall(ctx, previous);
  const reply = await callModel(ctx, MEMORY_SYSTEM_PROMPT, buildMemoryUserPrompt({ ...input, memory: previous }), 1500);
  const data = reply.data;
  const tidy = (v: unknown): unknown => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? stripListMarker(x) : x)) : v);
  // The model contributes one progress line; its date is the session's, not the model's.
  const entry = normaliseMemory({ progress: data.progress }).progress.at(-1);
  const merged = normaliseMemory(
    {
      summary: data.summary,
      history: tidy(data.history),
      social: tidy(data.social),
      goals: tidy(data.goals),
      precautions: tidy(data.precautions),
      progress: entry ? [{ date: input.date, note: entry.note }] : [],
    },
    previous,
  );
  return wrote(reply, merged);
}
