// Unit tests for the physio note formats (supabase/functions/physio/formats.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_FORMATS, findBuiltin, MAX_GUIDANCE_LENGTH, MAX_HEADING_LENGTH, MAX_SECTIONS, sectionKey, validateSections,
} from "../../supabase/functions/physio/formats.ts";
import { HttpError } from "../../supabase/functions/scribe/util.ts";

/** Run fn, expect HttpError(400, "bad_request") with a sentence a person can read, and return the message. */
function rejects(input) {
  let caught = null;
  try {
    validateSections(input);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof HttpError, `expected an HttpError for ${JSON.stringify(input)?.slice(0, 80)}`);
  assert.equal(caught.status, 400);
  assert.equal(caught.code, "bad_request");
  assert.match(caught.message, /^[A-Z].*[.]$/s, "a sentence");
  assert.doesNotMatch(caught.message, /undefined|null|NaN|\[object/);
  return caught.message;
}

// ---- built-in formats -------------------------------------------------------------------

test("the built-in formats have the ids and names in the spec: four general, three for special areas", () => {
  assert.deepEqual(BUILTIN_FORMATS.map((f) => [f.id, f.name]), [
    ["initial", "Initial assessment"],
    ["followup", "Follow-up (SOAP)"],
    ["progress", "Progress review"],
    ["discharge", "Discharge summary"],
    ["pelvic", "Pelvic health assessment"],
    ["hand", "Hand therapy assessment"],
    ["respiratory", "Respiratory assessment"],
  ]);
  for (const f of BUILTIN_FORMATS) {
    assert.equal(f.builtin, true);
    assert.deepEqual(Object.keys(f).sort(), ["builtin", "id", "name", "sections"]);
  }
});

test("every built-in section is within the limits a clinic's own format must meet", () => {
  for (const f of BUILTIN_FORMATS) {
    assert.ok(f.sections.length >= 1 && f.sections.length <= MAX_SECTIONS, f.id);
    const keys = new Set();
    for (const s of f.sections) {
      assert.deepEqual(Object.keys(s).sort(), ["guidance", "heading", "key"]);
      assert.match(s.key, /^[a-z][a-z0-9_]*$/, `${f.id}.${s.key}`);
      assert.ok(!keys.has(s.key), `${f.id} repeats key ${s.key}`);
      keys.add(s.key);
      assert.ok(s.heading.length >= 1 && s.heading.length <= MAX_HEADING_LENGTH, `${f.id}.${s.key} heading`);
      assert.ok(s.guidance.length >= 40 && s.guidance.length <= MAX_GUIDANCE_LENGTH, `${f.id}.${s.key} guidance is ${s.guidance.length}`);
      assert.equal(s.heading, s.heading.trim());
    }
    // The same headings and guidance pass validation unchanged.
    const again = validateSections(f.sections.map((s) => ({ heading: s.heading, guidance: s.guidance })));
    assert.deepEqual(again.map((s) => [s.heading, s.guidance]), f.sections.map((s) => [s.heading, s.guidance]));
  }
});

test("the initial assessment covers what a physiotherapist charts", () => {
  const initial = findBuiltin("initial");
  const all = initial.sections.map((s) => `${s.heading} ${s.guidance}`).join("\n").toLowerCase();
  for (const need of [
    "presenting complaint", "aggravating", "easing", "24-hour", "past history", "medic", "occupation", "goals",
    "observation", "range of motion", "strength", "special tests", "palpation", "neurological", "functional tests", "outcome measures",
    "clinical impression", "irritability", "contributing factors", "treatment given today", "home programme",
  ]) {
    assert.ok(all.includes(need), `initial assessment should mention "${need}"`);
  }
  // Order: history before objective before assessment before treatment before plan.
  const order = initial.sections.map((s) => s.key);
  for (const [a, b] of [["presenting_complaint", "objective"], ["objective", "assessment"], ["assessment", "treatment"], ["treatment", "plan"]]) {
    assert.ok(order.indexOf(a) !== -1 && order.indexOf(a) < order.indexOf(b), `${a} before ${b}`);
  }
});

test("the follow-up format has the SOAP sections in order, and every format has somewhere for a diagnosis and a plan", () => {
  const keys = findBuiltin("followup").sections.map((s) => s.key);
  const soap = ["subjective", "objective", "assessment", "plan"];
  assert.deepEqual(keys.filter((k) => soap.includes(k)), soap);
  assert.equal(findBuiltin("followup").sections[0].heading, "Subjective");
  for (const f of BUILTIN_FORMATS) {
    assert.ok(f.sections.some((s) => /assess|diagnos/i.test(s.heading)), `${f.id} has an assessment or diagnosis section`);
    assert.ok(/as (?:they|the practitioner) (?:said|stated)|only if|only as/i.test(f.sections.find((s) => /assess|diagnos/i.test(s.heading)).guidance), `${f.id}: a diagnosis only as stated`);
  }
});

test("built-in guidance uses Australian spelling and never asks for filler", () => {
  const all = BUILTIN_FORMATS.flatMap((f) => f.sections.map((s) => s.guidance)).join("\n");
  assert.doesNotMatch(all, /\bprogram\b|\bprograms\b|\bcenter\b|\bmobilization/i);
  assert.match(all, /home programme/);
});

test("findBuiltin", () => {
  assert.equal(findBuiltin("followup").name, "Follow-up (SOAP)");
  assert.equal(findBuiltin("nope"), null);
  assert.equal(findBuiltin(""), null);
  assert.equal(findBuiltin(undefined), null);
  assert.equal(findBuiltin(null), null);
  assert.equal(findBuiltin(3), null);
  assert.equal(findBuiltin("constructor"), null);
  assert.equal(findBuiltin("__proto__"), null);
  assert.equal(findBuiltin({ id: "followup" }), null);
});

// ---- validateSections ---------------------------------------------------------------------

test("validateSections accepts good sections, trims them and generates keys from the headings", () => {
  const out = validateSections([
    { heading: "  Subjective ", guidance: " What the patient reports. " },
    { heading: "Objective   findings" },
    { heading: "24-hour pattern", guidance: null },
    "Plan",
  ]);
  assert.deepEqual(out, [
    { key: "subjective", heading: "Subjective", guidance: "What the patient reports." },
    { key: "objective_findings", heading: "Objective findings", guidance: "" },
    { key: "24_hour_pattern", heading: "24-hour pattern", guidance: "" },
    { key: "plan", heading: "Plan", guidance: "" },
  ]);
});

test("validateSections: keys are stable, unique within the format, and never taken from the caller", () => {
  const input = [
    { heading: "Plan", key: "something_else", id: 7, extra: { nested: true } },
    { heading: "Plan!" },
    { heading: "PLAN" },
    { heading: "Été – résumé" },
    { heading: "主诉" },
    { heading: "!!!" },
  ];
  const out = validateSections(input);
  assert.deepEqual(out.map((s) => s.key), ["plan", "plan_2", "plan_3", "ete_resume", "section", "section_2"]);
  assert.deepEqual(validateSections(input), out, "the same input gives the same keys");
  for (const s of out) assert.deepEqual(Object.keys(s), ["key", "heading", "guidance"], "only the three known fields are kept");
  assert.equal(sectionKey("Plan and home programme"), "plan_and_home_programme");
  assert.equal(sectionKey("x".repeat(80)).length, 40);
});

test("validateSections: limits are 1 to 14 sections, 60 characters of heading, 400 of guidance", () => {
  const one = validateSections([{ heading: "A" }]);
  assert.equal(one.length, 1);
  const fourteen = validateSections(Array.from({ length: 14 }, (_, i) => ({ heading: `Section ${i + 1}` })));
  assert.equal(fourteen.length, 14);
  assert.equal(new Set(fourteen.map((s) => s.key)).size, 14);
  assert.equal(validateSections([{ heading: "h".repeat(60), guidance: "g".repeat(400) }])[0].guidance.length, 400);
  // Padding does not count towards the limit.
  assert.equal(validateSections([{ heading: `  ${"h".repeat(60)}  `, guidance: ` ${"g".repeat(400)} ` }])[0].heading.length, 60);

  assert.match(rejects([]), /at least one section/);
  assert.match(rejects(Array.from({ length: 15 }, (_, i) => ({ heading: `S${i}` }))), /at most 14 sections.*15/);
  assert.match(rejects([{ heading: "h".repeat(61) }]), /heading of section 1 is too long.*60/);
  assert.match(rejects([{ heading: "Plan", guidance: "g".repeat(401) }]), /guidance for "Plan" is too long.*400/);
});

test("validateSections: every wrong shape is refused with a sentence a user can read", () => {
  assert.match(rejects(undefined), /list of sections/);
  assert.match(rejects(null), /list of sections/);
  assert.match(rejects("Subjective"), /list of sections/);
  assert.match(rejects({ 0: { heading: "A" }, length: 1 }), /list of sections/);
  assert.match(rejects([{ heading: "A" }, {}]), /Section 2 needs a heading/);
  assert.match(rejects([{ heading: "   " }]), /Section 1 needs a heading/);
  assert.match(rejects([{ guidance: "no heading" }]), /Section 1 needs a heading/);
  assert.match(rejects([{ heading: 12 }]), /heading of section 1 must be text/);
  assert.match(rejects([{ heading: ["A"] }]), /heading of section 1 must be text/);
  assert.match(rejects([{ heading: "A", guidance: { text: "x" } }]), /guidance for "A" must be text/);
  assert.match(rejects([{ heading: "A", guidance: 5 }]), /guidance for "A" must be text/);
  assert.match(rejects([null]), /Section 1 is not filled in/);
  assert.match(rejects([{ heading: "A" }, 42]), /Section 2 is not filled in/);
  assert.match(rejects([[{ heading: "A" }]]), /Section 1 is not filled in/);
  assert.match(rejects([""]), /Section 1 needs a heading/);
});

test("validateSections: hostile headings cannot produce a dangerous key or touch Object.prototype", () => {
  const hostile = JSON.parse('[{"heading":"__proto__","__proto__":{"polluted":true}},{"heading":"constructor"},{"heading":"toString"},{"heading":"hasOwnProperty"},{"heading":"<script>alert(1)</script>"}]');
  const out = validateSections(hostile);
  assert.deepEqual(out.map((s) => s.key), ["proto", "constructor_section", "tostring", "hasownproperty", "script_alert_1_script"]);
  for (const s of out) {
    assert.ok(!(s.key in Object.prototype), `${s.key} is not a property of every object`);
    assert.match(s.key, /^[a-z0-9_]+$/);
  }
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  // Line breaks and tabs in a heading are folded to single spaces, so a heading is always one line.
  assert.equal(validateSections([{ heading: "Plan\n\tand   home\r\nprogramme" }])[0].heading, "Plan and home programme");
});
