// Text and date formatting shared by the screens. Pure functions, unit tested in Node.

const DAY = 24 * 60 * 60 * 1000;

/** "Today, 10:42 am", "Yesterday, 4:05 pm", "8 Dec, 9:30 am", "8 Dec 2025". */
export function formatWhen(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true });
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = d.toLocaleDateString("en-IN", sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  return sameYear ? `${date}, ${time}` : date;
}

/** "10 Dec 2026, 12:58 am": unambiguous, for records and print. */
export function formatFull(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const date = d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  const time = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true });
  return `${date}, ${time}`;
}

/** "6 min", "45 sec", "1 hr 5 min". */
export function formatLength(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s < 60) return `${s} sec`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr ${m % 60} min`;
}

export const STATUS_TEXT = {
  consented: "Consent given, not recorded yet",
  recording: "Recording not finished",
  recorded: "Recorded, note not written",
  summarised: "Draft note",
  finalised: "Final",
};

/** Medication as one readable line: "Azithromycin 500 mg, once a day, 3 days (after food)". */
export function medicationLine(m) {
  if (!m) return "";
  const head = [m.name, m.dose].filter(Boolean).join(" ");
  const rest = [m.frequency, m.duration].filter(Boolean).join(", ");
  const line = [head, rest].filter(Boolean).join(", ");
  return m.instructions ? `${line} (${m.instructions})` : line;
}

/** The doctor's note as plain text, for copying into another system. */
export function noteToText(note, meta = {}) {
  if (!note) return "";
  const lines = [];
  const header = [meta.patient, meta.ageSex, meta.when].filter(Boolean).join(" | ");
  if (header) lines.push(header, "");
  const field = (label, value) => {
    if (value) lines.push(`${label}: ${value}`);
  };
  field("Chief complaint", note.chief_complaint);
  field("History of present illness", note.history_of_present_illness);
  field("Past history", note.past_history);
  field("Current medicines and allergies", note.medications_and_allergies);
  field("Examination", note.examination);
  field("Investigations reviewed", note.investigations_reviewed);
  field("Assessment", note.assessment);
  const plan = note.plan ?? {};
  const list = (label, items) => {
    if (!items?.length) return;
    lines.push(`${label}:`);
    items.forEach((it, i) => lines.push(`  ${i + 1}. ${it}`));
  };
  if (plan.medications?.length || plan.investigations?.length || plan.advice?.length || plan.follow_up || plan.referral) {
    lines.push("", "Plan");
  }
  list("Medicines", (plan.medications ?? []).map(medicationLine).filter(Boolean));
  list("Investigations", plan.investigations);
  list("Advice", plan.advice);
  field("Follow-up", plan.follow_up);
  field("Referral", plan.referral);
  return lines.join("\n").trim();
}

/** The patient summary as plain text in whatever language its labels are in. */
export function summaryToText(summary, labels) {
  if (!summary) return "";
  const lines = [];
  if (labels.title) lines.push(labels.title, "");
  if (summary.summary) lines.push(summary.summary);
  if (summary.medicines?.length) {
    lines.push("", `${labels.medicines}:`);
    summary.medicines.forEach((m, i) => {
      lines.push(`${i + 1}. ${[m.name, m.how_to_take, m.duration, m.purpose].filter(Boolean).join(". ")}`);
    });
  }
  const section = (label, items) => {
    if (!items?.length) return;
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

/** Text for read-aloud: the same content without list markers and headings noise. */
export function summaryToSpeech(summary, labels) {
  return summaryToText(summary, { ...labels, title: "" }).replace(/^- /gm, "").replace(/\n{2,}/g, "\n");
}

/** Lines of a textarea -> list of non-empty trimmed strings. */
export function linesToList(text) {
  return String(text ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Normalise what a doctor types as an access code: "abcd 2345efgh" -> "ABCD-2345-EFGH". */
export function tidyAccessCode(raw) {
  const clean = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return clean.match(/.{1,4}/g)?.join("-") ?? "";
}
