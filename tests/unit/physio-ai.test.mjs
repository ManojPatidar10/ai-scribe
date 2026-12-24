// Unit tests for the physio model calls (supabase/functions/physio/ai.ts): fake mode,
// provider choice and fallback in callModel, and the safety checks applied after the
// model replies. globalThis.fetch is stubbed: nothing leaves this machine.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  anthropicBody, assist, callModel, DEFAULT_ANTHROPIC_MODEL, describeExercise, modelFor, SMALL_MODEL, TASK_MODELS, fakeTranscript, generateDocument, generateNote, generatePlan,
  summariseDay, updateMemory,
} from "../../supabase/functions/physio/ai.ts";
import { FAKE_TRANSCRIPT_LINES } from "../../supabase/functions/physio/fake.ts";
import { BUILTIN_FORMATS, findBuiltin } from "../../supabase/functions/physio/formats.ts";
import { HttpError } from "../../supabase/functions/scribe/util.ts";

const followup = findBuiltin("followup");
const patient = { name: "Margaret Hill", age: "67", condition: "Left knee pain", memory: null };
const transcript = FAKE_TRANSCRIPT_LINES.join(" ");

let calls;
let realFetch;
let realError;
beforeEach(() => {
  calls = [];
  realFetch = globalThis.fetch;
  realError = console.error;
  console.error = () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

/** Stub fetch with a list of handlers, one per call: each returns { status, body } or throws. */
function stub(...handlers) {
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, body });
    const h = handlers[calls.length - 1];
    if (!h) throw new Error(`unexpected fetch ${calls.length}`);
    const r = await h(body);
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  };
}
const claude = (obj) => () => ({ body: { model: "claude-sonnet-5-5-20261201", content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } });
const sarvam = (obj) => () => ({ body: { model: "sarvam-105b", choices: [{ message: { content: typeof obj === "string" ? obj : JSON.stringify(obj) } }] } });
const status = (n) => () => ({ status: n, body: { error: { message: "nope" } } });
const timeout = () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; };

// ---- fake mode ----------------------------------------------------------------------------

test("fake mode: every function returns the spec shape with provider fake and makes no network call", async () => {
  globalThis.fetch = () => { throw new Error("no network in fake mode"); };
  const ctx = { sarvamKey: "", fake: true };
  for (const format of BUILTIN_FORMATS) {
    const r = await generateNote(ctx, { format, transcript, patient, mode: "live" });
    assert.equal(r.provider, "fake");
    assert.equal(typeof r.model, "string");
    assert.deepEqual(Object.keys(r.value).sort(), ["needs_review", "note", "visit_summary"]);
    assert.equal(r.value.note.format_id, format.id);
    assert.deepEqual(r.value.note.sections.map((s) => s.key), format.sections.map((s) => s.key));
    assert.ok(r.value.note.sections.some((s) => s.lines.length));
  }
  const plan = (await generatePlan(ctx, { patient, sessions: [], current_plan: { exercises: [{ id: "e1", name: "Sit to stand", video_id: "vid" }] } })).value;
  assert.deepEqual(Object.keys(plan).sort(), ["current_phase", "diagnosis", "exercises", "exit_criteria", "frequency", "goals", "needs_review", "patient_view", "phases"]);
  assert.ok(plan.phases.some((p) => p.id === plan.current_phase));
  assert.equal(plan.exercises.find((e) => e.name === "Sit to stand").video_id, "vid", "video survives");
  assert.match(plan.patient_view.headline, /Margaret/);

  const ex = (await describeExercise(ctx, { name: "Bridge", patient })).value;
  assert.deepEqual(Object.keys(ex), ["id", "name", "sets", "reps", "hold_seconds", "frequency", "instructions", "cautions", "video_id"]);
  assert.ok(ex.instructions.length >= 3 && ex.instructions.length <= 6);
  assert.equal((await describeExercise(ctx, { name: "zzzz", patient })).value.instructions.length, 0);

  const doc = (await generateDocument(ctx, { type: "surgeon_letter", patient, sessions: [], plan, practitioner_name: "Sam Lee", clinic_name: "Bay Physio", date: "2026-12-16" })).value;
  assert.deepEqual(Object.keys(doc).sort(), ["body", "title"]);
  assert.match(doc.body, /\[Surgeon's name\]/);
  assert.match(doc.body, /Margaret Hill[\s\S]*Sam Lee/);

  const a = (await assist(ctx, { transcript, patient, format: followup })).value;
  assert.deepEqual(Object.keys(a).sort(), ["gaps", "goals", "questions"]);
  assert.ok(a.questions.length <= 4 && a.gaps.length <= 4);
  assert.deepEqual((await assist(ctx, { transcript: "Hi there", patient, format: followup })).value, { questions: [], gaps: [], goals: [] });

  const note = (await generateNote(ctx, { format: followup, transcript, patient, mode: "live" })).value.note;
  const day = (await summariseDay(ctx, { date: "2026-12-16", sessions: [{ patient_name: "Margaret Hill", status: "drafted", note, needs_review: [] }] })).value;
  assert.deepEqual(Object.keys(day).sort(), ["headline", "outstanding", "sessions"]);
  assert.equal(day.sessions[0].patient_name, "Margaret Hill");

  const mem = (await updateMemory(ctx, { memory: { precautions: ["On warfarin"] }, note, date: "2026-12-16", patient })).value;
  assert.deepEqual(Object.keys(mem), ["summary", "history", "social", "goals", "precautions", "progress"]);
  assert.deepEqual(mem.precautions, ["On warfarin"]);
  assert.equal(mem.progress.at(-1).date, "2026-12-16");
});

test("fakeTranscript cycles through the scripted consult", () => {
  const n = FAKE_TRANSCRIPT_LINES.length;
  assert.ok(n >= 10);
  assert.equal(fakeTranscript(0), FAKE_TRANSCRIPT_LINES[0]);
  assert.equal(fakeTranscript(n), FAKE_TRANSCRIPT_LINES[0]);
  assert.equal(fakeTranscript(-1), FAKE_TRANSCRIPT_LINES[n - 1]);
  assert.equal(typeof fakeTranscript(NaN), "string");
  assert.match(FAKE_TRANSCRIPT_LINES.join(" "), /knee/);
});

// ---- callModel ------------------------------------------------------------------------------

test("callModel: with an Anthropic key, Claude is called with the right headers and model", async () => {
  stub(claude({ ok: 1 }));
  const r = await callModel({ sarvamKey: "s", anthropicKey: "sk-ant" }, "SYS", "USER", 500);
  assert.deepEqual(r, { data: { ok: 1 }, provider: "anthropic", model: "claude-sonnet-5-5-20261201" });
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "sk-ant");
  assert.equal(calls[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[0].body.model, DEFAULT_ANTHROPIC_MODEL);
  assert.equal(DEFAULT_ANTHROPIC_MODEL, "claude-sonnet-5-5");
  // The system prompt is marked for reuse; a one-part user turn carries no mark.
  assert.deepEqual(calls[0].body.system, [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(calls[0].body.messages, [{ role: "user", content: [{ type: "text", text: "USER" }] }]);
  assert.equal(calls[0].body.max_tokens, 500);
  stub(claude({ ok: 2 }));
  calls = [];
  await callModel({ sarvamKey: "s", anthropicKey: "k", anthropicModel: "claude-other" }, "S", "U", 10);
  assert.equal(calls[0].body.model, "claude-other");
});

test("callModel: when Claude fails nothing is sent to a second company unless fallback is on", async () => {
  for (const first of [status(500), status(401), timeout, claude("not json at all"), () => ({ body: { content: [] } })]) {
    calls = [];
    stub(first);
    await assert.rejects(callModel({ sarvamKey: "s", anthropicKey: "k" }, "S", "U", 100), (e) => e instanceof HttpError && e.code === "upstream_error" && !/nope/.test(e.message));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.anthropic\.com/);
  }
  // Fallback on but no Sarvam key stored: still nothing to fall back to.
  calls = [];
  stub(status(500));
  await assert.rejects(callModel({ sarvamKey: "", anthropicKey: "k", fallback: true }, "S", "U", 100), (e) => e.code === "upstream_error");
  assert.equal(calls.length, 1);
});

test("callModel: with fallback on, a Claude failure of any kind goes to Sarvam once", async () => {
  for (const first of [status(500), status(401), timeout, claude("not json at all"), () => ({ body: { content: [] } })]) {
    calls = [];
    stub(first, sarvam({ via: "sarvam" }));
    const r = await callModel({ sarvamKey: "s", anthropicKey: "k", fallback: true }, "S", ["U", "V"], 100);
    assert.equal(r.provider, "sarvam");
    assert.deepEqual(r.data, { via: "sarvam" });
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /api\.sarvam\.ai/);
    assert.equal(calls[1].body.response_format.type, "json_object");
    assert.match(calls[1].body.messages[1].content, /^UV/, "the parts are joined for a service that takes one text");
  }
});

test("callModel: each task uses its own model, and one setting can change one task or all", async () => {
  assert.deepEqual(TASK_MODELS, {
    note: "claude-sonnet-5-5", plan: "claude-sonnet-5-5", document: "claude-sonnet-5-5",
    assist: "claude-haiku-5-5", exercise: "claude-haiku-5-5", day: "claude-haiku-5-5", memory: "claude-haiku-5-5",
  });
  assert.equal(SMALL_MODEL, "claude-haiku-5-5");
  const ctx = { sarvamKey: "", anthropicKey: "k" };
  stub(claude({}), claude({}), claude({}), claude({}));
  await callModel(ctx, "S", "U", 10, "assist");
  await callModel(ctx, "S", "U", 10, "plan");
  await callModel({ ...ctx, anthropicModel: "one-for-all" }, "S", "U", 10, "assist");
  await callModel({ ...ctx, anthropicModel: "one-for-all", anthropicModels: { assist: "just-assist" } }, "S", "U", 10, "assist");
  assert.deepEqual(calls.map((c) => c.body.model), ["claude-haiku-5-5", "claude-sonnet-5-5", "one-for-all", "just-assist"]);
  assert.equal(modelFor({ sarvamKey: "", anthropicModels: { note: "x" } }, "plan"), "claude-sonnet-5-5");
  // The functions pass their own task.
  calls = [];
  stub(claude({ questions: [], gaps: [], goals: [] }), claude({ name: "Bridge", instructions: ["a", "b", "c"] }));
  await assist(ctx, { transcript, patient, format: followup });
  await describeExercise(ctx, { name: "Bridge", patient });
  assert.deepEqual(calls.map((c) => c.body.model), ["claude-haiku-5-5", "claude-haiku-5-5"]);
});

test("callModel: repeated text is marked for reuse, and a refused request is asked again plainly", async () => {
  const mark = { type: "ephemeral" };
  // The mark goes on the last block that will be sent again unchanged: the one before the newest text.
  assert.deepEqual(anthropicBody("m", "SYS", ["head ", "middle ", "new"], 9, true).messages[0].content, [
    { type: "text", text: "head " },
    { type: "text", text: "middle ", cache_control: mark },
    { type: "text", text: "new" },
  ]);
  assert.deepEqual(anthropicBody("m", "SYS", ["a", "", "b"], 9, true).messages[0].content, [{ type: "text", text: "a", cache_control: mark }, { type: "text", text: "b" }]);
  assert.deepEqual(anthropicBody("m", "SYS", ["a", "b"], 9, false), { model: "m", max_tokens: 9, system: "SYS", messages: [{ role: "user", content: "ab" }] });
  stub(status(400), claude({ ok: 1 }));
  const r = await callModel({ sarvamKey: "", anthropicKey: "k" }, "SYS", ["a", "b"], 50, "assist");
  assert.equal(r.provider, "anthropic");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.system, "SYS");
  assert.equal(calls[1].body.messages[0].content, "ab");
  // A second refusal is a failure, not a loop.
  calls = [];
  stub(status(400), status(400));
  await assert.rejects(callModel({ sarvamKey: "", anthropicKey: "k" }, "S", "U", 5), (e) => e.code === "upstream_error");
  assert.equal(calls.length, 2);
});

test("callModel: Claude out of credit says so, asks once, and record text never reaches the log", async () => {
  const refused = (message) => () => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message } } });
  stub(refused("Your credit balance is too low to access the Anthropic API."));
  await assert.rejects(callModel({ sarvamKey: "", anthropicKey: "k" }, "S", "U", 5), (e) => e.status === 402 && e.code === "credits_exhausted");
  assert.equal(calls.length, 1);
  const logged = [];
  console.error = (m) => logged.push(m);
  calls = [];
  stub(refused("bad text: Margaret Hill"), refused("bad text: Margaret Hill"));
  await assert.rejects(callModel({ sarvamKey: "", anthropicKey: "k" }, "S", "U", 5), (e) => e.code === "upstream_error");
  assert.ok(logged.some((l) => /invalid_request_error/.test(l)) && !logged.some((l) => /Margaret/.test(l)));
});

test("generateNote: every section survives, in the layouts Claude has used", async () => {
  const all = { subjective: ["Pain 3/10"], objective: ["L knee flexion 120°"], treatment: ["Step ups"], assessment: ["Improving"], plan: ["Sit to stand 3 x 10, twice a day"] };
  const { subjective, ...rest } = all;
  const layouts = [
    all, // what the prompt asks for
    [{ key: "subjective", lines: subjective, ...rest }], // real reply, 24 Dec 2026: one item holding all
    Object.entries(all).map(([key, lines]) => ({ key, lines })),
  ];
  for (const sections of layouts) {
    calls = [];
    stub(claude({ sections, visit_summary: "", needs_review: [] }));
    const r = await generateNote({ sarvamKey: "", anthropicKey: "k" }, { format: followup, transcript, patient, mode: "live" });
    assert.deepEqual(Object.fromEntries(r.value.note.sections.map((s) => [s.key, s.lines])), all);
    assert.ok(!r.value.needs_review.some((l) => /could not be placed/.test(l)));
  }
  assert.deepEqual(JSON.parse(calls[0].body.messages[0].content[0].text.split("\n").at(-1)).sections, { subjective: [], objective: [], treatment: [], assessment: [], plan: [] });
});

test("generateNote: a line with no section to go to is reported, not dropped in silence", async () => {
  stub(claude({ sections: { subjective: ["Pain 3/10"], findings: ["L knee flexion 120°"] }, visit_summary: "", needs_review: [] }));
  const r = await generateNote({ sarvamKey: "", anthropicKey: "k" }, { format: followup, transcript, patient, mode: "live" });
  assert.match(r.value.needs_review[0], /could not be placed/);
});

test("callModel: token counts are reported for each paid call, and a failing recorder stops nothing", async () => {
  const seen = [];
  const reply = () => ({ body: { model: "claude-haiku-5-5-20261001", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5600, cache_creation_input_tokens: 78 } } });
  stub(reply, reply, () => ({ body: { content: [], usage: { input_tokens: 3, output_tokens: 0 } } }));
  await callModel({ sarvamKey: "", anthropicKey: "k", onUsage: (u) => { seen.push(u); } }, "S", "U", 5, "assist");
  assert.deepEqual(seen, [{ task: "assist", provider: "anthropic", model: "claude-haiku-5-5-20261001", input_tokens: 12, output_tokens: 34, cache_read_tokens: 5600, cache_write_tokens: 78 }]);
  await callModel({ sarvamKey: "", anthropicKey: "k", onUsage: () => { throw new Error("database down"); } }, "S", "U", 5);
  // An empty reply was still paid for.
  await assert.rejects(callModel({ sarvamKey: "", anthropicKey: "k", onUsage: (u) => { seen.push(u); } }, "S", "U", 5, "day"));
  assert.deepEqual(seen[1], { task: "day", provider: "anthropic", model: "claude-haiku-5-5", input_tokens: 3, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
});

test("callModel: without an Anthropic key, Sarvam is used and retried once with a JSON nudge", async () => {
  stub(sarvam({ a: 1 }));
  assert.equal((await callModel({ sarvamKey: "s", anthropicKey: null }, "S", "U", 100)).provider, "sarvam");
  assert.equal(calls.length, 1);
  calls = [];
  stub(sarvam("Sorry, here it is: {broken"), sarvam("```json\n{\"b\": 2}\n```"));
  const r = await callModel({ sarvamKey: "s" }, "S", "U", 100);
  assert.deepEqual(r.data, { b: 2 });
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.messages[1].content, /Return valid JSON only/);
  assert.doesNotMatch(calls[0].body.messages[1].content, /Return valid JSON only/);
});

test("callModel: no retry when Sarvam is out of credit or rejects the key; errors carry no upstream text", async () => {
  stub(status(402));
  await assert.rejects(callModel({ sarvamKey: "s" }, "S", "U", 100), (e) => e instanceof HttpError && e.status === 402 && e.code === "credits_exhausted");
  assert.equal(calls.length, 1);
  calls = [];
  stub(status(403));
  await assert.rejects(callModel({ sarvamKey: "s" }, "S", "U", 100), (e) => e instanceof HttpError && e.code === "upstream_error" && !/nope/.test(e.message));
  assert.equal(calls.length, 1);
  calls = [];
  stub(sarvam("junk"), sarvam("still junk"));
  await assert.rejects(callModel({ sarvamKey: "s" }, "S", "U", 100), (e) => e.code === "upstream_error" && e.status === 502);
  assert.equal(calls.length, 2);
  calls = [];
  stub(status(500), status(402));
  await assert.rejects(callModel({ sarvamKey: "s", anthropicKey: "k", fallback: true }, "S", "U", 100), (e) => e.code === "credits_exhausted");
});

// ---- checks applied after the model replies -------------------------------------------------

test("generateNote: grounding and diagnosis checks add needs_review without changing the note", async () => {
  stub(claude({
    sections: [
      { key: "subjective", lines: ["- Pain 3/10", "Not discussed"] },
      { key: "objective", lines: ["L knee flexion 135°"] },
      { key: "assessment", lines: ["Patellofemoral pain syndrome"] },
      { key: "plan", lines: ["Ibuprofen 400 mg"] },
      { key: "made_up", lines: ["x"] },
    ],
    visit_summary: "We checked your knee [?].",
    needs_review: [],
  }));
  const r = await generateNote({ sarvamKey: "s", anthropicKey: "k" }, { format: followup, transcript, patient, mode: "live" });
  assert.equal(r.provider, "anthropic");
  const lines = Object.fromEntries(r.value.note.sections.map((s) => [s.key, s.lines]));
  assert.deepEqual(lines.subjective, ["Pain 3/10"], "marker and filler removed");
  assert.deepEqual(lines.objective, ["L knee flexion 135°"], "flagged, never deleted");
  assert.deepEqual(lines.assessment, ["Patellofemoral pain syndrome"]);
  assert.equal(r.value.visit_summary, "We checked your knee.");
  const review = r.value.needs_review.join("\n");
  assert.match(review, /135°/);
  assert.match(review, /Ibuprofen/);
  assert.match(review, /400 mg/);
  assert.match(review, /diagnosis/);
});

test("generateNote: an empty note for a long transcript is retried once, then flagged", async () => {
  const empty = { sections: followup.sections.map((s) => ({ key: s.key, lines: [] })), visit_summary: "Nice chat", needs_review: [] };
  stub(sarvam(empty), sarvam(empty));
  const r = await generateNote({ sarvamKey: "s" }, { format: followup, transcript, patient, mode: "dictation" });
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.messages[1].content, /left every section empty/);
  assert.ok(r.value.note.sections.every((s) => s.lines.length === 0));
  assert.equal(r.value.visit_summary, "");
  assert.match(r.value.needs_review[0], /could not be written/);

  calls = [];
  stub(sarvam(empty), sarvam({ sections: [{ key: "subjective", lines: ["Pain 3/10"] }], needs_review: [] }));
  const second = await generateNote({ sarvamKey: "s" }, { format: followup, transcript, patient, mode: "live" });
  assert.deepEqual(second.value.note.sections[0].lines, ["Pain 3/10"]);

  calls = [];
  globalThis.fetch = () => { throw new Error("should not be called"); };
  const none = await generateNote({ sarvamKey: "s" }, { format: followup, transcript: "  ", patient, mode: "live" });
  assert.equal(none.value.note.sections.length, followup.sections.length);
  assert.equal(none.value.needs_review.length, 1);
});

test("generatePlan: ids and videos survive a renumbering model; ungrounded items are flagged", async () => {
  const note = { format_id: "followup", sections: [{ key: "plan", heading: "Plan", lines: ["Sit to stand 3 x 10, twice a day", "Clam shells 2 x 15"] }] };
  const current = { exercises: [{ id: "e1", name: "Sit to stand", sets: 3, reps: "10", video_id: "vidA" }, { id: "e2", name: "Clam shells", sets: 2, reps: "15", video_id: "vidB" }] };
  stub(claude({
    diagnosis: "",
    phases: [{ id: "p1", name: "Strength" }],
    current_phase: "zzz",
    exercises: [
      { id: "e1", name: "Clam shells", sets: 2, reps: "15", video_id: "vidA" },
      { id: "e2", name: "Sit to stand", sets: 3, reps: "10" },
      { id: "e3", name: "Nordic curls", sets: 3, reps: "6", video_id: "vidB" },
    ],
    patient_view: { headline: "Going well [?]" },
  }));
  const r = await generatePlan({ sarvamKey: "s", anthropicKey: "k" }, { patient, sessions: [{ date: "2026-12-01", note }], current_plan: current });
  const by = Object.fromEntries(r.value.exercises.map((e) => [e.name, e]));
  assert.deepEqual([by["Sit to stand"].id, by["Sit to stand"].video_id], ["e1", "vidA"]);
  assert.deepEqual([by["Clam shells"].id, by["Clam shells"].video_id], ["e2", "vidB"]);
  assert.equal(by["Nordic curls"].video_id, null, "the model cannot attach a video");
  assert.ok(!["e1", "e2"].includes(by["Nordic curls"].id));
  assert.equal(r.value.current_phase, "p1");
  assert.equal(r.value.patient_view.headline, "Going well");
  assert.match(r.value.needs_review.join("\n"), /Nordic curls/);
});

test("describeExercise, generateDocument, assist, summariseDay, updateMemory with a model", async () => {
  const ctx = { sarvamKey: "s" };
  stub(sarvam({ recognised: true, name: "Glute bridge", sets: 3, reps: "10", hold_seconds: null, frequency: "Daily", instructions: ["Lie on your back.", "Lift your hips."], cautions: "", video_id: "evil" }));
  const ex = (await describeExercise(ctx, { name: "glute bridge", patient })).value;
  assert.equal(ex.name, "Glute bridge");
  assert.equal(ex.video_id, null);
  assert.match(ex.id, /^e[a-z0-9]+$/);
  await assert.rejects(describeExercise(ctx, { name: "  " }), (e) => e.code === "bad_request");

  calls = [];
  stub(sarvam({ title: "", body: "**Dear Dr [Surname],**\n\n\n# Re: Margaret Hill\nThanks." }));
  const doc = (await generateDocument(ctx, { type: "gp_letter", patient, sessions: [], plan: null, practitioner_name: "Sam", clinic_name: "Bay", date: "2026-12-16" })).value;
  assert.equal(doc.title, "Letter to GP");
  assert.equal(doc.body, "Dear Dr [Surname],\n\nRe: Margaret Hill\nThanks.");
  await assert.rejects(generateDocument(ctx, { type: "poem", patient }), (e) => e.code === "bad_request");

  calls = [];
  globalThis.fetch = () => { throw new Error("no call for a short transcript"); };
  assert.deepEqual((await assist(ctx, { transcript: "Hello, come in", patient, format: followup })).value, { questions: [], gaps: [], goals: [] });

  stub(sarvam({ questions: ["Any numbness?", "a", "b", "c", "d"], gaps: [], goals: ["Walk the dog"] }));
  calls = [];
  const a = (await assist(ctx, { transcript, patient, format: followup })).value;
  assert.equal(a.questions.length, 4);

  calls = [];
  const note = { format_id: "followup", sections: [{ key: "s", heading: "S", lines: ["Pain 3/10"] }] };
  stub(sarvam({ headline: "Wrong", sessions: [{ patient_name: "Margaret Hill", one_line: "Improving" }], outstanding: [] }));
  const day = (await summariseDay(ctx, { date: "2026-12-16", sessions: [{ patient_name: "Margaret Hill", status: "drafted", note, needs_review: [] }] })).value;
  assert.match(day.headline, /^1 session on Wednesday 16 December/);
  assert.deepEqual(day.outstanding, ["Margaret Hill: sign the note."]);

  calls = [];
  stub(sarvam({ summary: "Knee OA improving", precautions: [], progress: [{ date: "1999-01-01", note: "Pain 3/10" }] }));
  const mem = (await updateMemory(ctx, { memory: { precautions: ["On warfarin"], progress: [{ date: "2026-12-01", note: "first" }] }, note, date: "2026-12-16", patient })).value;
  assert.deepEqual(mem.precautions, ["On warfarin"]);
  assert.deepEqual(mem.progress, [{ date: "2026-12-01", note: "first" }, { date: "2026-12-16", note: "Pain 3/10" }]);
});
