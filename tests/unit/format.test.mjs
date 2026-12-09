// Unit tests for display formatting (public/js/lib/format.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatLength, formatWhen, linesToList, medicationLine, noteToText, summaryToSpeech, summaryToText, tidyAccessCode,
} from "../../public/js/lib/format.js";

const labels = {
  title: "Summary of your consultation with the doctor", summary: "Your health problem", medicines: "Your medicines", how_to_take: "How to take",
  duration: "For how long", purpose: "What it is for", tests: "Tests to get done", do: "What to do", avoid: "What to avoid",
  warning_signs: "See the doctor at once if this happens", follow_up: "When to come back", disclaimer: "d",
};

test("formatWhen: today, yesterday, this year, earlier years", () => {
  const now = new Date(2026, 11, 10, 15, 0);
  assert.match(formatWhen(new Date(2026, 11, 10, 10, 42).toISOString(), now), /^Today, 10:42\s?am$/i);
  assert.match(formatWhen(new Date(2026, 11, 9, 23, 59).toISOString(), now), /^Yesterday, 11:59\s?pm$/i);
  assert.match(formatWhen(new Date(2026, 10, 2, 9, 5).toISOString(), now), /^2 Nov, 9:05\s?am$/i);
  assert.match(formatWhen(new Date(2025, 0, 15, 9, 5).toISOString(), now), /^15 Jan 2025$/);
  assert.equal(formatWhen("not a date"), "");
});

test("formatLength", () => {
  assert.equal(formatLength(45), "45 sec");
  assert.equal(formatLength(360), "6 min");
  assert.equal(formatLength(3900), "1 hr 5 min");
  assert.equal(formatLength(null), "0 sec");
});

test("medicationLine", () => {
  assert.equal(medicationLine({ name: "Azithromycin", dose: "500 mg", frequency: "once a day", duration: "3 days", instructions: "after food" }),
    "Azithromycin 500 mg, once a day, 3 days (after food)");
  assert.equal(medicationLine({ name: "Paracetamol", dose: "", frequency: "", duration: "", instructions: "" }), "Paracetamol");
  assert.equal(medicationLine(null), "");
});

test("noteToText includes only the sections that have content", () => {
  const text = noteToText({
    chief_complaint: "Fever for 3 days",
    history_of_present_illness: "",
    assessment: "Throat infection",
    plan: {
      medications: [{ name: "Azithromycin", dose: "500 mg", frequency: "once a day", duration: "3 days", instructions: "" }],
      investigations: [], advice: ["Warm water gargles"], follow_up: "", referral: "",
    },
  }, { patient: "Sunita Devi", ageSex: "45 F", when: "10 Dec 2026" });
  assert.ok(text.startsWith("Sunita Devi | 45 F | 10 Dec 2026"));
  assert.ok(text.includes("Chief complaint: Fever for 3 days"));
  assert.ok(!text.includes("History of present illness"));
  assert.ok(text.includes("Medicines:\n  1. Azithromycin 500 mg, once a day, 3 days"));
  assert.ok(text.includes("Advice:\n  1. Warm water gargles"));
  assert.ok(!text.includes("Follow-up"));
  assert.equal(noteToText(null), "");
});

test("summaryToText and summaryToSpeech", () => {
  const summary = {
    summary: "You have a throat infection.",
    medicines: [{ name: "Azithromycin 500 mg", how_to_take: "once a day", duration: "3 days", purpose: "infection" }],
    tests: [], do: ["Gargle with warm water"], avoid: [], warning_signs: ["Difficulty breathing"], follow_up: "After 3 days",
  };
  const text = summaryToText(summary, labels);
  assert.ok(text.startsWith("Summary of your consultation with the doctor\n\nYou have a throat infection."));
  assert.ok(text.includes("1. Azithromycin 500 mg. once a day. 3 days. infection"));
  assert.ok(text.includes("What to do:\n- Gargle with warm water"));
  assert.ok(!text.includes("What to avoid"));
  assert.ok(text.endsWith("When to come back: After 3 days"));
  const speech = summaryToSpeech(summary, labels);
  assert.ok(!speech.includes("- "));
  assert.ok(!speech.startsWith("Summary of your consultation"));
});

test("linesToList", () => {
  assert.deepEqual(linesToList(" a \n\n b\n"), ["a", "b"]);
  assert.deepEqual(linesToList(""), []);
});

test("tidyAccessCode accepts sloppy typing", () => {
  assert.equal(tidyAccessCode("abcd 2345efgh"), "ABCD-2345-EFGH");
  assert.equal(tidyAccessCode(" ABCD-2345-EFGH "), "ABCD-2345-EFGH");
  assert.equal(tidyAccessCode("abc"), "ABC");
  assert.equal(tidyAccessCode(""), "");
});
