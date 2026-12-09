// Prompts and output shapes for the two language-model steps:
//   1. transcript  -> doctor's note (English) + patient summary (plain English)
//   2. patient summary (English) -> the patient's own language
// Also the normalisers that force whatever the model returns into a known shape,
// so the app never renders something half-formed.

import { asString, asStringList } from "./util.ts";
import type { Language } from "./languages.ts";

export interface Medication {
  name: string;
  dose: string;
  frequency: string;
  duration: string;
  instructions: string;
}

export interface ClinicianNote {
  chief_complaint: string;
  history_of_present_illness: string;
  past_history: string;
  medications_and_allergies: string;
  examination: string;
  investigations_reviewed: string;
  assessment: string;
  plan: {
    medications: Medication[];
    investigations: string[];
    advice: string[];
    follow_up: string;
    referral: string;
  };
  needs_review: string[];
}

export interface PatientMedicine {
  name: string;
  how_to_take: string;
  duration: string;
  purpose: string;
}

export interface PatientSummary {
  summary: string;
  medicines: PatientMedicine[];
  tests: string[];
  do: string[];
  avoid: string[];
  warning_signs: string[];
  follow_up: string;
}

export interface SummaryLabels {
  title: string;
  summary: string;
  medicines: string;
  how_to_take: string;
  duration: string;
  purpose: string;
  tests: string;
  do: string;
  avoid: string;
  warning_signs: string;
  follow_up: string;
  disclaimer: string;
}

export const ENGLISH_LABELS: SummaryLabels = {
  title: "Summary of your consultation with the doctor",
  summary: "Your health problem",
  medicines: "Your medicines",
  how_to_take: "How to take",
  duration: "For how long",
  purpose: "What it is for",
  tests: "Tests to get done",
  do: "What to do",
  avoid: "What to avoid",
  warning_signs: "See the doctor at once if this happens",
  follow_up: "When to come back",
  disclaimer: "This summary was prepared with an AI tool and checked by your doctor. If anything is unclear, ask your doctor.",
};

export const NOTE_SYSTEM_PROMPT = `You are a clinical documentation assistant for a doctor in India.

You receive an automatic speech-to-text transcript of a consultation between a doctor and a patient (sometimes a relative also speaks). The transcript has NO speaker labels, may switch between languages (for example Hindi with English medical words), and may contain speech recognition mistakes.

Write a faithful structured draft that the doctor will review and correct. Follow these rules strictly:

1. Use ONLY what is in the transcript. Never invent symptoms, durations, examination findings, diagnoses, medicines, doses, test results or advice. If something was not said, leave that field as an empty string or an empty list.
2. Work out who is speaking from context: the doctor asks questions, examines, explains and prescribes; the patient or relative describes the problem.
3. Record the diagnosis or impression ONLY if the doctor said one aloud, in the doctor's own words translated into English. If the doctor did not name a diagnosis, leave assessment empty: do not turn the findings into a diagnosis yourself, do not replace the doctor's words with a more specific medical term, and do not add a differential.
4. Numbers, doses, frequencies and durations must match the transcript exactly. Convert spoken numbers to digits (for example "paanch sau" -> 500).
5. Speech recognition often gets medicine names, doses and short words wrong. Whenever something does not fit, keep what was heard followed by [?] and add one short line to needs_review saying what the doctor should verify. Always do this when:
   - a word makes no sense where it stands (for example a stray letter such as "D" in a list of foods);
   - the doctor says to restart, continue, increase, reduce or stop a medicine, but the name does not match a medicine the patient was said to be taking (name both medicines in needs_review);
   - the same medicine appears with two different names or two different doses;
   - a prescribed medicine has no dose, no frequency or no duration in the transcript (leave the missing part empty, never guess it).
6. The clinician note is written in concise professional English whatever language was spoken. Medicine names stay in English letters.
7. The patient summary is written in plain English that a person with primary schooling understands: short sentences, no medical jargon, addressed to the patient as "you". It will be translated into the patient's language afterwards, so avoid idioms.
8. In the patient summary, list warning signs only if the doctor mentioned them. Do not state the form of a medicine (tablet, syrup, capsule) unless it was said.
9. If the transcript is not a medical consultation at all (for example a microphone test), set is_consultation to false and leave everything else empty.

Reply with ONE JSON object and nothing else, in exactly this shape:

{
  "is_consultation": true,
  "clinician_note": {
    "chief_complaint": "",
    "history_of_present_illness": "",
    "past_history": "",
    "medications_and_allergies": "",
    "examination": "",
    "investigations_reviewed": "",
    "assessment": "",
    "plan": {
      "medications": [{"name": "", "dose": "", "frequency": "", "duration": "", "instructions": ""}],
      "investigations": [""],
      "advice": [""],
      "follow_up": "",
      "referral": ""
    },
    "needs_review": [""]
  },
  "patient_summary": {
    "summary": "",
    "medicines": [{"name": "", "how_to_take": "", "duration": "", "purpose": ""}],
    "tests": [""],
    "do": [""],
    "avoid": [""],
    "warning_signs": [""],
    "follow_up": ""
  }
}

Field guidance:
- chief_complaint: the main problem with its duration, in one line.
- history_of_present_illness: the story of the current problem as the patient told it.
- past_history: earlier illnesses, operations, family and social history that were mentioned.
- medications_and_allergies: medicines the patient already takes, and any allergies mentioned.
- examination: findings and vital signs the doctor stated aloud.
- investigations_reviewed: reports or test results discussed.
- assessment: the doctor's diagnosis or impression.
- plan.medications: one entry per medicine prescribed in this visit. name is the medicine name with a capital letter ("Azithromycin"); dose is the strength ("500 mg"); frequency is written like "once a day" or "3 times a day"; instructions holds timing such as "after food".
- chief_complaint lists what the patient complained of, not what the doctor found on examination.
- plan.advice: non-medicine advice. "Come back at once if ..." instructions go here, not in follow_up.
- plan.follow_up: a scheduled review visit only ("after 2 weeks with reports"). If the doctor only said when to come back early, leave this empty.
- patient_summary.summary: two to four sentences on what the problem is and what the doctor found.
- patient_summary.medicines: name includes the strength exactly as prescribed ("Azithromycin 500 mg"); how_to_take says how much, how often and when in plain words ("once a day", "3 times a day after food"); purpose says what it is for, only if the doctor said so or it is obvious from the visit.
- patient_summary.do: short instructions, one per item ("Gargle with warm water").
- patient_summary.avoid: the things to avoid, one per item, written as the thing itself ("Cold water", "Spicy food") without the words "avoid" or "do not".
- patient_summary.warning_signs: each situation in which the doctor said to come back early or urgently, one per item, written as the situation itself ("Difficulty breathing", "No relief after 3 days").
- patient_summary.follow_up: the planned next visit only. Leave empty if none was planned.`;

export function buildNoteUserPrompt(input: {
  transcript: string;
  patientAge?: string | null;
  patientSex?: string | null;
  spokenLanguage?: string | null;
}): string {
  const context: string[] = [];
  if (input.patientAge) context.push(`Patient age: ${input.patientAge}`);
  if (input.patientSex) context.push(`Patient sex: ${input.patientSex}`);
  if (input.spokenLanguage) context.push(`Main language spoken: ${input.spokenLanguage}`);
  const header = context.length ? `Context entered by the doctor before recording:\n${context.join("\n")}\n\n` : "";
  return `${header}Transcript of the consultation (automatic, unlabelled):\n"""\n${input.transcript}\n"""\n\nWrite the JSON now.`;
}

export const LOCALISE_SYSTEM_PROMPT = `You translate the lines of a patient's visit summary from English into an Indian language for the patient to read.

You receive one flat JSON object. Translate every value and return a JSON object with exactly the same keys.

Rules:
1. Translate every value into the target language and its usual script, including short values such as "3 days" or "once a day". Never leave a value in English and never leave one out.
2. Use simple everyday words that a person with primary schooling understands, in the respectful form of address. Prefer common spoken words over formal or Sanskritised ones.
3. Do not add, remove or soften any information. Every dose, number and instruction must be carried over exactly.
4. Keep every medicine name in English letters exactly as given, wherever it appears in a sentence. Keep numbers as digits (500, 3, 650).
5. If the patient's sex is given, use the matching verb forms. If it is not given, phrase each sentence so that it does not depend on the patient's gender. Never write both forms with a slash.
6. Reply with ONE JSON object and nothing else.`;

const LIST_KEYS = ["tests", "do", "avoid", "warning_signs"] as const;
const MEDICINE_FIELDS = ["how_to_take", "duration", "purpose"] as const;

/**
 * Lay the summary out as one flat list of lines to translate. Medicine names are
 * deliberately NOT in the list: they are copied across untouched afterwards, so a
 * translation can never change one. Headings are not in the list either: they are
 * translated once per language and cached (see LABELS_SYSTEM_PROMPT).
 */
export function flattenForTranslation(summary: PatientSummary): Record<string, string> {
  const out: Record<string, string> = {};
  if (summary.summary) out.summary = summary.summary;
  summary.medicines.forEach((m, i) => {
    for (const field of MEDICINE_FIELDS) if (m[field]) out[`medicine${i + 1}_${field}`] = m[field];
  });
  for (const key of LIST_KEYS) summary[key].forEach((item, i) => { out[`${key}${i + 1}`] = item; });
  if (summary.follow_up) out.follow_up = summary.follow_up;
  return out;
}

// Scripts that never belong in text written for an Indian reader: Greek, Cyrillic,
// Hebrew, Thai, Japanese kana, Chinese characters, Korean. Models occasionally slip
// a foreign word in (for example a Chinese word inside a Bengali sentence).
const FOREIGN_SCRIPT = /[\u0370-\u03FF\u0400-\u04FF\u0590-\u05FF\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

export function hasForeignScript(text: string): boolean {
  return FOREIGN_SCRIPT.test(text);
}

const SCRIPT_RANGES: Record<string, [number, number][]> = {
  devanagari: [[0x0900, 0x097f], [0xa8e0, 0xa8ff]],
  bengali: [[0x0980, 0x09ff]],
  gurmukhi: [[0x0a00, 0x0a7f]],
  gujarati: [[0x0a80, 0x0aff]],
  odia: [[0x0b00, 0x0b7f]],
  tamil: [[0x0b80, 0x0bff]],
  telugu: [[0x0c00, 0x0c7f]],
  kannada: [[0x0c80, 0x0cff]],
  malayalam: [[0x0d00, 0x0d7f]],
  arabic: [[0x0600, 0x06ff], [0x0750, 0x077f], [0xfb50, 0xfdff], [0xfe70, 0xfeff]],
  olchiki: [[0x1c50, 0x1c7f]],
  meetei: [[0xabc0, 0xabff], [0xaae0, 0xaaff]],
};

// The script(s) each language is normally written in. Latin letters, digits and
// punctuation are always allowed (medicine names stay in English letters).
const LANGUAGE_SCRIPTS: Record<string, string[]> = {
  "hi-IN": ["devanagari"], "mr-IN": ["devanagari"], "ne-IN": ["devanagari"], "kok-IN": ["devanagari"],
  "sa-IN": ["devanagari"], "brx-IN": ["devanagari"], "mai-IN": ["devanagari"], "doi-IN": ["devanagari"],
  "bn-IN": ["bengali"], "as-IN": ["bengali"], "mni-IN": ["bengali", "meetei"],
  "pa-IN": ["gurmukhi"], "gu-IN": ["gujarati"], "od-IN": ["odia"], "ta-IN": ["tamil"], "te-IN": ["telugu"],
  "kn-IN": ["kannada"], "ml-IN": ["malayalam"],
  "ur-IN": ["arabic"], "ks-IN": ["arabic", "devanagari"], "sd-IN": ["arabic", "devanagari"], "sat-IN": ["olchiki", "devanagari"],
};

/**
 * True when text meant for `lang` contains letters from a script that language is not
 * written in. Seen in testing: a Punjabi word inside a Bengali sentence.
 */
export function hasWrongScript(text: string, lang?: string): boolean {
  if (FOREIGN_SCRIPT.test(text)) return true;
  const allowed = lang ? LANGUAGE_SCRIPTS[lang] : undefined;
  if (!allowed) return false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x0600 || cp === 0x0964 || cp === 0x0965) continue; // Latin, digits, punctuation, shared danda
    for (const [name, ranges] of Object.entries(SCRIPT_RANGES)) {
      if (!allowed.includes(name) && ranges.some(([a, b]) => cp >= a && cp <= b)) return true;
    }
  }
  return false;
}

/** What is wrong with one translated line, or null if it looks right. */
export function lineProblem(english: string, translated: unknown, lang?: string): "missing" | "untranslated" | "script" | "numbers" | null {
  if (typeof translated !== "string" || !translated.trim()) return "missing";
  const t = translated.trim();
  if (hasWrongScript(t, lang)) return "script";
  if (t.toLowerCase() === english.trim().toLowerCase() && /[a-z]{3,}/.test(english)) return "untranslated";
  const digits = (x: string) => x.match(/\d+(?:\.\d+)?/g) ?? [];
  const have = new Set(digits(t));
  if (digits(english).some((n) => !have.has(n))) return "numbers";
  return null;
}

/** Put translated lines back into the summary shape. Medicine names come from the English summary. */
export function rebuildFromTranslation(english: PatientSummary, lines: Record<string, string>): PatientSummary {
  const pick = (key: string, fallback: string) => (typeof lines[key] === "string" && lines[key].trim() ? lines[key].trim() : fallback);
  const summary: PatientSummary = {
    summary: english.summary ? pick("summary", english.summary) : "",
    medicines: english.medicines.map((m, i) => ({
      name: m.name,
      how_to_take: m.how_to_take ? pick(`medicine${i + 1}_how_to_take`, m.how_to_take) : "",
      duration: m.duration ? pick(`medicine${i + 1}_duration`, m.duration) : "",
      purpose: m.purpose ? pick(`medicine${i + 1}_purpose`, m.purpose) : "",
    })),
    tests: english.tests.map((item, i) => pick(`tests${i + 1}`, item)),
    do: english.do.map((item, i) => pick(`do${i + 1}`, item)),
    avoid: english.avoid.map((item, i) => pick(`avoid${i + 1}`, item)),
    warning_signs: english.warning_signs.map((item, i) => pick(`warning_signs${i + 1}`, item)),
    follow_up: english.follow_up ? pick("follow_up", english.follow_up) : "",
  };
  return summary;
}

export const LABELS_SYSTEM_PROMPT = `You translate the headings of a printed visit summary that a doctor gives to a patient, from English into an Indian language.

You receive one flat JSON object. Translate every value and return a JSON object with exactly the same keys.

Rules:
1. Each value is a short heading or label, except "disclaimer", which is one sentence. Keep headings short.
2. Use simple everyday words that a person with primary schooling understands, in the respectful form of address.
3. "avoid" is the heading above a list of things the patient must stay away from. "do" is the heading above a list of things the patient should do. "warning_signs" is the heading above a list of danger signs: it must tell the patient to see the doctor at once if any of them happens.
4. Reply with ONE JSON object and nothing else.`;

export const TRANSLATION_CHECK_PROMPT = `You check the translation of a patient's visit summary for mistakes that could harm the patient.

You receive a JSON object. Each key holds the English line ("en") and its translation into an Indian language ("tr"). The key tells you what the line is: "do1" is something the patient should do, "avoid1" is something the patient must AVOID, "warning_signs1" is a danger sign, "medicine1_how_to_take" is how to take the first medicine, and so on.

For each line, decide whether the translation tells the patient the same thing as the English. Ignore differences of style, word order, politeness or spelling.

Report a line ONLY when the meaning differs in a way that matters:
- an instruction is reversed (for example the translation says to do something that the English says to avoid);
- a number, dose, time of day or duration is different;
- a medicine, food, test or body part is different;
- something important is missing or was added.

Reply with ONE JSON object and nothing else, in this shape:
{"problems": [{"key": "avoid1", "issue": "short description in English"}]}
If every line is fine, reply {"problems": []}.`;

export function buildTranslationCheckPrompt(source: Record<string, string>, lines: Record<string, string>, language: Language): string {
  const pairs: Record<string, { en: string; tr: string }> = {};
  for (const [key, en] of Object.entries(source)) pairs[key] = { en, tr: typeof lines[key] === "string" ? lines[key] : "" };
  return `The translation is in ${language.name}.\n\n${JSON.stringify(pairs, null, 2)}`;
}

/** Turn the checker's reply into warnings for the doctor. Unknown keys are ignored. */
export function translationCheckWarnings(reply: unknown, source: Record<string, string>): string[] {
  const problems = reply && typeof reply === "object" ? (reply as Record<string, unknown>).problems : null;
  if (!Array.isArray(problems)) return [];
  const out: string[] = [];
  for (const p of problems) {
    if (!p || typeof p !== "object") continue;
    const key = asString((p as Record<string, unknown>).key, 60);
    const issue = asString((p as Record<string, unknown>).issue, 240);
    if (!key || !issue || !(key in source)) continue;
    out.push(`"${source[key]}" may be mistranslated: ${issue}`);
  }
  return [...new Set(out)].slice(0, 8);
}

/**
 * The patient handout must list every medicine in the doctor's plan, with how to take
 * it. If the model left one out or left its instructions blank, fill them from the plan.
 */
export function reconcileSummaryWithPlan(note: ClinicianNote, summary: PatientSummary): PatientSummary {
  const key = (name: string) => name.toLowerCase().replace(/\[\?\]/g, " ").match(/[a-z][a-z-]{2,}/)?.[0] ?? name.toLowerCase().trim();
  const medicines = summary.medicines.map((m) => ({ ...m }));
  for (const p of note.plan.medications) {
    if (!p.name) continue;
    const how = [p.frequency, p.instructions].filter(Boolean).join(", ");
    let m = medicines.find((x) => key(x.name) === key(p.name));
    if (!m) {
      medicines.push({ name: [p.name, p.dose].filter(Boolean).join(" "), how_to_take: how, duration: p.duration, purpose: "" });
      continue;
    }
    if (!m.how_to_take && how) m.how_to_take = how;
    if (!m.duration && p.duration) m.duration = p.duration;
    const strength = p.dose.match(/\d+(?:\.\d+)?/)?.[0];
    if (strength && !m.name.includes(strength)) m.name = `${m.name} ${p.dose}`;
  }
  return { ...summary, medicines };
}

/**
 * Mechanical grounding check: a prescribed medicine and its dose should appear in
 * the transcript as written. Anything that does not is flagged for the doctor.
 */
export function groundingWarnings(note: ClinicianNote, transcript: string): string[] {
  const text = transcript.toLowerCase();
  const numbers = new Set(text.match(/\d+(?:\.\d+)?/g) ?? []);
  const out: string[] = [];
  for (const m of note.plan.medications) {
    const clean = m.name.replace(/\[\?\]/g, " ").replace(/\s+/g, " ").trim();
    const word = clean.toLowerCase().match(/[a-z][a-z-]{3,}/)?.[0];
    if (word && !text.includes(word)) out.push(`"${clean}" does not appear in the transcript as written. Check the medicine name.`);
    const missing = (m.dose.match(/\d+(?:\.\d+)?/g) ?? []).filter((n) => !numbers.has(n));
    if (missing.length) out.push(`The dose "${m.dose}" for ${clean || "a medicine"} does not appear in the transcript as written. Check the dose.`);
  }
  return out;
}

export function buildLocaliseUserPrompt(summary: PatientSummary, language: Language, opts: { patientSex?: string | null } = {}): string {
  const sex = opts.patientSex ? `Patient's sex: ${opts.patientSex}.` : "Patient's sex: not given.";
  const names = summary.medicines.map((m) => m.name).filter(Boolean);
  const keep = names.length ? `\nMedicine names that stay in English letters: ${names.join("; ")}.` : "";
  return `Target language: ${language.name} (${language.native}), language code ${language.code}.\n${sex}${keep}\n\nTranslate every value of this JSON object:\n${JSON.stringify(flattenForTranslation(summary), null, 2)}`;
}

export const CONSENT_SYSTEM_PROMPT = `You translate a short patient consent statement from English into an Indian language.

You receive one flat JSON object. Translate every value and return a JSON object with exactly the same keys.

Rules:
1. Translate every value into the target language and its usual script. Never leave a value in English.
2. Use simple, respectful, everyday words that a person with primary schooling understands.
3. Keep the meaning exact. Do not add reassurance, do not remove any point, and do not make agreeing sound expected.
4. "agree" and "decline" are the labels of two buttons the patient taps to answer the question.
5. Reply with ONE JSON object and nothing else.`;

function normaliseMedication(m: unknown): Medication | null {
  if (!m || typeof m !== "object") {
    const name = asString(m, 200);
    return name ? { name, dose: "", frequency: "", duration: "", instructions: "" } : null;
  }
  const o = m as Record<string, unknown>;
  const med = {
    name: asString(o.name, 200),
    dose: asString(o.dose, 120),
    frequency: asString(o.frequency, 160),
    duration: asString(o.duration, 120),
    instructions: asString(o.instructions, 400),
  };
  // "Pantoprazole 40 mg" with dose "40 mg" -> name "Pantoprazole".
  if (med.dose && med.name.toLowerCase().endsWith(med.dose.toLowerCase()) && med.name.length > med.dose.length) {
    med.name = med.name.slice(0, -med.dose.length).trim();
  }
  if (med.instructions && med.instructions.toLowerCase() === med.frequency.toLowerCase()) med.instructions = "";
  return med.name || med.dose || med.instructions ? med : null;
}

export function normaliseClinicianNote(raw: unknown): ClinicianNote {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const plan = (o.plan && typeof o.plan === "object" ? o.plan : {}) as Record<string, unknown>;
  const meds = Array.isArray(plan.medications) ? plan.medications : [];
  return {
    chief_complaint: asString(o.chief_complaint, 600),
    history_of_present_illness: asString(o.history_of_present_illness),
    past_history: asString(o.past_history),
    medications_and_allergies: asString(o.medications_and_allergies),
    examination: asString(o.examination),
    investigations_reviewed: asString(o.investigations_reviewed),
    assessment: asString(o.assessment),
    plan: {
      medications: meds.map(normaliseMedication).filter((m): m is Medication => m !== null).slice(0, 30),
      investigations: asStringList(plan.investigations),
      advice: asStringList(plan.advice),
      follow_up: asString(plan.follow_up, 600),
      referral: asString(plan.referral, 600),
    },
    needs_review: asStringList(o.needs_review),
  };
}

function normalisePatientMedicine(m: unknown): PatientMedicine | null {
  if (!m || typeof m !== "object") {
    const name = asString(m, 200);
    return name ? { name, how_to_take: "", duration: "", purpose: "" } : null;
  }
  const o = m as Record<string, unknown>;
  const med = {
    name: asString(o.name, 200),
    how_to_take: asString(o.how_to_take, 500),
    duration: asString(o.duration, 200),
    purpose: asString(o.purpose, 300),
  };
  return med.name || med.how_to_take ? med : null;
}

export function normalisePatientSummary(raw: unknown): PatientSummary {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const meds = Array.isArray(o.medicines) ? o.medicines : [];
  return {
    summary: asString(o.summary, 2000),
    medicines: meds.map(normalisePatientMedicine).filter((m): m is PatientMedicine => m !== null).slice(0, 30),
    tests: asStringList(o.tests),
    do: asStringList(o.do),
    avoid: asStringList(o.avoid),
    warning_signs: asStringList(o.warning_signs),
    follow_up: asString(o.follow_up, 600),
  };
}

export function normaliseLabels(raw: unknown): SummaryLabels {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = { ...ENGLISH_LABELS };
  for (const key of Object.keys(ENGLISH_LABELS) as (keyof SummaryLabels)[]) {
    const v = asString(o[key], 400);
    if (v) out[key] = v;
  }
  return out;
}

/** True when the note has no clinical content at all. */
export function isEmptyNote(note: ClinicianNote): boolean {
  return !(
    note.chief_complaint || note.history_of_present_illness || note.past_history ||
    note.medications_and_allergies || note.examination || note.investigations_reviewed ||
    note.assessment || note.plan.medications.length || note.plan.investigations.length ||
    note.plan.advice.length || note.plan.follow_up || note.plan.referral
  );
}

/**
 * Medicines must survive translation untouched. Returns the names of any medicine
 * from the English summary that no longer appears in the translated one.
 */
export function missingMedicines(english: PatientSummary, local: PatientSummary): string[] {
  const tidy = (t: string) => t.replace(/\[\?\]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const haystack = tidy(JSON.stringify(local));
  return english.medicines
    .map((m) => m.name.replace(/\[\?\]/g, " ").replace(/\s+/g, " ").trim())
    .filter((name) => name && !haystack.includes(tidy(name)));
}

/**
 * Mechanical safety checks on a translated summary. A translation must not lose
 * a medicine, a number or a list item. Anything found here is shown to the doctor
 * next to the translated summary.
 */
export function translationWarnings(english: PatientSummary, local: PatientSummary, lang?: string): string[] {
  const warnings: string[] = [];
  for (const name of missingMedicines(english, local)) {
    warnings.push(`Medicine "${name}" is missing from the translated summary.`);
  }
  const lists: (keyof PatientSummary)[] = ["medicines", "tests", "do", "avoid", "warning_signs"];
  for (const key of lists) {
    const a = (english[key] as unknown[]).length;
    const b = (local[key] as unknown[]).length;
    if (a !== b) warnings.push(`"${key}" has ${a} item(s) in English but ${b} in the translation.`);
  }
  if (Boolean(english.follow_up) !== Boolean(local.follow_up)) {
    warnings.push("The follow-up instruction differs between English and the translation.");
  }
  if (english.summary && !local.summary) warnings.push("The translated summary text is empty.");
  if (hasWrongScript(JSON.stringify(local), lang)) warnings.push("The translation contains words in an unrelated script (another language slipped in). Read it carefully.");
  const numbers = (s: unknown) => new Set(JSON.stringify(s).match(/\d+(?:\.\d+)?/g) ?? []);
  const localNumbers = numbers(local);
  const lost = [...numbers(english)].filter((n) => !localNumbers.has(n));
  if (lost.length) warnings.push(`These numbers do not appear as digits in the translation: ${lost.join(", ")}.`);
  return warnings;
}

/**
 * Values that came back from translation still in English. Medicine names are meant
 * to stay in English and are not checked; neither are all-capital abbreviations (ECG, CBC).
 */
export function untranslatedItems(english: PatientSummary, local: PatientSummary): string[] {
  const out: string[] = [];
  const same = (a: string, b: string) => {
    const x = a.trim().toLowerCase();
    return x.length > 0 && x === b.trim().toLowerCase() && /[a-z]{3,}/.test(a);
  };
  const check = (a: string | undefined, b: string | undefined) => {
    if (a && b && same(a, b)) out.push(a.trim());
  };
  check(english.summary, local.summary);
  check(english.follow_up, local.follow_up);
  english.medicines.forEach((m, i) => {
    const l = local.medicines[i];
    if (!l) return;
    check(m.how_to_take, l.how_to_take);
    check(m.duration, l.duration);
    check(m.purpose, l.purpose);
  });
  for (const key of ["tests", "do", "avoid", "warning_signs"] as const) {
    english[key].forEach((item, i) => check(item, local[key][i]));
  }
  return out;
}

/** Plain text version of a patient summary, used for read-aloud and sharing. */
export function summaryToText(summary: PatientSummary, labels: SummaryLabels): string {
  const lines: string[] = [];
  if (summary.summary) lines.push(summary.summary);
  if (summary.medicines.length) {
    lines.push("", `${labels.medicines}:`);
    summary.medicines.forEach((m, i) => {
      const bits = [m.name, m.how_to_take, m.duration, m.purpose].filter(Boolean);
      lines.push(`${i + 1}. ${bits.join(". ")}`);
    });
  }
  const section = (label: string, items: string[]) => {
    if (!items.length) return;
    lines.push("", `${label}:`);
    items.forEach((it) => lines.push(`- ${it}`));
  };
  section(labels.tests, summary.tests);
  section(labels.do, summary.do);
  section(labels.avoid, summary.avoid);
  section(labels.warning_signs, summary.warning_signs);
  if (summary.follow_up) lines.push("", `${labels.follow_up}: ${summary.follow_up}`);
  return lines.join("\n").trim();
}
