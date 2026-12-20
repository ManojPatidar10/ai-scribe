// Deterministic canned outputs for test clinics (request header `x-fake-ai: 1`).
// No network, no randomness, no Deno APIs: the same input always gives the same output,
// in exactly the shapes of docs/physio/SPEC.md. The sample session is a follow-up for
// left knee osteoarthritis; `fakeTranscript` speaks it one line at a time and the canned
// note, plan and memory are consistent with it.

import type {
  AssistInput, AssistSuggestions, DayInput, DaySummary, DocumentDraft, DocumentInput, DocumentType, Exercise, ExerciseInput,
  MemoryInput, Note, NoteInput, PatientMemory, Plan, PlanInput,
} from "./prompts.ts";
import {
  countWords, DOCUMENT_LABELS, emptyNote, EXERCISE_NOT_RECOGNISED, finishDaySummary, isDocumentType, isEmptyNote, longDate,
  normaliseMemory, normalisePlan, noteToText, reconcilePlanWithPrevious, similarity,
} from "./prompts.ts";

export const FAKE_MODEL = "fake";

export const FAKE_TRANSCRIPT_LINES: string[] = [
  "Morning, come on through. How has the left knee been since I saw you two weeks ago?",
  "A fair bit better, thanks. The pain is about a three out of ten now, it was a six last time. Stairs are still the worst, especially coming down.",
  "Good. Any swelling, or any trouble with it at night?",
  "A little puffy by the evening if I have been on my feet. Nights are fine, it has not been waking me.",
  "And the exercises, how often are you managing those?",
  "Most days, twice a day. I take two Panadol Osteo in the morning and that gets me going.",
  "Right, let me have a look. Left knee flexion is a hundred and twenty degrees today, up from a hundred and ten, and extension is full. There is still a small effusion. Quads strength is four out of five on the left, five out of five on the right.",
  "Sit to stand, you did twelve in thirty seconds, that was nine last time. So the osteoarthritis in that left knee is settling nicely and the strength is coming back.",
  "Today we did some soft tissue work around the quads and patella mobilisations, then worked through the sit to stand and the step ups on the low step.",
  "For home, keep the sit to stands going, three sets of ten, twice a day. Add the step ups, two sets of ten on each leg, once a day. And the straight leg raise, three sets of ten with a five second hold.",
  "My goal is still to walk the dog for thirty minutes without stopping, and to get down the back steps without holding the rail.",
  "That is a good goal and we are on track. If the knee gets hot or very swollen, or the pain jumps up and stays up, give us a call. Otherwise I will see you in two weeks, and I will write to your GP to let her know how you are going.",
];

/** The line of the scripted consult for audio chunk `seq`. Cycles, so any number of chunks works. */
export function fakeTranscript(seq: number): string {
  const n = FAKE_TRANSCRIPT_LINES.length;
  const i = Number.isFinite(seq) ? Math.trunc(seq) : 0;
  return FAKE_TRANSCRIPT_LINES[((i % n) + n) % n];
}

function firstName(name: unknown): string {
  const first = typeof name === "string" ? name.trim().split(/\s+/)[0] ?? "" : "";
  return first.replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
}

function oneLine(v: unknown, max = 160): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

// ---- note ---------------------------------------------------------------------------

const HOME_PROGRAMME = [
  "Sit to stand 3 x 10, twice a day",
  "Step ups 2 x 10 each leg, once a day",
  "SLR 3 x 10, 5 s hold; frequency not stated [?]",
];
const FOLLOW_UP = ["Review in 2 weeks", "Letter to GP about progress"];

// The first entry whose pattern matches a section's key or heading supplies its lines.
const CANNED_SECTIONS: { match: RegExp; lines: string[] }[] = [
  { match: /aggravat|easing/i, lines: ["Stairs aggravate, worse coming down", "Mild swelling by evening after time on feet"] },
  { match: /24|pattern/i, lines: ["Mild swelling by evening", "Nights fine, not waking"] },
  { match: /red.?flag|special.?question|screen/i, lines: ["Not waking at night with pain"] },
  { match: /past|medic/i, lines: ["Takes Panadol Osteo x2 in the morning"] },
  { match: /goal|social|work/i, lines: ["Goal: walk the dog for 30 minutes without stopping", "Goal: get down the back steps without holding the rail"] },
  { match: /treatment|intervention/i, lines: ["Soft tissue work to quads", "Patella mobilisations", "Sit to stand and step ups on low step"] },
  { match: /assess|impression|diagnos|analysis/i, lines: ["L knee OA settling, strength improving"] },
  {
    match: /objective|finding|measure|re.?test|examination/i,
    lines: ["L knee flexion 120° (110° last session), extension full", "Small effusion L knee", "Quads 4/5 L, 5/5 R", "30 s sit to stand: 12 reps (9 last session)"],
  },
  { match: /recommend|follow.?up/i, lines: FOLLOW_UP },
  { match: /self.?management|exercise/i, lines: HOME_PROGRAMME },
  { match: /plan|programme|program/i, lines: [...HOME_PROGRAMME, ...FOLLOW_UP] },
  {
    match: /subjective|complaint|history|progress|status|symptom|report/i,
    lines: [
      "L knee pain 3/10 (6/10 last session)",
      "Stairs still the worst, especially coming down",
      "Mild swelling by evening after time on feet",
      "Nights fine, not waking",
      "Home programme most days, twice a day",
      "Takes Panadol Osteo x2 in the morning",
      "Goals unchanged: walk the dog for 30 minutes without stopping; back steps without holding the rail",
    ],
  },
];

export const FAKE_REVIEW_ITEM = "Straight leg raise: how often to do it was not stated. Check the frequency.";
export const FAKE_VISIT_SUMMARY =
  "We worked on bending and strengthening your left knee today, and it is moving better than last time. Keep doing your exercises and we will see you in two weeks.";

export function fakeNote(input: NoteInput): { note: Note; needs_review: string[]; visit_summary: string } {
  const note = emptyNote(input.format);
  for (const section of note.sections) {
    const hit = CANNED_SECTIONS.find((c) => c.match.test(section.key) || c.match.test(section.heading));
    section.lines = hit ? [...hit.lines] : [];
  }
  const flagged = note.sections.some((s) => s.lines.some((l) => l.includes("[?]")));
  return {
    note,
    needs_review: flagged ? [FAKE_REVIEW_ITEM] : [],
    visit_summary: isEmptyNote(note) ? "" : FAKE_VISIT_SUMMARY,
  };
}

// ---- plan and exercises ---------------------------------------------------------------

const CANNED_EXERCISES: { match: RegExp; sets: number; reps: string; hold: number | null; frequency: string; instructions: string[]; cautions: string }[] = [
  {
    match: /sit to stand|sts\b/i,
    sets: 3, reps: "10", hold: null, frequency: "Twice a day",
    instructions: [
      "Sit towards the front of a firm chair with your feet flat on the floor.",
      "Lean forward a little and stand up without using your hands.",
      "Stand tall, then sit back down slowly.",
    ],
    cautions: "Stop if you feel sharp pain in the knee.",
  },
  {
    match: /step.?ups?/i,
    sets: 2, reps: "10 each leg", hold: null, frequency: "Once a day",
    instructions: [
      "Stand facing a low step, near a rail or bench for balance.",
      "Step up with one leg and bring the other foot up beside it.",
      "Step back down slowly with the same leg leading.",
    ],
    cautions: "Use a rail if you feel unsteady.",
  },
  {
    match: /straight leg raise|slr\b/i,
    sets: 3, reps: "10", hold: 5, frequency: "",
    instructions: [
      "Lie on your back with one knee bent and the other leg straight.",
      "Tighten the thigh of the straight leg and lift it to the height of the other knee.",
      "Hold, then lower it slowly.",
    ],
    cautions: "Stop if you feel pain in your lower back.",
  },
];

function nameHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function fakeExercise(input: ExerciseInput): Exercise {
  const name = oneLine(input?.name, 120);
  const id = `e${nameHash(name.toLowerCase())}`;
  const letters = name.replace(/[^a-z]/gi, "");
  const recognised = letters.length >= 3 && /[aeiou]/i.test(letters) && !/^(?:asdf|qwer|zxcv|xxx|zzz)/i.test(letters);
  if (!recognised) {
    return { id, name, sets: null, reps: "", hold_seconds: null, frequency: "", instructions: [], cautions: EXERCISE_NOT_RECOGNISED, video_id: null };
  }
  const canned = CANNED_EXERCISES.find((c) => c.match.test(name));
  if (canned) {
    return {
      id, name, sets: canned.sets, reps: canned.reps, hold_seconds: canned.hold, frequency: canned.frequency || "Once a day",
      instructions: [...canned.instructions], cautions: canned.cautions, video_id: null,
    };
  }
  return {
    id,
    name,
    sets: 3,
    reps: "10",
    hold_seconds: null,
    frequency: "Twice a day",
    instructions: [
      `Get into a steady starting position for the ${name.toLowerCase()}.`,
      "Move slowly and with control through the movement.",
      "Pause for a moment at the end of the movement.",
      "Return slowly to the start, then repeat.",
    ],
    cautions: "Stop if you feel sharp pain or pins and needles.",
    video_id: null,
  };
}

export const FAKE_PLAN_REVIEW_ITEM = "Straight leg raise: the notes do not say how often to do it. Add the frequency.";

export function fakePlan(input: PlanInput): Plan {
  const first = firstName(input?.patient?.name);
  const exercises = [
    { name: "Sit to stand", ...pickExercise("Sit to stand") },
    { name: "Step ups", ...pickExercise("Step ups") },
    { name: "Straight leg raise", ...pickExercise("Straight leg raise") },
  ];
  const drafted = normalisePlan({
    diagnosis: "L knee osteoarthritis",
    goals: [
      { text: "Walk the dog for 30 minutes without stopping", measure: "30 minutes of walking without a rest", target_weeks: null, status: "active" },
      { text: "Get down the back steps without holding the rail", measure: "", target_weeks: null, status: "active" },
    ],
    phases: [
      { name: "Settle pain and swelling", weeks: "", focus: "Ease the swelling and get the knee bending freely.", treatments: ["Soft tissue work to quads", "Patella mobilisations"], progress_when: [] },
      { name: "Build strength", weeks: "", focus: "Strengthen the thigh for stairs and walking.", treatments: ["Sit to stand", "Step ups on low step", "Straight leg raise"], progress_when: [] },
      { name: "Back to full activity", weeks: "", focus: "Longer walks and steps without the rail.", treatments: [], progress_when: [] },
    ],
    current_phase: "p2",
    frequency: "Every 2 weeks",
    exit_criteria: [],
    exercises,
    patient_view: {
      headline: `${first ? `${first}, your` : "Your"} knee is moving better and getting stronger.`,
      what_is_going_on:
        "The joint surfaces in your left knee have worn a little, which is called osteoarthritis. It can make the knee sore, puffy and stiff, most of all on stairs. Stronger thigh muscles take load off the joint and help it settle.",
      what_we_are_doing: ["Hands-on treatment to loosen the thigh and the kneecap", "Checking how far your knee bends and how strong your thigh is", "Building up your exercises as the knee settles"],
      what_you_do: ["Sit to stand: 3 sets of 10, twice a day", "Step ups: 2 sets of 10 on each leg, once a day", "Straight leg raise: 3 sets of 10, holding each for 5 seconds"],
      dos: ["Ice your knee for 15 minutes after your exercises", "Keep up your daily walk on flat ground"],
      donts: ["Do not kneel or squat deeply until your next visit"],
      contact_us_if: ["Your knee becomes hot or very swollen", "The pain jumps up and stays up for more than a day", "Your knee gives way or locks", "You notice new numbness, pins and needles or weakness"],
    },
    needs_review: [FAKE_PLAN_REVIEW_ITEM],
  });
  const plan = reconcilePlanWithPrevious(drafted, input?.current_plan ?? null);
  // Like the real model is told to: keep what the practitioner already has in the plan.
  const previous = input?.current_plan ? normalisePlan(input.current_plan) : null;
  if (previous) {
    for (const e of previous.exercises) {
      if (!plan.exercises.some((x) => x.id === e.id || similarity(x.name, e.name) >= 0.5)) plan.exercises.push(e);
    }
    for (const g of previous.goals) {
      if (!plan.goals.some((x) => x.id === g.id || similarity(x.text, g.text) >= 0.5)) plan.goals.push(g);
    }
  }
  return normalisePlan(plan);
}

function pickExercise(name: string): Omit<Exercise, "id" | "name" | "video_id"> {
  const c = CANNED_EXERCISES.find((x) => x.match.test(name))!;
  return { sets: c.sets, reps: c.reps, hold_seconds: c.hold, frequency: c.frequency, instructions: [...c.instructions], cautions: c.cautions };
}

// ---- documents ------------------------------------------------------------------------

const ADDRESSEE: Record<DocumentType, string> = {
  referral_letter: "[Clinician's name]",
  imaging_request: "[GP's name]",
  surgeon_letter: "[Surgeon's name]",
  gp_letter: "[GP's name]",
  progress_letter: "[Referrer's name]",
  work_capacity_letter: "[Employer's name]",
  insurer_report: "[Case manager's name]",
  custom: "[Recipient's name]",
};

export function fakeDocument(input: DocumentInput): DocumentDraft {
  const type: DocumentType = isDocumentType(input?.type) ? input.type : "custom";
  const patient = oneLine(input?.patient?.name, 120) || "[Patient's name]";
  const condition = oneLine(input?.patient?.condition, 200) || "left knee pain";
  const practitioner = oneLine(input?.practitioner_name, 120) || "[Physiotherapist's name]";
  const clinic = oneLine(input?.clinic_name, 120) || "[Clinic name]";
  const instructions = oneLine(input?.instructions, 400);
  const middle: Record<DocumentType, string> = {
    referral_letter: `Thank you for seeing ${patient}, who has been attending ${clinic} for physiotherapy for ${condition}. I would be grateful for your opinion and further management.`,
    imaging_request: `${patient} is attending ${clinic} for physiotherapy for ${condition}. I would be grateful if you would consider arranging [Imaging requested] to help guide management.`,
    surgeon_letter: `I am writing to update you on the progress of ${patient}, who is attending ${clinic} for physiotherapy following [Operation] on [Date of surgery].`,
    gp_letter: `I am writing to update you on ${patient}, who is attending ${clinic} for physiotherapy for ${condition}.`,
    progress_letter: `I am writing with an update on ${patient}, who has been attending ${clinic} for physiotherapy for ${condition}.`,
    work_capacity_letter: `I am writing about the capacity for work of ${patient}, who is attending ${clinic} for physiotherapy. [Capacity and restrictions]`,
    insurer_report: `I am writing to report on ${patient}, claim number [Claim number], who is attending ${clinic} for physiotherapy for ${condition}.`,
    custom: `I am writing about ${patient}, who is attending ${clinic} for physiotherapy for ${condition}.`,
  };
  const paragraphs = [
    longDate(input?.date) || "[Date]",
    `${ADDRESSEE[type]}\n[Practice address]`,
    `Dear ${ADDRESSEE[type]},`,
    `Re: ${patient}`,
    middle[type],
    "At the most recent session, pain was 3/10 and left knee flexion was 120 degrees. Thigh strength was 4/5 on the left. A home strengthening programme is in place and progress is steady.",
    instructions ? `As requested: ${instructions}` : "",
    "Please contact me if you would like any further information.",
    `Yours sincerely,\n${practitioner}\nPhysiotherapist\n${clinic}`,
  ];
  return { title: DOCUMENT_LABELS[type], body: paragraphs.filter(Boolean).join("\n\n") };
}

// ---- live assistant -------------------------------------------------------------------

export function fakeAssist(input: AssistInput): AssistSuggestions {
  const transcript = typeof input?.transcript === "string" ? input.transcript : "";
  const words = countWords(transcript);
  if (words < 12) return { questions: [], gaps: [], goals: [] };
  const sections = Array.isArray(input?.format?.sections) ? input.format.sections : [];
  const last = sections.slice(-(words >= 150 ? 1 : 2)).map((s) => `${oneLine(s.heading, 60)} not covered yet`);
  return {
    questions: ["Any pins and needles or numbness?", "Does the knee give way or lock?", "How far can you walk before it stops you?"],
    gaps: last.reverse(),
    goals: /walk the dog/i.test(transcript) ? ["Walk the dog for 30 minutes without stopping"] : [],
  };
}

// ---- end of day -----------------------------------------------------------------------

export function fakeDaySummary(input: DayInput): DaySummary {
  const sessions = Array.isArray(input?.sessions) ? input.sessions : [];
  const model: DaySummary = {
    headline: "",
    sessions: sessions.map((s) => {
      const first = (s.note?.sections ?? []).flatMap((x) => x.lines ?? []).filter((l) => typeof l === "string" && l.trim()).slice(0, 2);
      return { patient_name: oneLine(s.patient_name, 120), one_line: first.join("; ").replace(/\s*\[\?\]/g, "").slice(0, 300) };
    }),
    outstanding: sessions
      .filter((s) => /letter to gp/i.test(noteToText(s.note)))
      .map((s) => `${oneLine(s.patient_name, 120) || "A patient"}: write to GP about progress`),
  };
  return finishDaySummary(model, { date: input?.date ?? "", sessions });
}

// ---- patient memory -------------------------------------------------------------------

export function fakeMemory(input: MemoryInput): PatientMemory {
  const previous = normaliseMemory(input?.memory ?? null);
  const condition = oneLine(input?.patient?.condition, 200);
  const lines = (input?.note?.sections ?? []).flatMap((s) => s.lines ?? []).filter((l) => typeof l === "string" && l.trim());
  const goals = [...previous.goals];
  for (const l of lines) {
    const m = l.match(/^Goal:\s*(.+)$/i);
    if (m && !goals.some((g) => g.toLowerCase() === m[1].toLowerCase())) goals.push(m[1]);
  }
  const update = {
    summary: previous.summary || `${condition || "L knee osteoarthritis"}. Pain easing and knee bend improving on a home strengthening programme.`,
    history: previous.history.length ? previous.history : ["Takes Panadol Osteo in the morning"],
    social: previous.social,
    goals,
    precautions: previous.precautions,
    progress: [{ date: input?.date ?? "", note: lines.length ? lines.slice(0, 2).join("; ").replace(/\s*\[\?\]/g, "").slice(0, 280) : "Pain 3/10, L knee flexion 120°. Home programme progressed." }],
  };
  return normaliseMemory(update, previous);
}
