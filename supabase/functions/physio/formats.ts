// Note formats for the physio app: the built-in formats (four general, three for special
// areas of practice) and the validation of a
// clinic's own formats. Pure: no network, no database, no Deno APIs.
//
// A format is an ordered list of sections. Each section has a `key` (stable, used to
// match the model's reply and the saved note), a `heading` (what the practitioner sees)
// and `guidance` (what belongs in the section; it is given to the model word for word).

import { HttpError } from "../scribe/util.ts";

export interface Section {
  key: string;
  heading: string;
  guidance: string;
}

export interface NoteFormat {
  id: string;
  name: string;
  builtin: boolean;
  sections: Section[];
}

export const MAX_SECTIONS = 14;
export const MAX_HEADING_LENGTH = 60;
export const MAX_GUIDANCE_LENGTH = 400;

const TREATMENT_GUIDANCE =
  "What was done in this session: manual therapy (technique, region, grade), exercises performed (sets, reps, load), taping, dry needling, electrotherapy, education and advice. Response to treatment and any re-test afterwards. Consent and warnings only if the practitioner mentioned them.";

export const BUILTIN_FORMATS: NoteFormat[] = [
  {
    id: "initial",
    name: "Initial assessment",
    builtin: true,
    sections: [
      {
        key: "presenting_complaint",
        heading: "Presenting complaint and history",
        guidance:
          "Main problem in the patient's words, with side and site. How and when it started, how it has changed since, and current pain (x/10 at rest and at worst). Treatment, imaging or advice so far and whether it helped.",
      },
      {
        key: "aggravating_easing",
        heading: "Aggravating and easing factors",
        guidance:
          "Each activity, position or load that brings the symptoms on, with how long it takes to come on and to settle if stated. Then what eases them (rest, heat, medication, positions, movement).",
      },
      {
        key: "pattern_24h",
        heading: "24-hour pattern",
        guidance:
          "Morning: stiffness and how long it lasts. Through the day: change with activity. Night: pain at night, waking, sleeping position. Leave empty if none of this was covered.",
      },
      {
        key: "red_flags",
        heading: "Red flags and special questions",
        guidance:
          "Only the screening questions actually asked, each with the answer given: for example night pain, unexplained weight loss, pins and needles or numbness, bladder or bowel change, saddle numbness, dizziness, history of cancer, steroid or anticoagulant use. Never write a negative for a question that was not asked.",
      },
      {
        key: "past_history",
        heading: "Past history and medications",
        guidance:
          "Previous episodes of this problem and how they resolved. Other injuries, operations and medical conditions mentioned. Current medicines by name exactly as said, with the dose only if stated. Imaging or test results the patient or practitioner reported.",
      },
      {
        key: "social_goals",
        heading: "Social and work context, patient goals",
        guidance:
          "Occupation and work demands, home situation, sport, exercise and hobbies, anything that affects recovery (caring for others, driving, stairs at home). Then the patient's own goals in their words, one per line, each starting with \"Goal:\".",
      },
      {
        key: "objective",
        heading: "Objective findings",
        guidance:
          "Findings the practitioner stated, one per line with side and value: observation and posture, gait, active and passive range of motion (degrees), strength (x/5 or kg), special tests (name, positive or negative), palpation, neurological tests, functional tests, outcome measures with scores.",
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's clinical impression or diagnosis, only if they said it and in their words. Then irritability, severity, stage of healing, contributing factors and prognosis if they stated them. Leave empty if the practitioner gave no impression.",
      },
      {
        key: "treatment",
        heading: "Treatment given today",
        guidance: TREATMENT_GUIDANCE,
      },
      {
        key: "plan",
        heading: "Plan and home programme",
        guidance:
          "Home exercises prescribed, each with sets, reps, hold and frequency as stated. Advice on activity, load and self-management. Planned treatment for coming sessions, how often and for how long. Next appointment. Referrals, imaging or letters to follow up.",
      },
    ],
  },
  {
    id: "followup",
    name: "Follow-up (SOAP)",
    builtin: true,
    sections: [
      {
        key: "subjective",
        heading: "Subjective",
        guidance:
          "What the patient reports since the last session: change in symptoms, current pain (x/10), function, sleep, response to the last treatment, how the home programme is going (how often, any difficulty), medicines taken for it, new problems or events.",
      },
      {
        key: "objective",
        heading: "Objective",
        guidance:
          "Findings re-tested today as the practitioner stated them, one per line with side and value: range of motion (degrees), strength, special tests, palpation, swelling, gait and functional tests, outcome measures. The earlier value beside today's only if it was said.",
      },
      {
        key: "treatment",
        heading: "Treatment",
        guidance: TREATMENT_GUIDANCE,
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's impression of progress and response to treatment as they said it (improving, unchanged or worse, and why). A diagnosis only if the practitioner said it. Leave empty if no impression was given.",
      },
      {
        key: "plan",
        heading: "Plan",
        guidance:
          "Changes to the home programme (exercise, sets, reps, hold, frequency as stated), advice given, plan for the next session, when the patient is to return, and anything to follow up (letters, imaging, referral).",
      },
    ],
  },
  {
    id: "progress",
    name: "Progress review",
    builtin: true,
    sections: [
      {
        key: "progress",
        heading: "Progress since last review",
        guidance:
          "The patient's report of change since the last review or since starting: symptoms, pain (x/10), function, work and sport, overall change in their own words (for example \"70% better\"). How regularly the home programme was done and anything that got in the way.",
      },
      {
        key: "outcome_measures",
        heading: "Outcome measures and re-testing",
        guidance:
          "Measures re-tested today, one per line with side and value: range of motion, strength, functional tests, questionnaire scores (for example PSFS, LEFS, KOOS, NDI, DASH, Oswestry). The earlier value beside today's only if the practitioner said it.",
      },
      {
        key: "goals",
        heading: "Goals review",
        guidance:
          "Each goal that was discussed, one per line, with its status as stated: met, on track, not yet met, changed or dropped. Then any new goal the patient or practitioner stated.",
      },
      {
        key: "treatment",
        heading: "Treatment given today",
        guidance: TREATMENT_GUIDANCE,
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's impression of overall progress as they said it, with what is helping and what is holding recovery back. A diagnosis or a change of diagnosis only if the practitioner said it. Leave empty if no impression was given.",
      },
      {
        key: "plan",
        heading: "Plan",
        guidance:
          "Changes to the treatment plan and how often the patient attends, progression of the home programme (sets, reps, load as stated), expected time to discharge if stated, next review date, and referrals, imaging or reports to follow up.",
      },
    ],
  },
  {
    id: "discharge",
    name: "Discharge summary",
    builtin: true,
    sections: [
      {
        key: "diagnosis_episode",
        heading: "Diagnosis and episode of care",
        guidance:
          "Why the patient attended and who referred them if stated. The diagnosis only as the practitioner stated it. Start date, number of sessions and length of the episode only if they were said.",
      },
      {
        key: "treatment_provided",
        heading: "Treatment provided",
        guidance:
          "The main treatments used over the episode as the practitioner described them: manual therapy, exercise programme, education, taping or other. One per line.",
      },
      {
        key: "status_at_discharge",
        heading: "Status at discharge",
        guidance:
          "Current symptoms and function as the patient reports them. Objective measures and outcome scores at discharge, one per line with side and value, with the starting value only if it was said.",
      },
      {
        key: "goals",
        heading: "Goals achieved",
        guidance: "Each goal discussed, one per line, as met, partly met or not met, exactly as stated.",
      },
      {
        key: "self_management",
        heading: "Ongoing self-management",
        guidance:
          "The home programme to continue (exercise, sets, reps, frequency as stated), activity and load advice, and what to do if symptoms flare up.",
      },
      {
        key: "recommendations",
        heading: "Recommendations and follow-up",
        guidance:
          "When to come back or seek review, referral on, advice on return to work or sport, and any letter to the GP or referrer the practitioner mentioned.",
      },
    ],
  },
  {
    id: "pelvic",
    name: "Pelvic health assessment",
    builtin: true,
    sections: [
      {
        key: "presenting_concern",
        heading: "Presenting concern",
        guidance:
          "The main concern in the patient's words, when it began, what brought it on (pregnancy, birth, surgery, menopause, other), how it affects daily life, and what the patient hopes to achieve.",
      },
      {
        key: "bladder",
        heading: "Bladder",
        guidance:
          "Bladder symptoms as reported: leakage and what triggers it, urgency, frequency by day and night, pad use, fluid intake, emptying, pain or infections. Only what was said.",
      },
      {
        key: "bowel",
        heading: "Bowel",
        guidance:
          "Bowel symptoms as reported: frequency, stool type if stated, straining, urgency, leakage of stool or wind, incomplete emptying, pain.",
      },
      {
        key: "pelvic_symptoms",
        heading: "Prolapse, pain and sexual function",
        guidance:
          "Heaviness, bulge or dragging; pelvic, abdominal or back pain (site, x/10, triggers); pain with intercourse or other sexual concerns, as the patient chose to report them.",
      },
      {
        key: "history",
        heading: "Obstetric, gynaecological and medical history",
        guidance:
          "Pregnancies and births (mode, tears, instruments, birth weights), surgery, menopause status, relevant medical conditions and medicines with doses as stated, exercise and occupation.",
      },
      {
        key: "objective",
        heading: "Examination",
        guidance:
          "Findings as the practitioner stated them: posture, abdominal wall and separation (cm), breathing pattern, pelvic floor findings (strength grade, endurance, coordination, tone, tenderness, descent). Record that consent was given for any internal examination if it was said.",
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's impression as they said it. A diagnosis only if the practitioner said it, in their words. Leave empty if no impression was given.",
      },
      {
        key: "treatment",
        heading: "Treatment and education",
        guidance:
          "What was done and taught today: pelvic floor training (cue, holds, repetitions), bladder or bowel advice, positions, devices, pacing and load advice, and how the patient responded.",
      },
      {
        key: "plan",
        heading: "Plan",
        guidance:
          "The home programme (exercise, holds, repetitions, frequency as stated), advice to follow, diary or chart to keep, referral or letter needed, and when the patient is to return.",
      },
    ],
  },
  {
    id: "hand",
    name: "Hand therapy assessment",
    builtin: true,
    sections: [
      {
        key: "history",
        heading: "History",
        guidance:
          "Injury or operation and its date, mechanism, surgeon and protocol if stated, hand dominance, occupation and hobbies, treatment so far, and what the patient needs the hand for.",
      },
      {
        key: "symptoms",
        heading: "Pain and sensation",
        guidance:
          "Pain (site, x/10, at rest and with use), night pain, numbness or pins and needles and where, cold intolerance, stiffness, as the patient reported them.",
      },
      {
        key: "wound",
        heading: "Wound, scar and swelling",
        guidance:
          "Wound or scar state, sutures or wires, signs of infection, scar mobility and sensitivity, swelling with measurements (circumference in cm or volume) as stated.",
      },
      {
        key: "objective",
        heading: "Movement and strength",
        guidance:
          "Range of motion for each joint measured, in degrees, active and passive, with the side; composite fist or distance to palm (cm); grip and pinch strength (kg) both sides; tendon glide and special tests, as stated.",
      },
      {
        key: "function",
        heading: "Function",
        guidance:
          "What the patient can and cannot do with the hand: self-care, work tasks, driving, writing, lifting; any outcome measure and its score as stated.",
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's impression as they said it. A diagnosis only if the practitioner said it, in their words. Leave empty if no impression was given.",
      },
      {
        key: "treatment",
        heading: "Treatment and splinting",
        guidance:
          "What was done today: splint or orthosis made or adjusted (type, position, wearing schedule), wound or scar care, oedema management, exercises performed, education, and the response.",
      },
      {
        key: "plan",
        heading: "Plan",
        guidance:
          "The home programme (exercise, repetitions, frequency as stated), splint wear, precautions and load limits, what to progress next, letters needed and when the patient is to return.",
      },
    ],
  },
  {
    id: "respiratory",
    name: "Respiratory assessment",
    builtin: true,
    sections: [
      {
        key: "subjective",
        heading: "Subjective",
        guidance:
          "Breathlessness (at rest, on exertion, any scale score stated), cough, sputum (amount, colour), wheeze, chest pain, sleep, exercise tolerance, recent infections or admissions, inhalers and oxygen used, smoking history, as reported.",
      },
      {
        key: "observations",
        heading: "Observations",
        guidance:
          "Values as the practitioner stated them: oxygen saturation (%), respiratory rate, heart rate, blood pressure, temperature, oxygen flow or device, work of breathing, breathing pattern, colour, posture.",
      },
      {
        key: "chest",
        heading: "Chest examination",
        guidance:
          "Auscultation findings by zone and side, chest expansion, percussion note, cough strength and effectiveness, sputum seen, as stated. Imaging or test results only if the practitioner read them out.",
      },
      {
        key: "exercise_tolerance",
        heading: "Exercise tolerance",
        guidance:
          "Any walk or sit-to-stand test with distance or count, time, saturation and heart rate before and after, rests taken and breathlessness or exertion scores, exactly as stated.",
      },
      {
        key: "assessment",
        heading: "Assessment",
        guidance:
          "The practitioner's impression as they said it. A diagnosis only if the practitioner said it, in their words. Leave empty if no impression was given.",
      },
      {
        key: "treatment",
        heading: "Treatment",
        guidance:
          "What was done today: airway clearance technique and device, positioning, breathing exercises, mobilisation or exercise performed (distance, sets, time), oxygen used, education, and the response with any re-measured values.",
      },
      {
        key: "plan",
        heading: "Plan",
        guidance:
          "The home programme (airway clearance, breathing and exercise with frequency as stated), action plan advice, equipment, referral or letter needed, and when the patient is to return.",
      },
    ],
  },
];

/** The built-in format with this id, or null. */
export function findBuiltin(id: unknown): NoteFormat | null {
  if (typeof id !== "string") return null;
  return BUILTIN_FORMATS.find((f) => f.id === id) ?? null;
}

function bad(message: string): HttpError {
  return new HttpError(400, "bad_request", message);
}

/** Length as a person would count it: one emoji or accented letter is one character. */
function charLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * A section key made from its heading: lower case letters, digits and underscores.
 * The same heading always gives the same key. "24-hour pattern" -> "24_hour_pattern".
 */
export function sectionKey(heading: string): string {
  const slug = String(heading ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
    .replace(/_+$/g, "");
  if (!slug) return "section";
  // Never hand out a key that is also a property of every object ("constructor").
  return slug in Object.prototype ? `${slug}_section` : slug;
}

/**
 * Check the sections of a clinic's own note format and return them in stored form.
 * Accepts 1 to 14 sections; a heading of 1 to 60 characters; guidance of up to 400.
 * Keys are always generated here from the heading (unique within the format); a key
 * sent by the caller is ignored.
 * Throws HttpError(400, "bad_request", <sentence a user can read>).
 */
export function validateSections(input: unknown): Section[] {
  if (!Array.isArray(input)) throw bad("A note format needs a list of sections. Add at least one section with a heading.");
  if (input.length < 1) throw bad("A note format needs at least one section.");
  if (input.length > MAX_SECTIONS) {
    throw bad(`A note format can have at most ${MAX_SECTIONS} sections. This one has ${input.length}.`);
  }
  const used = new Set<string>();
  const out: Section[] = [];
  for (let i = 0; i < input.length; i++) {
    const n = i + 1;
    const item: unknown = input[i];
    let rawHeading: unknown;
    let rawGuidance: unknown;
    if (typeof item === "string") {
      rawHeading = item;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      rawHeading = o.heading;
      rawGuidance = o.guidance;
    } else {
      throw bad(`Section ${n} is not filled in. Give it a heading.`);
    }
    if (rawHeading !== undefined && rawHeading !== null && typeof rawHeading !== "string") {
      throw bad(`The heading of section ${n} must be text.`);
    }
    const heading = (typeof rawHeading === "string" ? rawHeading : "").replace(/\s+/g, " ").trim();
    if (!heading) throw bad(`Section ${n} needs a heading.`);
    if (charLength(heading) > MAX_HEADING_LENGTH) {
      throw bad(`The heading of section ${n} is too long. Keep it to ${MAX_HEADING_LENGTH} characters or fewer.`);
    }
    if (rawGuidance !== undefined && rawGuidance !== null && typeof rawGuidance !== "string") {
      throw bad(`The guidance for "${heading}" must be text.`);
    }
    const guidance = (typeof rawGuidance === "string" ? rawGuidance : "").trim();
    if (charLength(guidance) > MAX_GUIDANCE_LENGTH) {
      throw bad(`The guidance for "${heading}" is too long. Keep it to ${MAX_GUIDANCE_LENGTH} characters or fewer.`);
    }
    const base = sectionKey(heading);
    let key = base;
    for (let k = 2; used.has(key); k++) key = `${base}_${k}`;
    used.add(key);
    out.push({ key, heading, guidance });
  }
  return out;
}
