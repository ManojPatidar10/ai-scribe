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
  countReplyLines,
  ASSIST_SYSTEM_PROMPT, buildAssistUserParts, buildDaySummaryUserPrompt, buildDocumentUserPrompt, buildExerciseUserPrompt,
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
  /** One model for every task. Overrides the per-task defaults (TASK_MODELS), not `anthropicModels`. */
  anthropicModel?: string;
  /** A model for one task. Wins over `anthropicModel`. */
  anthropicModels?: Partial<Record<AiTask, string>>;
  /**
   * When Claude fails, may Sarvam be asked instead? Default false: patient text is not
   * sent to a second company unless the operator has chosen that.
   */
  fallback?: boolean;
  /** Called after each paid call with token counts only (never text). */
  onUsage?: (usage: AiUsage) => void | Promise<void>;
  /** Return canned output and make no network call. */
  fake?: boolean;
}

export type AiTask = "note" | "plan" | "document" | "assist" | "exercise" | "day" | "memory";

export interface AiUsage {
  task: AiTask;
  provider: "anthropic" | "sarvam";
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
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

export const LARGE_MODEL = "claude-sonnet-5-5";
export const SMALL_MODEL = "claude-haiku-5-5";
export const DEFAULT_ANTHROPIC_MODEL = LARGE_MODEL;
/**
 * What a clinician signs or sends, or a patient follows, is written by the larger model.
 * Short helper tasks (live prompts, exercise wording, day summary, memory) use the smaller one.
 */
export const TASK_MODELS: Record<AiTask, string> = {
  note: LARGE_MODEL,
  plan: LARGE_MODEL,
  document: LARGE_MODEL,
  assist: SMALL_MODEL,
  exercise: SMALL_MODEL,
  day: SMALL_MODEL,
  memory: SMALL_MODEL,
};

export function modelFor(ctx: AiContext, task: AiTask): string {
  return ctx.anthropicModels?.[task] || ctx.anthropicModel || TASK_MODELS[task];
}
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

/**
 * The user turn. A list is sent as separate text blocks so that Claude can reuse its
 * reading of the earlier blocks on the next call (prompt caching): every block but the
 * last must be text that will be sent again unchanged.
 */
export type UserPrompt = string | string[];

function plain(user: UserPrompt): string {
  return typeof user === "string" ? user : user.join("");
}

const CACHE = { type: "ephemeral" };

/** The request body. With `cache`, the system prompt and the repeated part of the user turn are marked for reuse. */
export function anthropicBody(model: string, system: string, user: UserPrompt, maxTokens: number, cache: boolean): Record<string, unknown> {
  if (!cache) return { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: plain(user) }] };
  const parts = (typeof user === "string" ? [user] : user).filter((t) => t.length > 0);
  const content = parts.map((text, i) => (parts.length > 1 && i === parts.length - 2 ? { type: "text", text, cache_control: CACHE } : { type: "text", text }));
  return { model, max_tokens: maxTokens, system: [{ type: "text", text: system, cache_control: CACHE }], messages: [{ role: "user", content }] };
}

function count(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

async function anthropicOnce(ctx: AiContext, body: Record<string, unknown>): Promise<Response> {
  return await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": String(ctx.anthropicKey),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * Why Claude refused a request, for the log and the user. The upstream sentence is logged only
 * when it is about the account, the model or the version, so nothing from a record can reach a log.
 */
async function refusal(res: Response): Promise<{ noCredit: boolean; note: string }> {
  try {
    const body = await res.json();
    const type = String(body?.error?.type ?? "").replace(/[^a-z_]/g, "").slice(0, 40);
    const said = String(body?.error?.message ?? "");
    const noCredit = /credit balance|usage limits?|billing/i.test(said);
    const safe = noCredit || /anthropic-version|workspace|organi[sz]ation|^model:/i.test(said);
    return { noCredit, note: `${type}${safe ? `: ${said.replace(/\s+/g, " ").slice(0, 200)}` : ""}` };
  } catch (_) {
    return { noCredit: false, note: "" };
  }
}

async function anthropicJson(ctx: AiContext, system: string, user: UserPrompt, maxTokens: number, task: AiTask): Promise<ModelReply> {
  const model = modelFor(ctx, task);
  let res = await anthropicOnce(ctx, anthropicBody(model, system, user, maxTokens, true));
  if (res.status === 400) {
    // The request itself was refused. Ask once more in the plainest form, in case the reuse marks were the reason.
    const why = await refusal(res);
    if (why.noCredit) {
      console.error(`physio ai: anthropic has no credit (${why.note})`);
      throw new HttpError(402, "credits_exhausted", "The writing service has run out of credit.");
    }
    console.error("physio ai: anthropic refused the request (status 400); asking again without reuse marks");
    res = await anthropicOnce(ctx, anthropicBody(model, system, user, maxTokens, false));
  }
  if (!res.ok) {
    const why = await refusal(res);
    if (why.noCredit) throw new HttpError(402, "credits_exhausted", "The writing service has run out of credit.");
    throw new ModelFailure(`status ${res.status} ${why.note}`.trim());
  }
  const body = await res.json();
  const blocks: unknown[] = Array.isArray(body?.content) ? body.content : [];
  const content = blocks
    .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
    .join("");
  const used = typeof body?.model === "string" && body.model ? body.model : model;
  // Paid for whether or not the reply can be used, so it is counted before the reply is read.
  await reportUsage(ctx, {
    task,
    provider: "anthropic",
    model: used,
    input_tokens: count(body?.usage?.input_tokens),
    output_tokens: count(body?.usage?.output_tokens),
    cache_read_tokens: count(body?.usage?.cache_read_input_tokens),
    cache_write_tokens: count(body?.usage?.cache_creation_input_tokens),
  });
  if (!content.trim()) throw new ModelFailure("empty reply");
  return { data: asJsonObject(content), provider: "anthropic", model: used };
}

async function reportUsage(ctx: AiContext, usage: AiUsage): Promise<void> {
  if (!ctx.onUsage) return;
  try {
    await ctx.onUsage(usage);
  } catch (_) {
    console.error("physio ai: usage could not be recorded");
  }
}

async function sarvamJson(ctx: AiContext, system: string, user: string, maxTokens: number, task: AiTask): Promise<ModelReply> {
  const r = await sarvamChat(ctx.sarvamKey, system, user, { maxTokens, json: true });
  await reportUsage(ctx, { task, provider: "sarvam", model: r.model, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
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
 *   - With an Anthropic key: Claude, with the model chosen for the task. If Claude
 *     fails (HTTP error, timeout, empty or unreadable reply) the call fails, unless
 *     `ctx.fallback` is on and a Sarvam key is stored: then one call to Sarvam.
 *   - Without: Sarvam; if the reply cannot be used, one more call with a "valid JSON
 *     only" nudge. No second call when Sarvam is out of credit or refuses the key.
 * Throws HttpError(402, "credits_exhausted") or HttpError(502, "upstream_error").
 */
export async function callModel(ctx: AiContext, system: string, user: UserPrompt, maxTokens: number, task: AiTask = "note"): Promise<ModelReply> {
  if (ctx.anthropicKey) {
    try {
      return await anthropicJson(ctx, system, user, maxTokens, task);
    } catch (err) {
      if (!ctx.fallback || !ctx.sarvamKey) {
        console.error(`physio ai: anthropic failed (${reason(err)})`);
        throw userError(err);
      }
      console.error(`physio ai: anthropic failed (${reason(err)}); falling back to sarvam`);
    }
    try {
      return await sarvamJson(ctx, system, plain(user), maxTokens, task);
    } catch (err) {
      console.error(`physio ai: sarvam fallback failed (${reason(err)})`);
      throw userError(err);
    }
  }
  let last: unknown = null;
  let nudge = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await sarvamJson(ctx, system, plain(user) + nudge, maxTokens, task);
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

/** The shape of a reply for the log: key names and line counts only, never text. */
export function replyShape(v: unknown, depth = 0): string {
  if (Array.isArray(v)) return depth > 4 ? `[${v.length}]` : v.every((x) => typeof x === "string") ? `[${v.length} text]` : `[${v.slice(0, 12).map((x) => replyShape(x, depth + 1)).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    return `{${Object.entries(v).slice(0, 12).map(([k, x]) => {
      const name = /^[a-z_]{1,30}$/i.test(k) ? k : "?";
      return name === "key" && typeof x === "string" && /^[a-z0-9_-]{1,30}$/i.test(x) ? `key=${x}` : `${name}:${replyShape(x, depth + 1)}`;
    }).join(",")}}`;
  }
  return typeof v;
}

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
  let reply = await callModel(ctx, NOTE_SYSTEM_PROMPT, prompt, 4000, "note");
  let draft = readNote(reply.data, input);
  if (isEmptyNote(draft.note) && words > EMPTY_NOTE_RETRY_WORDS) {
    try {
      const second = await callModel(ctx, NOTE_SYSTEM_PROMPT, prompt + EMPTY_NOTE_NUDGE, 4000, "note");
      reply = second;
      draft = readNote(second.data, input);
    } catch (err) {
      console.error(`physio ai: retry of an empty note failed (${reason(err)})`);
    }
  }

  const first: string[] = [];
  const checks: string[] = [];
  // Nothing the model wrote may vanish without a word. Counted before tidying, which drops filler on purpose.
  const placed = normaliseNote(reply.data, input.format).sections.reduce((n, x) => n + x.lines.length, 0);
  if (countReplyLines(reply.data) > placed) {
    console.error(`physio ai: note lines could not be placed; reply shape ${replyShape(reply.data)}`);
    first.push("Part of the drafted note could not be placed in a section, so something may be missing. Compare the note with the transcript, or write it again.");
  }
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
  const reply = await callModel(ctx, PLAN_SYSTEM_PROMPT, buildPlanUserPrompt({ ...input, sessions, current_plan: current }), 6000, "plan");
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
  const reply = await callModel(ctx, EXERCISE_SYSTEM_PROMPT, buildExerciseUserPrompt({ ...input, name }), 900, "exercise");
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
  const reply = await callModel(ctx, DOCUMENT_SYSTEM_PROMPT, buildDocumentUserPrompt(input), 3000, "document");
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
  const reply = await callModel(ctx, ASSIST_SYSTEM_PROMPT, buildAssistUserParts({ ...input, transcript }), 700, "assist");
  return wrote(reply, normaliseAssist(reply.data));
}

export async function summariseDay(ctx: AiContext, input: DayInput): Promise<Generated<DaySummary>> {
  if (ctx.fake) return canned(fakeDaySummary(input));
  const sessions = Array.isArray(input.sessions) ? input.sessions : [];
  const day: DayInput = { date: input.date, sessions };
  if (!sessions.some((s) => s && !isEmptyNote(s.note))) {
    return withoutCall(ctx, finishDaySummary({ headline: "", sessions: [], outstanding: [] }, day));
  }
  const reply = await callModel(ctx, DAY_SUMMARY_SYSTEM_PROMPT, buildDaySummaryUserPrompt(day), 2000, "day");
  return wrote(reply, finishDaySummary(normaliseDaySummary(reply.data), day));
}

export async function updateMemory(ctx: AiContext, input: MemoryInput): Promise<Generated<PatientMemory>> {
  if (ctx.fake) return canned(fakeMemory(input));
  const previous = normaliseMemory(input.memory ?? null);
  if (isEmptyNote(input.note)) return withoutCall(ctx, previous);
  const reply = await callModel(ctx, MEMORY_SYSTEM_PROMPT, buildMemoryUserPrompt({ ...input, memory: previous }), 1500, "memory");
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
