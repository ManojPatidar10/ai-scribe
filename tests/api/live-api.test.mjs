// Smoke test against a running backend (the real one, or the mock).
//
//   SCRIBE_API_BASE=https://<project>.supabase.co/functions/v1/scribe \
//   SCRIBE_ACCESS_CODE=XXXX-XXXX-XXXX  npm run test:api
//
// It creates one consultation named "API smoke test", sends two seconds of a test
// tone as audio (which costs a fraction of a rupee on the real speech service),
// and deletes the consultation again. It does not call the language model.

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeWav } from "../../public/js/lib/audio.js";

const BASE = process.env.SCRIBE_API_BASE;
const CODE = process.env.SCRIBE_ACCESS_CODE;
const skip = !BASE || !CODE ? "set SCRIBE_API_BASE and SCRIBE_ACCESS_CODE to run" : false;

async function call(method, path, { json, raw, code = CODE } = {}) {
  const headers = { "x-access-code": code };
  let body;
  if (raw) { headers["content-type"] = "audio/wav"; body = raw; }
  else if (json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(json); }
  const res = await fetch(BASE + path, { method, headers, body });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function toneWav(seconds = 2) {
  const samples = new Int16Array(16000 * seconds);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * 0.3 * 32767);
  return encodeWav(samples);
}

test("backend smoke test", { skip }, async (t) => {
  let id;

  await t.test("health check answers without a code", async () => {
    const r = await call("GET", "/health", { code: "" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  });

  await t.test("a wrong access code is refused", async () => {
    assert.equal((await call("POST", "/login", { json: {}, code: "WRONG-CODE-0000" })).status, 401);
    assert.equal((await call("GET", "/encounters", { code: "" })).status, 401);
  });

  await t.test("the right access code is accepted", async () => {
    assert.equal((await call("POST", "/login", { json: {} })).status, 200);
  });

  await t.test("consent wording is available in Hindi and English", async () => {
    for (const lang of ["hi-IN", "en-IN"]) {
      const r = await call("GET", `/consent?lang=${lang}`);
      assert.equal(r.status, 200);
      assert.equal(r.body.content.points.length, r.body.english.points.length);
      assert.ok(r.body.content.agree && r.body.content.decline);
    }
  });

  await t.test("no consultation can be created without consent", async () => {
    const r = await call("POST", "/encounters", { json: { patient_label: "API smoke test", consent: { given: false, method: "patient_tapped", language: "hi-IN" } } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "consent_required");
  });

  await t.test("a consultation is created once consent is given", async () => {
    const r = await call("POST", "/encounters", {
      json: { patient_label: "API smoke test", clinician_name: "Test", spoken_language: "unknown", summary_language: "hi-IN", consent: { given: true, method: "verbal_confirmed_by_clinician", language: "hi-IN" } },
    });
    assert.equal(r.status, 201);
    id = r.body.encounter.id;
    assert.equal(r.body.encounter.status, "consented");
    assert.ok(r.body.encounter.consent_at);
  });

  await t.test("a WAV chunk is accepted for transcription", async () => {
    const r = await call("POST", `/encounters/${id}/transcribe?seq=0&start=0&dur=2&lang=unknown`, { raw: toneWav(2) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.seq, 0);
    assert.equal(typeof r.body.text, "string");
  });

  await t.test("an empty chunk is rejected", async () => {
    assert.equal((await call("POST", `/encounters/${id}/transcribe?seq=1`, { raw: new Uint8Array(100) })).status, 400);
  });

  await t.test("the consultation can be read back", async () => {
    const r = await call("GET", `/encounters/${id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.encounter.patient_label, "API smoke test");
    assert.ok(Array.isArray(r.body.segments));
  });

  await t.test("deleting removes it", async () => {
    assert.equal((await call("DELETE", `/encounters/${id}?reason=api_smoke_test`)).status, 200);
    assert.equal((await call("GET", `/encounters/${id}`)).status, 404);
  });
});
