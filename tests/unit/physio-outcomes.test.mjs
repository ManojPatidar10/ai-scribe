// Unit tests for the outcome-measure rules (supabase/functions/physio/outcomes.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { improved, isMeasure, outcomeFields, outcomeScore, patientScores } from "../../supabase/functions/physio/outcomes.ts";

const refuses = (fn, words) => assert.throws(fn, (err) => err instanceof Error && (!words || words.test(err.message)));

test("outcomes: the measures are pain and activities", () => {
  assert.equal(isMeasure("pain"), true);
  assert.equal(isMeasure("activities"), true);
  for (const v of ["mood", "", null, 3]) assert.equal(isMeasure(v), false);
});

test("outcomes: a pain record is one whole number from 0 to 10", () => {
  assert.deepEqual(outcomeFields({ measure: "pain", score: 6 }), { measure: "pain", items: [{ label: "Pain", score: 6 }], score: 6 });
  assert.equal(outcomeFields({ measure: "pain", items: [{ score: 0 }] }).score, 0, "the score may come as an item");
  for (const score of [-1, 11, 2.5, "4", null, undefined]) refuses(() => outcomeFields({ measure: "pain", score }), /0 to 10/);
});

test("outcomes: activities are one to five named items, scored 0 to 10, averaged to one decimal", () => {
  const out = outcomeFields({ measure: "activities", items: [{ label: "  Walking   the dog ", score: 3 }, { label: "Stairs", score: 4 }, { label: "Gardening", score: 6 }] });
  assert.deepEqual(out.items.map((i) => i.label), ["Walking the dog", "Stairs", "Gardening"], "labels are tidied");
  assert.equal(out.score, 4.3);
  assert.equal(outcomeScore([]), 0);
  refuses(() => outcomeFields({ measure: "activities", items: [] }), /at least one/);
  refuses(() => outcomeFields({ measure: "activities" }), /at least one/);
  refuses(() => outcomeFields({ measure: "activities", items: Array.from({ length: 6 }, (_, i) => ({ label: "A" + i, score: 1 })) }), /5 activities/);
  refuses(() => outcomeFields({ measure: "activities", items: [{ label: "", score: 1 }] }), /few words/);
  refuses(() => outcomeFields({ measure: "activities", items: [{ label: "x".repeat(121), score: 1 }] }), /120/);
  refuses(() => outcomeFields({ measure: "activities", items: [{ label: "Stairs", score: 10.5 }] }), /0 to 10/);
  refuses(() => outcomeFields({ measure: "activities", items: [{ label: "Stairs", score: 1 }, { label: "stairs", score: 2 }] }), /once/);
  refuses(() => outcomeFields({ measure: "sleep", score: 1 }), /pain or activities/);
});

test("outcomes: the patient scores the clinic's activities and cannot rename them", () => {
  assert.deepEqual(patientScores(["Stairs", "Gardening"], [7, 8]), [{ label: "Stairs", score: 7 }, { label: "Gardening", score: 8 }]);
  refuses(() => patientScores([], [1]), /not set any activities/);
  refuses(() => patientScores(["Stairs", "Gardening"], [7]), /every activity/);
  refuses(() => patientScores(["Stairs"], ["7"]), /0 to 10/);
  refuses(() => patientScores(["Stairs"], { 0: 7 }), /every activity/);
});

test("outcomes: better means less pain, and more of the activities", () => {
  assert.equal(improved("pain", 6, 3), true);
  assert.equal(improved("pain", 3, 6), false);
  assert.equal(improved("activities", 3.5, 7), true);
  assert.equal(improved("activities", 7, 3.5), false);
  assert.equal(improved("pain", 4, 4), null);
});
