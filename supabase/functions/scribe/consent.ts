// The consent statement shown to the patient before any recording can start.
// English is the master copy. Other languages are machine translated from it once
// and cached in the consent_texts table; they should be reviewed by a native
// speaker before the app is used with real patients.
//
// If you change the wording, bump CONSENT_VERSION so that every encounter keeps
// a record of exactly which wording the patient agreed to.

export const CONSENT_VERSION = "2026-12-v1";

export interface ConsentContent {
  title: string;
  intro: string;
  points: string[];
  question: string;
  agree: string;
  decline: string;
}

export const CONSENT_ENGLISH: ConsentContent = {
  title: "Permission to record this consultation",
  intro: "Your doctor would like to use an AI tool to help write the notes of this visit.",
  points: [
    "With your permission, the conversation between you and your doctor will be recorded as audio.",
    "The audio is sent securely to a speech-to-text service and turned into written text. This app does not keep the audio.",
    "The AI tool prepares draft notes from that text. Your doctor reads and corrects them before they are used.",
    "The written notes are stored securely as part of your medical record.",
    "You can say no. Your treatment will be exactly the same.",
    "You can ask to stop the recording at any time, and you can ask for the notes of this recording to be deleted.",
  ],
  question: "Do you agree to this consultation being recorded?",
  agree: "Yes, I agree",
  decline: "No, do not record",
};

export function normaliseConsent(raw: unknown): ConsentContent | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const points = Array.isArray(o.points) ? o.points.map(str).filter(Boolean) : [];
  const out: ConsentContent = {
    title: str(o.title),
    intro: str(o.intro),
    points,
    question: str(o.question),
    agree: str(o.agree),
    decline: str(o.decline),
  };
  // A translation that dropped a point or a button is not usable as consent wording.
  if (!out.title || !out.question || !out.agree || !out.decline) return null;
  if (out.points.length !== CONSENT_ENGLISH.points.length) return null;
  return out;
}

/** The consent statement as flat lines, for line-by-line translation and checking. */
export function flattenConsent(c: ConsentContent): Record<string, string> {
  const out: Record<string, string> = { title: c.title, intro: c.intro };
  c.points.forEach((p, i) => { out[`point${i + 1}`] = p; });
  out.question = c.question;
  out.agree = c.agree;
  out.decline = c.decline;
  return out;
}

/** Rebuild a consent statement from translated lines. Null if any line is missing. */
export function rebuildConsent(lines: Record<string, unknown>): ConsentContent | null {
  const points: unknown[] = [];
  for (let i = 1; i <= CONSENT_ENGLISH.points.length; i++) points.push(lines[`point${i}`]);
  return normaliseConsent({ title: lines.title, intro: lines.intro, points, question: lines.question, agree: lines.agree, decline: lines.decline });
}

export function consentToSpeech(c: ConsentContent): string {
  return [c.title + ".", c.intro, ...c.points, c.question].join(" ");
}
