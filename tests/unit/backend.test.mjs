// Unit tests for the backend's pure logic (supabase/functions/scribe/*.ts).
// Node 22.18+ runs TypeScript files directly by stripping the types.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asStringList, base64ToBytes, buildWav, bytesToBase64, extractJson, parseWav, splitForSpeech, timingSafeEqual,
} from "../../supabase/functions/scribe/util.ts";
import {
  ENGLISH_LABELS, isEmptyNote, missingMedicines, normaliseClinicianNote, normaliseLabels,
  normalisePatientSummary, summaryToText, translationWarnings, untranslatedItems, buildNoteUserPrompt, buildLocaliseUserPrompt,
  NOTE_SYSTEM_PROMPT, LOCALISE_SYSTEM_PROMPT, flattenForTranslation, lineProblem, rebuildFromTranslation,
  reconcileSummaryWithPlan, groundingWarnings, translationCheckWarnings, buildTranslationCheckPrompt, hasForeignScript, hasWrongScript,
} from "../../supabase/functions/scribe/prompts.ts";
import { MEDICINE_KEYTERMS } from "../../supabase/functions/scribe/keyterms.ts";
import { CONSENT_ENGLISH, CONSENT_VERSION, consentToSpeech, flattenConsent, normaliseConsent, rebuildConsent } from "../../supabase/functions/scribe/consent.ts";
import { checkFixture, FIXTURES } from "../../supabase/functions/scribe/fixtures.ts";
import { getLanguage, isLanguageCode, isSpokenLanguage, LANGUAGES } from "../../supabase/functions/scribe/languages.ts";

// ---- extractJson: models do not always return clean JSON -------------------

test("extractJson: plain JSON", () => {
  assert.deepEqual(extractJson('{"a": 1}'), { a: 1 });
});

test("extractJson: JSON inside a code fence with chatter around it", () => {
  assert.deepEqual(extractJson('Here is the note:\n```json\n{"a": {"b": [1, 2]}}\n```\nHope this helps.'), { a: { b: [1, 2] } });
});

test("extractJson: ignores a <think> block and text after the object", () => {
  assert.deepEqual(extractJson('<think>{"draft": true}</think> Sure. {"a": "x"} Done.'), { a: "x" });
});

test("extractJson: braces inside strings do not confuse it", () => {
  assert.deepEqual(extractJson('note: {"a": "use } carefully {", "b": "quote \\" here"} end'), { a: "use } carefully {", b: 'quote " here' });
});

test("extractJson: Indian-language text survives", () => {
  assert.deepEqual(extractJson('{"सलाह": "दिन में 3 बार"}'), { "सलाह": "दिन में 3 बार" });
});

test("extractJson: throws when there is no JSON, or it is cut off", () => {
  assert.throws(() => extractJson("I could not write the note."));
  assert.throws(() => extractJson('{"a": {"b": 1}'));
});

// ---- small helpers ------------------------------------------------------------

test("timingSafeEqual", () => {
  assert.equal(timingSafeEqual("ABCD-1234", "ABCD-1234"), true);
  assert.equal(timingSafeEqual("ABCD-1234", "ABCD-1235"), false);
  assert.equal(timingSafeEqual("ABCD", "ABCD-1234"), false);
  assert.equal(timingSafeEqual("", ""), true);
});

test("base64 round trip, including a data: prefix", () => {
  const bytes = Uint8Array.from({ length: 70000 }, (_, i) => (i * 31) % 256);
  const b64 = bytesToBase64(bytes);
  assert.deepEqual(base64ToBytes(b64), bytes);
  assert.deepEqual(base64ToBytes("data:audio/wav;base64," + b64), bytes);
});

test("WAV build and parse round trip", () => {
  const pcm = Uint8Array.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const wav = buildWav(pcm, 16000);
  const parsed = parseWav(wav);
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.deepEqual(Array.from(parsed.pcm), Array.from(pcm));
  assert.throws(() => parseWav(new Uint8Array(100)));
});

test("asStringList strips list markers but keeps real numbers", () => {
  assert.deepEqual(asStringList(["- Drink water", "1. Rest", "2) Walk daily", "• Eat less salt"]), ["Drink water", "Rest", "Walk daily", "Eat less salt"]);
  assert.deepEqual(asStringList(["2.5 ml syrup at night", "3 days rest", "500 mg twice"]), ["2.5 ml syrup at night", "3 days rest", "500 mg twice"]);
  assert.deepEqual(asStringList("one\ntwo\n\n"), ["one", "two"]);
  assert.deepEqual(asStringList(null), []);
  assert.deepEqual(asStringList(["", "  ", "x"]), ["x"]);
});

test("splitForSpeech keeps every piece under the limit and loses nothing", () => {
  const sentence = "यह एक लंबा वाक्य है जो बार बार दोहराया जाता है। ";
  const text = sentence.repeat(120).trim();
  const parts = splitForSpeech(text, 2000);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 2000, `piece of ${p.length}`);
  assert.equal(parts.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " "));
  assert.deepEqual(splitForSpeech("short text"), ["short text"]);
});

// ---- note and summary shapes --------------------------------------------------

test("normaliseClinicianNote fills every field even from an empty reply", () => {
  const note = normaliseClinicianNote(null);
  assert.equal(note.chief_complaint, "");
  assert.deepEqual(note.plan.medications, []);
  assert.deepEqual(note.needs_review, []);
  assert.equal(isEmptyNote(note), true);
});

test("normaliseClinicianNote keeps good data and repairs odd shapes", () => {
  const note = normaliseClinicianNote({
    chief_complaint: "  Fever for 3 days ",
    assessment: ["Throat infection", "Diabetes"],
    plan: {
      medications: [
        { name: "Azithromycin", dose: "500 mg", frequency: "once a day", duration: "3 days", instructions: null },
        "Paracetamol 650",
        {},
        null,
      ],
      advice: "Warm water gargles\nAvoid cold water",
      follow_up: 14,
    },
    needs_review: ["- Dose of paracetamol [?]"],
    unknown_field: "ignored",
  });
  assert.equal(note.chief_complaint, "Fever for 3 days");
  assert.equal(note.assessment, "Throat infection; Diabetes");
  assert.equal(note.plan.medications.length, 2);
  assert.equal(note.plan.medications[1].name, "Paracetamol 650");
  assert.deepEqual(note.plan.advice, ["Warm water gargles", "Avoid cold water"]);
  assert.equal(note.plan.follow_up, "14");
  assert.deepEqual(note.needs_review, ["Dose of paracetamol [?]"]);
  assert.equal(isEmptyNote(note), false);
  assert.equal("unknown_field" in note, false);
});

test("normalisePatientSummary", () => {
  const s = normalisePatientSummary({ summary: "You have a throat infection.", medicines: [{ name: "Azithromycin 500 mg", how_to_take: "once a day" }, { purpose: "nothing useful" }], do: ["Rest"], follow_up: null });
  assert.equal(s.medicines.length, 1);
  assert.equal(s.medicines[0].duration, "");
  assert.deepEqual(s.tests, []);
  assert.equal(s.follow_up, "");
});

test("normaliseLabels falls back to English for anything missing", () => {
  const labels = normaliseLabels({ title: "आपकी विज़िट का सार", medicines: "" });
  assert.equal(labels.title, "आपकी विज़िट का सार");
  assert.equal(labels.medicines, ENGLISH_LABELS.medicines);
  assert.equal(Object.keys(labels).length, Object.keys(ENGLISH_LABELS).length);
});

// ---- translation safety checks ---------------------------------------------------

const english = normalisePatientSummary({
  summary: "You have a throat infection with fever for 3 days.",
  medicines: [
    { name: "Azithromycin 500 mg", how_to_take: "once a day", duration: "3 days", purpose: "infection" },
    { name: "Paracetamol 650 mg", how_to_take: "3 times a day after food", duration: "", purpose: "fever" },
  ],
  do: ["Gargle with warm water"],
  avoid: ["Cold water"],
  warning_signs: ["Difficulty breathing"],
  follow_up: "",
});

test("translationWarnings: a faithful translation raises nothing", () => {
  const hindi = normalisePatientSummary({
    summary: "आपको 3 दिनों से गले में इन्फेक्शन और बुखार है।",
    medicines: [
      { name: "Azithromycin 500 mg", how_to_take: "दिन में एक बार", duration: "3 दिन", purpose: "इन्फेक्शन" },
      { name: "Paracetamol 650 mg", how_to_take: "दिन में 3 बार, खाने के बाद", duration: "", purpose: "बुखार" },
    ],
    do: ["गुनगुने पानी से गरारे करें"],
    avoid: ["ठंडा पानी"],
    warning_signs: ["साँस लेने में तकलीफ़"],
    follow_up: "",
  });
  assert.deepEqual(translationWarnings(english, hindi), []);
});

test("translationWarnings: catches a dropped medicine, a dropped item and a changed number", () => {
  const bad = normalisePatientSummary({
    summary: "आपको 3 दिनों से गले में इन्फेक्शन है।",
    medicines: [{ name: "Azithromycin 500 mg", how_to_take: "दिन में एक बार", duration: "5 दिन", purpose: "" }],
    do: ["गरारे करें"],
    avoid: [],
    warning_signs: ["साँस लेने में तकलीफ़"],
    follow_up: "",
  });
  const warnings = translationWarnings(english, bad);
  assert.ok(warnings.some((w) => w.includes("Paracetamol 650 mg")), "missing medicine");
  assert.ok(warnings.some((w) => w.includes('"medicines"')), "medicine count");
  assert.ok(warnings.some((w) => w.includes('"avoid"')), "avoid count");
  assert.ok(warnings.some((w) => w.includes("650")), "lost number");
  assert.deepEqual(missingMedicines(english, bad), ["Paracetamol 650 mg"]);
});

test("translationWarnings: medicine names marked [?] are still matched", () => {
  const en = normalisePatientSummary({ summary: "x", medicines: [{ name: "Pantoprazole [?] 40 mg", how_to_take: "before food" }] });
  const local = normalisePatientSummary({ summary: "எக்ஸ்", medicines: [{ name: "Pantoprazole 40 mg", how_to_take: "சாப்பாட்டுக்கு முன்" }] });
  assert.deepEqual(missingMedicines(en, local), []);
});

test("untranslatedItems: finds values left in English, ignores medicine names and abbreviations", () => {
  const en = normalisePatientSummary({
    summary: "You have a throat infection.",
    medicines: [{ name: "Azithromycin 500 mg", how_to_take: "once a day", duration: "3 days", purpose: "infection" }],
    tests: ["ECG", "Kidney function test"],
    do: ["Rest"],
  });
  const hi = normalisePatientSummary({
    summary: "आपको गले का इन्फेक्शन है।",
    medicines: [{ name: "Azithromycin 500 mg", how_to_take: "दिन में एक बार", duration: "3 days", purpose: "इन्फेक्शन" }],
    tests: ["ECG", "Kidney function test"],
    do: ["आराम करें"],
  });
  assert.deepEqual(untranslatedItems(en, hi), ["3 days", "Kidney function test"]);
  assert.deepEqual(untranslatedItems(en, normalisePatientSummary({ ...hi, medicines: [{ ...hi.medicines[0], duration: "3 दिन" }], tests: ["ECG", "किडनी की जाँच"] })), []);
});

test("the translation prompt handles the patient's sex and forbids slash forms", () => {
  const withSex = buildLocaliseUserPrompt(english, getLanguage("hi-IN"), { patientSex: "Female" });
  assert.ok(withSex.includes("Patient's sex: Female."));
  assert.ok(buildLocaliseUserPrompt(english, getLanguage("hi-IN")).includes("Patient's sex: not given."));
  assert.ok(withSex.includes("Medicine names that stay in English letters: Azithromycin 500 mg; Paracetamol 650 mg."));
  assert.match(LOCALISE_SYSTEM_PROMPT, /does not depend on the patient's gender/);
  assert.match(LOCALISE_SYSTEM_PROMPT, /Never write both forms with a slash/);
});

test("flattenForTranslation lists every line except medicine names", () => {
  const flat = flattenForTranslation(english);
  assert.equal(flat.summary, english.summary);
  assert.equal(flat.medicine1_how_to_take, "once a day");
  assert.equal(flat.medicine1_duration, "3 days");
  assert.equal(flat.medicine2_purpose, "fever");
  assert.equal("medicine2_duration" in flat, false, "empty values are not sent");
  assert.equal(flat.do1, "Gargle with warm water");
  assert.equal(flat.warning_signs1, "Difficulty breathing");
  assert.ok(!Object.keys(flat).some((k) => k.startsWith("label")), "headings are translated separately");
  assert.equal("follow_up" in flat, false);
  assert.ok(!Object.values(flat).some((v) => v.includes("Azithromycin")), "medicine names never go to the translator");
});

test("rebuildFromTranslation restores the shape and can never change a medicine name", () => {
  const flat = flattenForTranslation(english);
  const lines = Object.fromEntries(Object.entries(flat).map(([k, v]) => [k, "अनु:" + v]));
  lines.medicine1_name = "गलत नाम"; // a model inventing a name line must be ignored
  const summary = rebuildFromTranslation(english, lines);
  assert.equal(summary.medicines[0].name, "Azithromycin 500 mg");
  assert.equal(summary.medicines[1].name, "Paracetamol 650 mg");
  assert.equal(summary.medicines[0].duration, "अनु:3 days");
  assert.equal(summary.medicines[1].duration, "", "a field that was empty stays empty");
  assert.equal(summary.do[0], "अनु:Gargle with warm water");
  assert.equal(summary.follow_up, "");
  assert.deepEqual(translationWarnings(english, summary), []);
});

test("rebuildFromTranslation falls back to English for a missing line, which the checks then report", () => {
  const lines = { ...flattenForTranslation(english) };
  for (const k of Object.keys(lines)) lines[k] = "अनुवाद " + (lines[k].match(/\d+/g) ?? []).join(" ");
  delete lines.medicine1_duration;
  const summary = rebuildFromTranslation(english, lines);
  assert.equal(summary.medicines[0].duration, "3 days");
  assert.deepEqual(untranslatedItems(english, summary), ["3 days"]);
});

test("lineProblem: missing, untranslated, changed numbers, fine", () => {
  assert.equal(lineProblem("3 days", undefined), "missing");
  assert.equal(lineProblem("3 days", "  "), "missing");
  assert.equal(lineProblem("3 days", "3 Days"), "untranslated");
  assert.equal(lineProblem("3 times a day after food", "खाने के बाद दिन में तीन बार"), "numbers");
  assert.equal(lineProblem("Take 2.5 ml at night", "रात को 25 ml लें"), "numbers");
  assert.equal(lineProblem("3 days", "3 दिन"), null);
  assert.equal(lineProblem("once a day", "दिन में 1 बार"), null, "an extra digit in the translation is fine");
  assert.equal(lineProblem("ECG", "ECG"), null, "abbreviations may stay as they are");
});

const planNote = () => normaliseClinicianNote({
  chief_complaint: "Fever",
  plan: {
    medications: [
      { name: "Azithromycin", dose: "500 mg", frequency: "once a day", duration: "3 days", instructions: "" },
      { name: "Paracetamol", dose: "650 mg", frequency: "3 times a day", duration: "", instructions: "after food" },
    ],
  },
});

test("reconcileSummaryWithPlan: a medicine the model left out of the handout is added", () => {
  const summary = normalisePatientSummary({ summary: "x", medicines: [{ name: "Azithromycin 500 mg", how_to_take: "once a day", duration: "3 days" }] });
  const fixed = reconcileSummaryWithPlan(planNote(), summary);
  assert.equal(fixed.medicines.length, 2);
  assert.deepEqual(fixed.medicines[1], { name: "Paracetamol 650 mg", how_to_take: "3 times a day, after food", duration: "", purpose: "" });
});

test("reconcileSummaryWithPlan: blank instructions and a missing strength are filled from the plan", () => {
  const summary = normalisePatientSummary({ summary: "x", medicines: [{ name: "azithromycin", purpose: "infection" }, { name: "Paracetamol 650", how_to_take: "when you have fever" }] });
  const fixed = reconcileSummaryWithPlan(planNote(), summary);
  assert.deepEqual(fixed.medicines[0], { name: "azithromycin 500 mg", how_to_take: "once a day", duration: "3 days", purpose: "infection" });
  assert.equal(fixed.medicines[1].name, "Paracetamol 650", "a strength already shown is not repeated");
  assert.equal(fixed.medicines[1].how_to_take, "when you have fever", "what the model wrote is kept");
  assert.equal(summary.medicines[0].name, "azithromycin", "the input is not modified");
});

test("groundingWarnings: medicines and doses must be in the transcript as written", () => {
  const transcript = "मैं azithromycin 500 mg लिख रहा हूँ, दिन में 1 बार। बुखार के लिए paracetamol 650, दिन में 3 बार।";
  assert.deepEqual(groundingWarnings(planNote(), transcript), []);
  const invented = normaliseClinicianNote({ plan: { medications: [{ name: "Amoxicillin", dose: "250 mg" }, { name: "Paracetamol [?]", dose: "650" }] } });
  const warnings = groundingWarnings(invented, transcript);
  assert.equal(warnings.length, 2);
  assert.ok(warnings[0].includes('"Amoxicillin" does not appear'));
  assert.ok(warnings[1].includes('"250 mg"'));
});

test("normaliseClinicianNote does not repeat the dose inside the medicine name", () => {
  const note = normaliseClinicianNote({ plan: { medications: [{ name: "Pantoprazole 40 mg", dose: "40 mg", frequency: "before food", instructions: "Before food" }] } });
  assert.equal(note.plan.medications[0].name, "Pantoprazole");
  assert.equal(note.plan.medications[0].instructions, "", "instructions that only repeat the frequency are dropped");
});

test("translationCheckWarnings: reads the checker's reply and ignores anything malformed", () => {
  const source = { avoid1: "Cold water", do1: "Rest" };
  const reply = { problems: [{ key: "avoid1", issue: "says to drink cold water" }, { key: "nope", issue: "unknown line" }, { key: "do1" }, "junk", { key: "avoid1", issue: "says to drink cold water" }] };
  assert.deepEqual(translationCheckWarnings(reply, source), ['"Cold water" may be mistranslated: says to drink cold water']);
  assert.deepEqual(translationCheckWarnings({ problems: [] }, source), []);
  assert.deepEqual(translationCheckWarnings(null, source), []);
  assert.deepEqual(translationCheckWarnings({ problems: "none" }, source), []);
  const prompt = buildTranslationCheckPrompt(source, { avoid1: "ঠান্ডা জল" }, getLanguage("bn-IN"));
  assert.ok(prompt.includes("Bengali") && prompt.includes('"en": "Cold water"') && prompt.includes('"tr": "ঠান্ডা জল"') && prompt.includes('"tr": ""'));
});

test("a foreign word slipped into a translation is caught", () => {
  assert.equal(hasForeignScript("গলার感染"), true); // seen in testing: Chinese inside Bengali
  assert.equal(hasForeignScript("боль в горле"), true);
  for (const fine of ["গলার সংক্রমণের জন্য", "दिन में 3 बार", "காலை உணவுக்கு முன்", "اردو میں", "ᱥᱟᱱᱛᱟᱲᱤ", "Azithromycin 500 mg, ½ tablet — once"]) {
    assert.equal(hasForeignScript(fine), false, fine);
  }
  assert.equal(lineProblem("For the throat infection", "গলার感染"), "script");
  const local = normalisePatientSummary({ summary: "আপনার গলার感染 হয়েছে।" });
  assert.ok(translationWarnings(normalisePatientSummary({ summary: "You have a throat infection." }), local).some((w) => w.includes("unrelated script")));
});

test("a word from another Indian language's script is caught", () => {
  assert.equal(hasWrongScript("হ্যাঁ, আমি ਸਹਿਮਤ", "bn-IN"), true); // seen in testing: Punjabi inside Bengali
  assert.equal(lineProblem("Yes, I agree", "হ্যাঁ, আমি ਸਹਿਮਤ", "bn-IN"), "script");
  assert.equal(hasWrongScript("हाँ, मैं सहमत हूँ", "ta-IN"), true);
  const fine = [
    ["hi-IN", "Azithromycin 500 mg दिन में 1 बार, 3 दिन तक।"], ["bn-IN", "হ্যাঁ, আমি সম্মত। 3 দিন।"], ["as-IN", "হয়, মই সন্মত"],
    ["ta-IN", "ஆம், நான் ஒப்புக்கொள்கிறேன்"], ["te-IN", "అవును"], ["kn-IN", "ಹೌದು"], ["ml-IN", "അതെ"], ["gu-IN", "હા, હું સંમત છું."],
    ["pa-IN", "ਹਾਂ, ਮੈਂ ਸਹਿਮਤ ਹਾਂ"], ["od-IN", "ହଁ, ମୁଁ ରାଜି ଅଛି।"], ["ur-IN", "جی ہاں، میں متفق ہوں"], ["ks-IN", "आ, बु छुस रज़ामंद"],
    ["ks-IN", "آ، بہٕ چھُس"], ["sat-IN", "ᱦᱮᱸ"], ["mni-IN", "ꯍꯣꯏ"], ["mr-IN", "होय, मी सहमत आहे"],
  ];
  for (const [lang, text] of fine) assert.equal(hasWrongScript(text, lang), false, `${lang}: ${text}`);
  assert.equal(hasWrongScript("anything at all ਸਹਿਮਤ"), false, "without a language only non-Indian scripts are checked");
});

test("medicine key terms fit the speech service limits", () => {
  assert.ok(MEDICINE_KEYTERMS.length > 0 && MEDICINE_KEYTERMS.length <= 50);
  assert.equal(new Set(MEDICINE_KEYTERMS.map((t) => t.toLowerCase())).size, MEDICINE_KEYTERMS.length);
  for (const t of MEDICINE_KEYTERMS) assert.ok(t.length > 0 && t.length <= 64);
});

test("summaryToText lists medicines and sections in order", () => {
  const text = summaryToText(english, ENGLISH_LABELS);
  assert.ok(text.startsWith("You have a throat infection"));
  assert.ok(text.includes("1. Azithromycin 500 mg. once a day. 3 days. infection"));
  assert.ok(text.includes("See the doctor at once if this happens:\n- Difficulty breathing"));
  assert.ok(!text.includes("When to come back"), "empty follow-up is omitted");
});

test("prompts carry the transcript, the context and the safety rules", () => {
  const prompt = buildNoteUserPrompt({ transcript: "Doctor: hello", patientAge: "45", patientSex: "F", spokenLanguage: "Hindi" });
  assert.ok(prompt.includes("Doctor: hello") && prompt.includes("Patient age: 45") && prompt.includes("Hindi"));
  assert.ok(!buildNoteUserPrompt({ transcript: "x" }).includes("Context entered"));
  assert.match(NOTE_SYSTEM_PROMPT, /Never invent/);
  assert.match(NOTE_SYSTEM_PROMPT, /needs_review/);
  const loc = buildLocaliseUserPrompt(english, getLanguage("ta-IN"));
  assert.ok(loc.includes("Tamil") && loc.includes("Azithromycin 500 mg") && loc.includes("warning_signs1"));
  assert.match(NOTE_SYSTEM_PROMPT, /leave assessment empty/);
  assert.match(NOTE_SYSTEM_PROMPT, /restart, continue, increase, reduce or stop/);
});

// ---- consent wording ---------------------------------------------------------------

test("English consent text says the things a patient must be told", () => {
  const text = consentToSpeech(CONSENT_ENGLISH).toLowerCase();
  for (const must of ["recorded", "ai", "does not keep the audio", "you can say no", "stop the recording", "deleted"]) {
    assert.ok(text.includes(must), `consent text should mention "${must}"`);
  }
  assert.match(CONSENT_VERSION, /^\d{4}-\d{2}-v\d+$/);
});

test("normaliseConsent rejects a translation that dropped a point or a button", () => {
  assert.deepEqual(normaliseConsent(CONSENT_ENGLISH), CONSENT_ENGLISH);
  assert.equal(normaliseConsent({ ...CONSENT_ENGLISH, points: CONSENT_ENGLISH.points.slice(1) }), null);
  assert.equal(normaliseConsent({ ...CONSENT_ENGLISH, decline: "" }), null);
  assert.equal(normaliseConsent("not an object"), null);
});

test("consent flattens to lines and rebuilds only when every line is present", () => {
  const lines = flattenConsent(CONSENT_ENGLISH);
  assert.deepEqual(Object.keys(lines), ["title", "intro", "point1", "point2", "point3", "point4", "point5", "point6", "question", "agree", "decline"]);
  assert.deepEqual(rebuildConsent(lines), CONSENT_ENGLISH);
  const { point4: _dropped, ...partial } = lines;
  assert.equal(rebuildConsent(partial), null);
  assert.equal(rebuildConsent({ ...lines, agree: "" }), null);
  // An "echo" of the English must be detectable line by line.
  assert.ok(Object.entries(lines).every(([k, text]) => lineProblem(text, lines[k]) === "untranslated"));
});

// ---- languages ------------------------------------------------------------------------

test("all 22 scheduled languages plus English are present, with unique codes", () => {
  assert.equal(LANGUAGES.length, 23);
  assert.equal(new Set(LANGUAGES.map((l) => l.code)).size, 23);
  for (const l of LANGUAGES) {
    assert.match(l.code, /^[a-z]{2,3}-IN$/);
    assert.ok(l.name && l.native);
  }
  for (const code of ["hi-IN", "bn-IN", "ta-IN", "te-IN", "mr-IN", "gu-IN", "kn-IN", "ml-IN", "pa-IN", "od-IN", "as-IN", "ur-IN",
    "ne-IN", "kok-IN", "ks-IN", "sd-IN", "sa-IN", "sat-IN", "mni-IN", "brx-IN", "mai-IN", "doi-IN", "en-IN"]) {
    assert.ok(isLanguageCode(code), code);
  }
  assert.equal(isLanguageCode("fr-FR"), false);
  assert.equal(isLanguageCode("unknown"), false);
  assert.equal(isSpokenLanguage("unknown"), true);
  assert.equal(getLanguage("ur-IN").rtl, true);
});

// ---- self-test scripts ------------------------------------------------------------------

test("self-test scripts are well formed", () => {
  for (const [code, f] of Object.entries(FIXTURES)) {
    assert.equal(f.language, code);
    assert.ok(isLanguageCode(code));
    assert.ok(f.turns.length >= 4);
    assert.ok(f.turns.some((t) => t.speaker === "doctor") && f.turns.some((t) => t.speaker === "patient"));
    for (const t of f.turns) assert.ok(t.text.length > 0 && t.text.length < 2400, "each turn fits one text-to-speech request");
    assert.ok(f.expect.length >= 8);
  }
});

test("checkFixture passes a correct note and fails an empty one", () => {
  const f = FIXTURES["hi-IN"];
  const good = {
    note: "Fever for 3 days with sore throat and cough. Takes metformin. Azithromycin 500 mg once a day, paracetamol 650 mg. Warm water gargles, avoid cold water. Return if breathing difficulty.",
  };
  assert.ok(checkFixture(f, good).every((c) => c.pass));
  const empty = checkFixture(f, {});
  assert.ok(empty.every((c) => !c.pass));
  assert.equal(empty.length, f.expect.length);
});
