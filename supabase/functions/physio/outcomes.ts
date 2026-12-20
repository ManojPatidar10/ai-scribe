// Outcome measures: numbers that show whether a patient is getting better. Pure rules,
// no database, so they can be unit tested.
//
//   pain        one number, 0 (no pain) to 10 (worst imaginable). Lower is better.
//   activities  up to five activities the patient chose, each 0 (cannot do it) to 10
//               (can do it as before the problem). The score is their average. Higher is better.
//
// The wording here is our own. No licensed questionnaire is reproduced.

export const MEASURES = ["pain", "activities"] as const;
export type Measure = (typeof MEASURES)[number];
export const MAX_ACTIVITIES = 5;

export interface OutcomeItem {
  label: string;
  score: number;
}

type Row = Record<string, unknown>;

class OutcomeError extends Error {}
const bad = (message: string) => new OutcomeError(message);

export const isMeasure = (v: unknown): v is Measure => (MEASURES as readonly unknown[]).includes(v);

const wholeScore = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10 ? v : null);

/** The average of the item scores, to one decimal place. */
export function outcomeScore(items: OutcomeItem[]): number {
  if (!items.length) return 0;
  return Math.round((items.reduce((sum, item) => sum + item.score, 0) / items.length) * 10) / 10;
}

/** Checks what was sent for one record. Throws an Error with a message for the person. */
export function outcomeFields(body: Row): { measure: Measure; items: OutcomeItem[]; score: number } {
  if (!isMeasure(body.measure)) throw bad("The measure must be pain or activities.");
  if (body.measure === "pain") {
    const score = wholeScore(body.score ?? (Array.isArray(body.items) ? (body.items[0] as Row | undefined)?.score : undefined));
    if (score === null) throw bad("Send the pain score as a whole number from 0 to 10.");
    return { measure: "pain", items: [{ label: "Pain", score }], score };
  }
  if (!Array.isArray(body.items) || !body.items.length) throw bad("Add at least one activity.");
  if (body.items.length > MAX_ACTIVITIES) throw bad(`Use ${MAX_ACTIVITIES} activities or fewer.`);
  const items: OutcomeItem[] = [];
  for (const raw of body.items as Row[]) {
    const label = typeof raw?.label === "string" ? raw.label.replace(/\s+/g, " ").trim() : "";
    if (!label) throw bad("Each activity needs a few words to say what it is.");
    if (label.length > 120) throw bad("Describe each activity in 120 characters or fewer.");
    const score = wholeScore(raw.score);
    if (score === null) throw bad("Score each activity with a whole number from 0 to 10.");
    items.push({ label, score });
  }
  if (new Set(items.map((item) => item.label.toLowerCase())).size !== items.length) throw bad("Each activity should be listed once.");
  return { measure: "activities", items, score: outcomeScore(items) };
}

/**
 * The patient scores the activities the clinic last recorded: the labels are the clinic's,
 * only the numbers are the patient's. `labels` are the activities to score, in order.
 */
export function patientScores(labels: string[], scores: unknown): OutcomeItem[] {
  if (!labels.length) throw bad("Your physiotherapist has not set any activities to score yet.");
  if (!Array.isArray(scores) || scores.length !== labels.length) throw bad("Score every activity on the list.");
  return labels.map((label, i) => {
    const score = wholeScore(scores[i]);
    if (score === null) throw bad("Score each activity with a whole number from 0 to 10.");
    return { label, score };
  });
}

/** Whether a later score is better than an earlier one, for a measure. Null when unchanged. */
export function improved(measure: Measure, first: number, latest: number): boolean | null {
  if (first === latest) return null;
  return measure === "pain" ? latest < first : latest > first;
}
