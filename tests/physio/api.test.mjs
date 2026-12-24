// Feature and security tests for the physio backend, against any deployment.
//
//   cd tests && npm run test:physio-api                      # starts the mock itself
//   PHYSIO_API_BASE=https://<project>.supabase.co/functions/v1/physio \
//   PHYSIO_SELFTEST_TOKEN=...  npm run test:physio-api        # a real deployment
//
// It creates two test clinics through /admin/test-account (A and B), sends
// `x-fake-ai: 1` so nothing paid is called, and deletes its test clinics at the end.
// Every assertion message states what docs/physio/SPEC.md requires, so a failure reads
// as a bug report.
//
// Sign-ins are rationed: the backend signs every user in from one IP address and
// Supabase Auth allows about 30 sign-ups plus sign-ins per five minutes from it. The
// suite makes at most 12 (two test accounts, two sign-ins, one bad sign-in, two
// refreshes and, only with PHYSIO_INVITE_CODE, three sign-ups) and shares tokens.
//
// Options (environment):
//   PHYSIO_API_BASE        backend to test; unset starts the mock on port 4720
//   PHYSIO_SELFTEST_TOKEN  admin token outside GitHub Actions (inside, GitHub's identity token is used)
//   PHYSIO_INVITE_CODE     run the sign-up cases (they create real, non-test clinics; leave unset on production)
//   PHYSIO_REAL_AI=1       one extra flow with the real writing model (costs money)
//   PHYSIO_RESULTS_FILE    write a JSON summary of the run here

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import {
  adminAuthHeaders, AuthRateLimitError, cleanup, clinicToday, createClient, createSignedInAccount, createTestAccount, DATE_RE, isLocalBase, login, MOCK_INVITE_CODE,
  MOCK_PORT, MOCK_SELFTEST_TOKEN, randomTag, sleep, tinyWebm, today, toneWav, totp, UUID_RE,
} from "./lib.mjs";

const AUTH_BUDGET = 30;
const MISSING_ID = "00000000-0000-4000-8000-000000000000";

let mock = null;
let BASE = process.env.PHYSIO_API_BASE?.replace(/\/+$/, "") ?? "";
// Known before the mock starts, so that test options (skip) can depend on it.
const WILL_BE_LOCAL = !BASE || isLocalBase(BASE);
let LOCAL = WILL_BE_LOCAL;
let INVITE = process.env.PHYSIO_INVITE_CODE || (WILL_BE_LOCAL ? MOCK_INVITE_CODE : "");
const REAL_AI = process.env.PHYSIO_REAL_AI === "1";
const authCalls = [];
const results = { base: "", auth_calls: 0, auth_call_list: [], started_at: new Date().toISOString() };

/**
 * Counts the requests that reach Supabase Auth: every sign-up, sign-in and refresh that
 * succeeded, plus a wrong password, a duplicate email and a bad refresh token (refusals
 * the backend makes before calling Supabase Auth, such as a short password, do not count).
 */
function countAuth(r) {
  const m = /^\/auth\/(signup|login|refresh)$/.exec(r.path);
  if (!m) return;
  const reached = r.status === 200 || r.status === 429 || (m[1] === "login" && r.status === 401 && r.body?.error === "bad_login") || (m[1] === "signup" && r.status === 409) || (m[1] === "refresh" && r.status === 401);
  if (reached) authCalls.push(`${r.method} ${r.path} -> ${r.status}`);
}

// Shared state: the suite is one story, told in order.
const A = {}; // clinic A: { client, practitioner, session, account }
const B = {};
const ids = {};
let anon; // a client with no token

before(async () => {
  if (!BASE) {
    const { startMock } = await import("./mock-backend.mjs");
    try {
      mock = await startMock({ port: MOCK_PORT, staticDir: false, failDelayMs: 20, authLimit: { max: 30, windowSeconds: 300 } });
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
      mock = await startMock({ port: 0, staticDir: false, failDelayMs: 20, authLimit: { max: 30, windowSeconds: 300 } });
    }
    BASE = mock.apiBase;
    process.env.PHYSIO_SELFTEST_TOKEN ||= MOCK_SELFTEST_TOKEN;
  }
  LOCAL = isLocalBase(BASE);
  if (LOCAL && !INVITE) INVITE = MOCK_INVITE_CODE;
  results.base = BASE;
  anon = createClient({ base: BASE, onResult: countAuth });

  // Two test clinics, each signed in once. Their tokens are used for the whole run.
  for (const [who, label] of [[A, "A"], [B, "B"]]) {
    const account = await createTestAccount(BASE);
    authCalls.push(`POST /admin/test-account (clinic ${label})`);
    const signedIn = await login(BASE, account.email, account.password);
    authCalls.push(`POST /auth/login (clinic ${label})`);
    Object.assign(who, { account, session: signedIn.session, practitioner: signedIn.practitioner, client: createClient({ base: BASE, token: signedIn.session.access_token, fake: true, onResult: countAuth }) });
  }
});

after(async () => {
  try {
    if (A.account || B.account) {
      // Only this run's clinics are young; 0 minutes would also remove a parallel run's clinics.
      const { deleted_clinics } = await cleanup(BASE, { olderThanMinutes: 0 });
      console.log(`# test cleanup: ${deleted_clinics} test clinics deleted`);
    }
  } catch (err) {
    console.log(`# test cleanup failed: ${err.message}`);
  } finally {
    results.auth_calls = authCalls.length;
    results.auth_call_list = authCalls;
    results.finished_at = new Date().toISOString();
    if (process.env.PHYSIO_RESULTS_FILE) await writeFile(process.env.PHYSIO_RESULTS_FILE, JSON.stringify(results, null, 2)).catch(() => {});
    if (mock) await mock.close();
  }
});

// ---------------------------------------------------------------- assertion helpers

const show = (r) => (r.status === 0 ? `no answer (${r.failure}: ${r.text})` : `${r.status} ${JSON.stringify(r.body ?? r.text).slice(0, 400)}`);

/** The answer must have this status; `rule` says what the contract requires. A 429 on a sign-in is reported as the auth rate limit. */
function expectStatus(r, status, rule) {
  if (r.status === 429 && /\/auth\/|\/admin\/test-account/.test(r.path)) throw new AuthRateLimitError(`${r.method} ${r.path}`, r);
  const allowed = Array.isArray(status) ? status : [status];
  assert.ok(allowed.includes(r.status), `${rule}\n  Expected ${allowed.join(" or ")} from ${r.method} ${r.path}, got ${show(r)}`);
  return r.body;
}

/** The answer must be an error with this status and code, in the contract's `{ error, message }` shape. */
function expectError(r, status, code, rule) {
  const body = expectStatus(r, status, rule);
  assert.ok(body && typeof body === "object", `${rule}\n  Errors must be JSON { error, message }; ${r.method} ${r.path} answered ${show(r)}`);
  if (code) assert.equal(body.error, code, `${rule}\n  Expected error code "${code}" from ${r.method} ${r.path}, got ${show(r)}`);
  assert.equal(typeof body.error, "string", `Errors must be { error: "<code>", message }. ${r.method} ${r.path} answered ${show(r)}`);
  assert.ok(typeof body.message === "string" && body.message.length > 0, `Errors must carry a message a user can read. ${r.method} ${r.path} answered ${show(r)}`);
  return body;
}

const expectOk = (r, rule) => expectStatus(r, 200, rule);
const expectNotFound = (r, rule) => expectError(r, 404, "not_found", `${rule} (a record of another clinic, or one that does not exist, answers 404 not_found, never 403)`);

const TYPES = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  uuid: (v) => typeof v === "string" && UUID_RE.test(v),
  date: (v) => typeof v === "string" && DATE_RE.test(v),
  "string|null": (v) => v === null || typeof v === "string",
  "number|null": (v) => v === null || (typeof v === "number" && Number.isFinite(v)),
  "object|null": (v) => v === null || (v !== null && typeof v === "object" && !Array.isArray(v)),
  "date|null": (v) => v === null || (typeof v === "string" && DATE_RE.test(v)),
  any: () => true,
};

/** Every key the contract lists for `what` is present with the right type. With `exact`, no other key either. */
function expectShape(value, spec, what, { exact = false } = {}) {
  assert.ok(TYPES.object(value), `${what} must be an object; got ${JSON.stringify(value)?.slice(0, 200)}`);
  for (const [key, type] of Object.entries(spec)) {
    assert.ok(key in value, `${what} must have the key "${key}" (SPEC section 4). Keys present: ${Object.keys(value).join(", ")}`);
    assert.ok(TYPES[type](value[key]), `${what}.${key} must be ${type}; got ${JSON.stringify(value[key])?.slice(0, 200)}`);
  }
  if (exact) {
    const extra = Object.keys(value).filter((k) => !(k in spec));
    assert.deepEqual(extra, [], `${what} must have exactly the keys of the contract; extra keys: ${extra.join(", ")}`);
  }
}

const SHAPES = {
  session: { access_token: "string", refresh_token: "string", expires_at: "number" },
  practitioner: { id: "uuid", name: "string", email: "string", role: "string", clinic: "object" },
  format: { id: "string", name: "string", builtin: "boolean", sections: "array" },
  section: { key: "string", heading: "string", guidance: "string" },
  patientListItem: { id: "uuid", name: "string", dob: "date|null", condition: "string|null", sessions_count: "number", last_session_date: "date|null" },
  patient: { id: "uuid", name: "string", dob: "date|null", sex: "string|null", phone: "string|null", email: "string|null", condition: "string|null", memory: "object", share_token: "string|null", archived: "boolean", created_at: "string" },
  memory: { summary: "string", history: "array", social: "array", goals: "array", precautions: "array", progress: "array" },
  patientDetail: { patient: "object", sessions: "array", plan: "object|null", published: "boolean", published_at: "string|null", documents: "array", videos: "array", progress: "array" },
  sessionSummary: { id: "uuid", patient: "object", mode: "string", format_id: "string", format_name: "string", status: "string", session_date: "date", duration_seconds: "number", needs_review_count: "number", visit_summary: "string", created_at: "string" },
  sessionDetailExtra: { practitioner: "object", format: "object", consent: "object|null", segments: "array", note: "object|null", needs_review: "array", assistant: "object|null", llm_provider: "string", stt_provider: "string", signed_at: "string|null" },
  note: { format_id: "string", sections: "array" },
  noteSection: { key: "string", heading: "string", lines: "array" },
  plan: { diagnosis: "string", goals: "array", phases: "array", current_phase: "string", frequency: "string", exit_criteria: "array", exercises: "array", patient_view: "object", needs_review: "array" },
  goal: { id: "string", text: "string", measure: "string", target_weeks: "number|null", status: "string" },
  phase: { id: "string", name: "string", weeks: "string", focus: "string", treatments: "array", progress_when: "array" },
  exercise: { id: "string", name: "string", sets: "number|null", reps: "string", hold_seconds: "number|null", frequency: "string", instructions: "array", cautions: "string", video_id: "string|null" },
  patientView: { headline: "string", what_is_going_on: "string", what_we_are_doing: "array", what_you_do: "array", dos: "array", donts: "array", contact_us_if: "array" },
  assistant: { questions: "array", gaps: "array", goals: "array", at_seq: "number" },
  document: { id: "uuid", type: "string", title: "string", body: "string", created_at: "string" },
  daySummary: { headline: "string", sessions: "array", outstanding: "array" },
  portal: { patient_first_name: "string", clinic_name: "string", practitioner_name: "string", plan: "object|null", exercises: "array", timeline: "array", progress: "array", activities: "object" },
  portalPlan: { headline: "string", what_is_going_on: "string", what_we_are_doing: "array", what_you_do: "array", dos: "array", donts: "array", contact_us_if: "array", goals: "array", phases: "array", current_phase: "string" },
  portalExercise: { id: "string", name: "string", sets: "number|null", reps: "string", hold_seconds: "number|null", frequency: "string", instructions: "array", cautions: "string", videos: "array" },
};

function expectSessionDetail(s, what = "SessionDetail") {
  expectShape(s, { ...SHAPES.sessionSummary, ...SHAPES.sessionDetailExtra }, what);
  expectShape(s.patient, { id: "uuid", name: "string" }, `${what}.patient`);
  expectShape(s.practitioner, { id: "uuid", name: "string" }, `${what}.practitioner`);
  expectShape(s.format, SHAPES.format, `${what}.format`);
  assert.ok(["open", "recording", "recorded", "drafted", "signed"].includes(s.status), `${what}.status must be open|recording|recorded|drafted|signed; got ${s.status}`);
  assert.ok(["live", "dictation"].includes(s.mode), `${what}.mode must be live|dictation; got ${s.mode}`);
  for (const g of s.segments) expectShape(g, { seq: "number", start_ms: "number", dur_ms: "number", text: "string" }, `${what}.segments[]`);
  if (s.note) expectNote(s.note, s.format, `${what}.note`);
}

function expectNote(note, format, what = "Note") {
  expectShape(note, SHAPES.note, what);
  for (const sec of note.sections) {
    expectShape(sec, SHAPES.noteSection, `${what}.sections[]`);
    assert.ok(sec.lines.every((l) => typeof l === "string"), `${what}.sections[].lines must be a list of text lines`);
  }
  if (format) {
    assert.deepEqual(note.sections.map((s) => s.key), format.sections.map((s) => s.key), `${what} must have exactly the sections of its format, in the format's order`);
  }
}

function expectPlan(plan, what = "Plan") {
  expectShape(plan, SHAPES.plan, what, { exact: true });
  plan.goals.forEach((g) => {
    expectShape(g, SHAPES.goal, `${what}.goals[]`, { exact: true });
    assert.ok(["active", "met", "dropped"].includes(g.status), `${what}.goals[].status must be active|met|dropped; got ${g.status}`);
  });
  plan.phases.forEach((p) => expectShape(p, SHAPES.phase, `${what}.phases[]`, { exact: true }));
  plan.exercises.forEach((e) => expectShape(e, SHAPES.exercise, `${what}.exercises[]`, { exact: true }));
  expectShape(plan.patient_view, SHAPES.patientView, `${what}.patient_view`, { exact: true });
  const unique = (list, kind) => assert.equal(new Set(list.map((x) => x.id)).size, list.length, `${what}: every ${kind} needs its own id`);
  unique(plan.goals, "goal");
  unique(plan.phases, "phase");
  unique(plan.exercises, "exercise");
  assert.ok(plan.goals.every((g) => g.id) && plan.phases.every((p) => p.id) && plan.exercises.every((e) => e.id), `${what}: every goal, phase and exercise must have an id`);
}

function expectPortal(p, what = "Portal") {
  expectShape(p, SHAPES.portal, what, { exact: true });
  if (p.plan) {
    expectShape(p.plan, SHAPES.portalPlan, `${what}.plan`, { exact: true });
    p.plan.goals.forEach((g) => expectShape(g, { text: "string", status: "string" }, `${what}.plan.goals[]`, { exact: true }));
    p.plan.phases.forEach((ph) => expectShape(ph, { id: "string", name: "string", weeks: "string" }, `${what}.plan.phases[]`, { exact: true }));
  }
  p.exercises.forEach((e) => {
    expectShape(e, SHAPES.portalExercise, `${what}.exercises[]`, { exact: true });
    e.videos.forEach((v) => expectShape(v, { id: "uuid", url: "string", uploaded_by: "string" }, `${what}.exercises[].videos[]`, { exact: true }));
  });
  p.timeline.forEach((t) => expectShape(t, { date: "date", summary: "string" }, `${what}.timeline[]`, { exact: true }));
  p.progress.forEach((g) => expectShape(g, { exercise_id: "string", day: "date", done: "boolean", pain: "number|null" }, `${what}.progress[]`, { exact: true }));
}

/** A raw fetch, for the requests the client does not make (preflight, uploads, video bytes). */
async function rawFetch(url, init = {}) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, bytes };
  } catch (err) {
    return { status: 0, headers: null, bytes: new Uint8Array(0), error: String(err?.message ?? err) };
  }
}

// ---------------------------------------------------------------- public routes and plumbing

test("health answers without sign-in, in the contract's shape", async () => {
  const body = expectOk(await anon.health(), "GET /health is public");
  expectShape(body, { ok: "boolean", version: "string", speech_provider: "string", writing_provider: "string" }, "/health");
  assert.equal(body.ok, true, "/health must say ok: true");
  assert.ok(["soniox", "sarvam"].includes(body.speech_provider), `/health speech_provider must be soniox|sarvam; got ${body.speech_provider}`);
  assert.equal(typeof body.speech_ready, "boolean", "/health speech_ready says whether the speech key is stored");
  assert.ok(["anthropic", "sarvam"].includes(body.writing_provider), `/health writing_provider must be anthropic|sarvam; got ${body.writing_provider}`);
});

test("CORS preflight allows the app's own site and the contract's headers, and no other site", async () => {
  const SITE = "https://ai-scribe-alpha-nine.vercel.app";
  const r = await rawFetch(`${BASE}/patients`, {
    method: "OPTIONS",
    headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type, x-fake-ai, x-selftest-token" },
  });
  assert.ok(r.status >= 200 && r.status < 300, `An OPTIONS preflight must succeed (2xx); got ${r.status}`);
  assert.equal(r.headers.get("access-control-allow-origin"), SITE, "CORS must allow the app's own site by name");
  const allowed = (r.headers.get("access-control-allow-headers") ?? "").toLowerCase().split(/\s*,\s*/);
  for (const h of ["authorization", "content-type", "x-fake-ai", "x-selftest-token"]) assert.ok(allowed.includes(h), `CORS must allow the header ${h}; allowed: ${allowed.join(", ")}`);
  const methods = (r.headers.get("access-control-allow-methods") ?? "").toUpperCase();
  for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) assert.ok(methods.includes(m), `CORS must allow ${m} (the API uses it); allowed: ${methods}`);
  const other = await rawFetch(`${BASE}/patients`, { method: "OPTIONS", headers: { origin: "https://example.org", "access-control-request-method": "POST" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null, "Another site's pages must not be allowed to call the API");
  const local = await rawFetch(`${BASE}/health`, { headers: { origin: "http://localhost:4173" } });
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:4173", "Every answer, not only the preflight, names the allowed origin (a developer's machine is allowed)");
});

test("an unknown route answers 404 not_found", async () => {
  expectError(await anon.get("/no-such-route"), 404, "not_found", "A route that does not exist answers 404");
  expectError(await A.client.get("/patients/x/y/z"), 404, "not_found", "A route that does not exist answers 404, even when signed in");
});

test("malformed JSON answers 400 bad_request", async () => {
  expectError(await A.client.request("POST", "/patients", { rawText: "{not json" }), 400, "bad_request", "A body that is not JSON answers 400 bad_request");
  expectError(await A.client.request("POST", "/patients", { rawText: "[1,2,3]" }), 400, "bad_request", "A JSON body that is not an object answers 400 bad_request");
});

test("an oversized JSON body is refused", async () => {
  const big = JSON.stringify({ name: "Oversized", condition: "x".repeat(600 * 1024) });
  const r = await A.client.request("POST", "/patients", { rawText: big });
  expectStatus(r, [413, 400], "A JSON body over the size limit must be refused (413, or 400) without being stored");
  const list = expectOk(await A.client.patients("Oversized"), "GET /patients works");
  assert.equal(list.patients.length, 0, "A refused oversized request must not create a patient");
});

// ---------------------------------------------------------------- auth

test("missing and garbage bearer tokens answer 401 unauthorised", async () => {
  expectError(await anon.get("/me"), 401, "unauthorised", "A signed-in route without a token answers 401");
  expectError(await anon.get("/patients", { token: "garbage-token" }), 401, "unauthorised", "A garbage bearer token answers 401");
  expectError(await anon.get("/patients", { headers: { authorization: "Basic dXNlcjpwYXNz" } }), 401, "unauthorised", "Only Bearer tokens are accepted");
  const jwtLooking = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMiLCJleHAiOjk5OTk5OTk5OTl9.c2lnbmF0dXJl";
  expectError(await anon.get("/patients", { token: jwtLooking }), 401, "unauthorised", "A forged JWT answers 401");
});

test("login answers { session, practitioner } and /me matches", async () => {
  expectShape(A.session, SHAPES.session, "login session");
  assert.ok(A.session.expires_at > Date.now() / 1000, "session.expires_at must be in the future, in epoch seconds");
  assert.ok(A.session.expires_at < Date.now() / 1000 + 400 * 86400, "session.expires_at must be epoch seconds, not milliseconds");
  expectShape(A.practitioner, SHAPES.practitioner, "login practitioner");
  expectShape(A.practitioner.clinic, { id: "uuid", name: "string" }, "practitioner.clinic");
  assert.equal(A.practitioner.role, "owner", "The practitioner of a new test clinic is its owner");
  assert.equal(A.practitioner.clinic.id, A.account.clinic_id, "practitioner.clinic.id must be the clinic that /admin/test-account made");
  assert.equal(typeof A.practitioner.clinic.join_code, "string", "The owner sees the clinic's join code");
  const me = expectOk(await A.client.get("/me"), "GET /me works with a valid token");
  expectShape(me.practitioner, SHAPES.practitioner, "/me practitioner");
  assert.equal(me.practitioner.id, A.practitioner.id, "/me must describe the caller");
  const renamed = expectOk(await A.client.patch("/me", { name: "Alex Tester" }), "PATCH /me { name } works");
  assert.equal(renamed.practitioner.name, "Alex Tester", "PATCH /me must change the name");
  expectError(await A.client.patch("/me", { name: "   " }), 400, "bad_request", "PATCH /me with an empty name answers 400");
});

test("a wrong password answers 401 bad_login (one attempt)", async () => {
  const r = await anon.login(A.account.email, "wrong-password-123");
  expectError(r, 401, null, "Signing in with a wrong password answers 401");
  assert.ok(["bad_login", "unauthorised"].includes(r.body.error), `A wrong password answers bad_login (or unauthorised); got ${r.body.error}`);
});

test("refresh gives a new working session; a garbage refresh token answers 401", async () => {
  const r = expectOk(await anon.refresh(A.session.refresh_token), "POST /auth/refresh with a valid refresh token answers { session }");
  expectShape(r.session, SHAPES.session, "refresh session");
  expectOk(await A.client.get("/me", { token: r.session.access_token }), "The refreshed access token must work");
  A.session = r.session;
  A.client.token = r.session.access_token;
  expectError(await anon.refresh("not-a-refresh-token"), 401, "unauthorised", "A garbage refresh token answers 401");
  expectError(await anon.post("/auth/refresh", {}), 400, "bad_request", "A refresh without a token answers 400");
});

test("sign-up with invite code and join code, and its refusals", { skip: INVITE ? false : "set PHYSIO_INVITE_CODE to run (creates a real, non-test clinic)" }, async () => {
  const tag = randomTag(10);
  const owner = { name: "Signup Owner", email: `physio-signup-${tag}@example.test`, password: `Pw-${randomTag(12)}` };
  expectError(await anon.post("/auth/signup", { ...owner, password: "short" }), 400, "bad_request", "A password under 10 characters answers 400");
  const badInvite = await anon.post("/auth/signup", { ...owner, invite_code: "WRONG-INVITE" });
  expectStatus(badInvite, [401, 403], "A wrong invite code is refused (403 bad_invite_code)");
  const badJoin = await anon.post("/auth/signup", { ...owner, join_code: "ZZZZZZZZZZ" });
  expectStatus(badJoin, [401, 403], "A wrong join code is refused (403 bad_join_code)");
  expectError(await anon.post("/auth/signup", { ...owner }), 400, "bad_request", "A sign-up with neither an invite code nor a join code answers 400");

  const made = expectOk(await anon.post("/auth/signup", { ...owner, invite_code: INVITE, clinic_name: `Signup clinic ${tag}` }), "Sign-up with the invite code creates a clinic");
  expectShape(made.session, SHAPES.session, "signup session");
  assert.equal(made.practitioner.role, "owner", "Sign-up with an invite code makes the caller the clinic's owner");
  assert.equal(typeof made.practitioner.clinic.join_code, "string", "The owner sees the join code");
  const ownerClient = createClient({ base: BASE, token: made.session.access_token, onResult: countAuth });

  const dup = await anon.post("/auth/signup", { ...owner, invite_code: INVITE });
  expectStatus(dup, [409, 400], "A second sign-up with the same email is refused (409 email_taken)");
  assert.ok(!dup.body?.session, "A duplicate sign-up must not answer a session");

  const member = { name: "Signup Member", email: `physio-member-${tag}@example.test`, password: `Pw-${randomTag(12)}` };
  expectError(await anon.post("/auth/signup", { ...member, join_code: made.practitioner.clinic.join_code }), 403, "join_code_off", "A clinic's join code does not work until the owner turns it on");
  const on = expectOk(await ownerClient.patch("/clinic", { settings: { join_code_on: true } }), "The owner can turn the join code on");
  assert.equal(on.clinic.settings.join_code_on, true, "PATCH /clinic answers the changed settings");
  const joined = expectOk(await anon.post("/auth/signup", { ...member, join_code: made.practitioner.clinic.join_code.toLowerCase() }), "Sign-up with the clinic's join code (any case) joins it");
  assert.equal(joined.practitioner.role, "member", "Sign-up with a join code makes the caller a member");
  assert.equal(joined.practitioner.clinic.id, made.practitioner.clinic.id, "Sign-up with a join code joins that clinic");
  assert.equal(joined.practitioner.clinic.join_code, null, "A member does not see the join code (null)");
  const memberClient = createClient({ base: BASE, token: joined.session.access_token, onResult: countAuth });

  // Owner-only clinic routes.
  const clinicAsMember = expectOk(await memberClient.get("/clinic"), "A member can read GET /clinic");
  assert.equal(clinicAsMember.clinic.join_code, null, "GET /clinic shows the join code to the owner only");
  assert.equal(clinicAsMember.members.length, 2, "GET /clinic lists both members of the clinic");
  expectError(await memberClient.patch("/clinic", { name: "Renamed by member" }), 403, "forbidden", "Only the owner can rename the clinic");
  expectError(await memberClient.post("/clinic/join-code"), 403, "forbidden", "Only the owner can make a new join code");
  const rotated = expectOk(await ownerClient.post("/clinic/join-code"), "The owner can make a new join code");
  assert.notEqual(rotated.join_code, made.practitioner.clinic.join_code, "A new join code differs from the old one");
  const oldCode = await anon.post("/auth/signup", { name: "Late joiner", email: `physio-late-${tag}@example.test`, password: `Pw-${randomTag(12)}`, join_code: made.practitioner.clinic.join_code });
  expectStatus(oldCode, [401, 403], "After a new join code is made, the old one stops working");
  ids.signupClinicId = made.practitioner.clinic.id;
});

// ---------------------------------------------------------------- clinic

test("clinic: get, rename and rotate the join code (owner)", async () => {
  const c = expectOk(await A.client.get("/clinic"), "GET /clinic works");
  expectShape(c.clinic, { id: "uuid", name: "string", join_code: "string" }, "/clinic clinic (owner)");
  assert.ok(Array.isArray(c.members) && c.members.length >= 1, "GET /clinic lists the members");
  c.members.forEach((m) => expectShape(m, { id: "uuid", name: "string", email: "string", role: "string" }, "/clinic members[]"));
  assert.ok(c.members.some((m) => m.id === A.practitioner.id), "GET /clinic lists the caller among the members");
  const newName = `Clinic A ${randomTag(4)}`;
  const renamed = expectOk(await A.client.patch("/clinic", { name: newName }), "The owner can rename the clinic");
  assert.equal(renamed.clinic.name, newName, "PATCH /clinic answers the new name");
  expectError(await A.client.patch("/clinic", { name: "" }), 400, "bad_request", "An empty clinic name answers 400");
  const before = c.clinic.join_code;
  const rotated = expectOk(await A.client.post("/clinic/join-code"), "The owner can make a new join code");
  assert.ok(typeof rotated.join_code === "string" && rotated.join_code !== before, "POST /clinic/join-code answers a new code");
  const after = expectOk(await A.client.get("/clinic"), "GET /clinic works");
  assert.equal(after.clinic.join_code, rotated.join_code, "GET /clinic shows the new join code");
  A.clinicName = newName;
});

// ---------------------------------------------------------------- formats

test("formats: built-ins first, then create, update, validate and delete a custom one", async () => {
  const list = expectOk(await A.client.get("/formats"), "GET /formats works");
  assert.ok(list.formats.length >= 4, "GET /formats lists the four built-in formats");
  list.formats.forEach((f) => {
    expectShape(f, SHAPES.format, "NoteFormat");
    f.sections.forEach((s) => expectShape(s, SHAPES.section, "NoteFormat.sections[]"));
  });
  const builtinIds = list.formats.filter((f) => f.builtin).map((f) => f.id);
  for (const id of ["initial", "followup", "progress", "discharge"]) assert.ok(builtinIds.includes(id), `The built-in format "${id}" must be listed`);

  const made = expectOk(await A.client.post("/formats", { name: "Hydrotherapy", sections: [{ heading: "Pool session", guidance: "What was done in the pool." }, { heading: "Pool session" }, "Plan"] }), "POST /formats creates a custom format");
  expectShape(made.format, SHAPES.format, "created format");
  assert.equal(made.format.builtin, false, "A clinic's own format has builtin: false");
  assert.equal(made.format.sections.length, 3, "A custom format keeps every section it was given");
  assert.equal(new Set(made.format.sections.map((s) => s.key)).size, 3, "Section keys within a format are unique, even for repeated headings");
  ids.formatA = made.format.id;

  const after = expectOk(await A.client.get("/formats"), "GET /formats works");
  const firstCustom = after.formats.findIndex((f) => !f.builtin);
  assert.ok(after.formats.slice(0, firstCustom).every((f) => f.builtin) && after.formats.slice(firstCustom).every((f) => !f.builtin), "Built-in formats come first, then the clinic's");
  assert.ok(after.formats.some((f) => f.id === ids.formatA), "The new format is listed");

  const updated = expectOk(await A.client.patch(`/formats/${ids.formatA}`, { name: "Hydrotherapy session", sections: [{ heading: "Pool work" }, { heading: "Advice" }] }), "PATCH /formats/:id updates the format");
  assert.equal(updated.format.name, "Hydrotherapy session", "PATCH /formats/:id changes the name");
  assert.deepEqual(updated.format.sections.map((s) => s.heading), ["Pool work", "Advice"], "PATCH /formats/:id replaces the sections");

  expectError(await A.client.post("/formats", { name: "", sections: [{ heading: "A" }] }), 400, "bad_request", "A format without a name answers 400");
  expectError(await A.client.post("/formats", { name: "Empty", sections: [] }), 400, "bad_request", "A format without sections answers 400");
  expectError(await A.client.post("/formats", { name: "Bad", sections: "nope" }), 400, "bad_request", "sections must be a list");
  expectError(await A.client.post("/formats", { name: "Long", sections: [{ heading: "x".repeat(200) }] }), 400, "bad_request", "A heading over 60 characters answers 400");
  expectError(await A.client.post("/formats", { name: "Many", sections: Array.from({ length: 30 }, (_, i) => ({ heading: `S${i}` })) }), 400, "bad_request", "Too many sections answers 400");
  expectStatus(await A.client.patch("/formats/followup", { name: "Hacked" }), [403, 404], "A built-in format cannot be changed");
  expectStatus(await A.client.del("/formats/followup"), [403, 404], "A built-in format cannot be deleted");
  expectNotFound(await A.client.patch("/formats/not-a-uuid", { name: "x" }), "A malformed format id answers 404");

  const temp = expectOk(await A.client.post("/formats", { name: "Temporary", sections: ["One"] }), "POST /formats works");
  expectOk(await A.client.del(`/formats/${temp.format.id}`), "DELETE /formats/:id deletes the format");
  const gone = expectOk(await A.client.get("/formats"), "GET /formats works");
  assert.ok(!gone.formats.some((f) => f.id === temp.format.id), "A deleted format is no longer listed");
  expectNotFound(await A.client.del(`/formats/${temp.format.id}`), "Deleting a deleted format answers 404");
});

// ---------------------------------------------------------------- patients

const SURNAME = `Quillfeather${randomTag(4)}`;
const PATIENT_EMAIL = `patient-${randomTag(8)}@example.test`;

test("patients: create, list, search, get (PatientDetail key by key), update, memory", async () => {
  const made = expectOk(await A.client.createPatient({ name: `Harriet ${SURNAME}`, dob: "1961-04-12", sex: "female", phone: "0400 000 000", email: PATIENT_EMAIL, condition: "Left knee osteoarthritis" }), "POST /patients creates a patient");
  expectShape(made.patient, SHAPES.patient, "Patient");
  expectShape(made.patient.memory, SHAPES.memory, "Patient.memory");
  assert.equal(made.patient.share_token, null, "A new patient has no share link");
  assert.equal(made.patient.archived, false, "A new patient is not archived");
  ids.patientA = made.patient.id;

  expectError(await A.client.createPatient({ name: "" }), 400, "bad_request", "A patient needs a name");
  expectError(await A.client.createPatient({ name: "Bad Dob", dob: "12/04/1961" }), 400, "bad_request", "dob must be YYYY-MM-DD");
  expectError(await A.client.createPatient({ name: "Future Dob", dob: today(30) }), 400, "bad_request", "dob cannot be in the future");
  expectError(await A.client.createPatient({ name: "Bad Email", email: "not-an-email" }), 400, "bad_request", "A patient's email must look like an email address");

  const second = expectOk(await A.client.createPatient({ name: `Ivo ${SURNAME}son` }), "POST /patients works");
  ids.patientA2 = second.patient.id;

  const list = expectOk(await A.client.patients(), "GET /patients works");
  assert.ok(list.patients.length <= 200, "GET /patients answers at most 200");
  list.patients.forEach((p) => expectShape(p, SHAPES.patientListItem, "GET /patients item"));
  assert.ok(list.patients.some((p) => p.id === ids.patientA), "GET /patients lists the new patient");
  assert.equal(list.patients[0].id, ids.patientA2, "GET /patients is newest activity first");
  const found = expectOk(await A.client.patients("harriet"), "GET /patients?q= works");
  assert.deepEqual(found.patients.map((p) => p.id), [ids.patientA], "GET /patients?q= finds by part of the name, ignoring case");
  const none = expectOk(await A.client.patients("zz-nobody-zz"), "GET /patients?q= works");
  assert.equal(none.patients.length, 0, "A search that matches nobody answers an empty list");
  expectOk(await A.client.patients("%"), "A search for a SQL wildcard must not fail");

  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  expectShape(detail, SHAPES.patientDetail, "PatientDetail");
  expectShape(detail.patient, SHAPES.patient, "PatientDetail.patient");
  expectShape(detail.patient.memory, SHAPES.memory, "PatientDetail.patient.memory");
  assert.equal(detail.patient.name, `Harriet ${SURNAME}`, "PatientDetail.patient.name");
  assert.equal(detail.patient.dob, "1961-04-12", "PatientDetail.patient.dob");
  assert.equal(detail.patient.sex, "female", "PatientDetail.patient.sex");
  assert.equal(detail.patient.phone, "0400 000 000", "PatientDetail.patient.phone");
  assert.equal(detail.patient.email, PATIENT_EMAIL, "PatientDetail.patient.email");
  assert.equal(detail.patient.condition, "Left knee osteoarthritis", "PatientDetail.patient.condition");
  assert.deepEqual(detail.sessions, [], "A new patient has no sessions");
  assert.equal(detail.plan, null, "A new patient has no plan (null)");
  assert.equal(detail.published, false, "A new patient's plan is not published");
  assert.equal(detail.published_at, null, "published_at is null until published");
  assert.deepEqual(detail.documents, [], "A new patient has no documents");
  assert.deepEqual(detail.videos, [], "A new patient has no videos");
  assert.deepEqual(detail.progress, [], "A new patient has no progress");
  expectNotFound(await A.client.patient("not-a-uuid"), "A malformed patient id answers 404");
  expectNotFound(await A.client.patient(MISSING_ID), "A patient that does not exist answers 404");

  const updated = expectOk(await A.client.patch(`/patients/${ids.patientA}`, { phone: "0411 111 111", condition: "Left knee OA" }), "PATCH /patients/:id updates fields");
  assert.equal(updated.patient.phone, "0411 111 111", "PATCH /patients/:id changes the phone");
  assert.equal(updated.patient.name, `Harriet ${SURNAME}`, "PATCH /patients/:id leaves other fields alone");
  const memory = { summary: "Retired teacher, walks the dog daily.", history: ["L TKR 2019"], social: ["Lives alone"], goals: ["Walk the dog 30 minutes"], precautions: ["Warfarin: bruises easily"], progress: [{ date: today(-7), note: "Pain 6/10" }] };
  const withMemory = expectOk(await A.client.patch(`/patients/${ids.patientA}`, { memory }), "PATCH /patients/:id { memory } updates the memory");
  expectShape(withMemory.patient.memory, SHAPES.memory, "updated memory");
  assert.equal(withMemory.patient.memory.summary, memory.summary, "The memory summary is saved as sent");
  assert.deepEqual(withMemory.patient.memory.precautions, memory.precautions, "Memory precautions are saved as sent");
  expectError(await A.client.patch(`/patients/${ids.patientA}`, { memory: "text" }), 400, "bad_request", "memory must be an object");
  expectError(await A.client.patch(`/patients/${ids.patientA}`, { archived: "yes" }), 400, "bad_request", "archived must be true or false");
});

test("patients: archive hides from the list; restore brings back", async () => {
  const arch = expectOk(await A.client.patch(`/patients/${ids.patientA2}`, { archived: true }), "PATCH { archived: true } archives");
  assert.equal(arch.patient.archived, true, "An archived patient says archived: true");
  const list = expectOk(await A.client.patients(), "GET /patients works");
  assert.ok(!list.patients.some((p) => p.id === ids.patientA2), "An archived patient is not in the plain patient list");
  expectOk(await A.client.patient(ids.patientA2), "An archived patient can still be opened");
  const back = expectOk(await A.client.patch(`/patients/${ids.patientA2}`, { archived: false }), "PATCH { archived: false } restores");
  assert.equal(back.patient.archived, false, "A restored patient says archived: false");
});

// ---------------------------------------------------------------- sessions

const CHUNK = toneWav(2);

test("sessions: a live session needs consent; dictation does not", async () => {
  const noConsent = await A.client.createSession({ patient_id: ids.patientA, mode: "live", format_id: "followup" });
  expectError(noConsent, 403, "consent_required", "A live session without consent answers 403 consent_required");
  expectError(await A.client.createSession({ patient_id: ids.patientA, mode: "live", format_id: "followup", consent: { given: false } }), 403, "consent_required", "consent.given must be exactly true");
  expectError(await A.client.createSession({ patient_id: ids.patientA, mode: "live", format_id: "followup", consent: { given: "true" } }), 403, "consent_required", "consent.given must be the boolean true, not the text");
  const live = expectOk(await A.client.createSession({ patient_id: ids.patientA, mode: "live", format_id: "followup", consent: { given: true, method: "verbal" } }), "A live session with consent is created");
  expectSessionDetail(live.session, "new live SessionDetail");
  assert.equal(live.session.status, "open", "A new session is open");
  assert.equal(live.session.consent?.given, true, "The session keeps the consent (given: true)");
  assert.equal(typeof live.session.consent?.at, "string", "The backend stamps when consent was recorded (consent.at)");
  assert.equal(live.session.session_date, clinicToday(), "session_date defaults to today where the clinic is");
  assert.equal(live.session.format_id, "followup", "The session uses the chosen format");
  assert.equal(live.session.note, null, "A new session has no note");
  ids.liveA = live.session.id;

  const dict = expectOk(await A.client.createSession({ patient_id: ids.patientA, mode: "dictation", format_id: "initial" }), "A dictation session needs no consent");
  assert.equal(dict.session.mode, "dictation", "The session is a dictation");
  ids.dictA = dict.session.id;

  expectError(await A.client.createSession({ patient_id: ids.patientA, mode: "podcast", format_id: "followup" }), 400, "bad_request", "mode must be live or dictation");
  expectError(await A.client.createSession({ patient_id: ids.patientA, mode: "dictation", format_id: "no-such-format" }), 400, "bad_request", "An unknown format answers 400");
  expectError(await A.client.createSession({ patient_id: ids.patientA, mode: "dictation", format_id: "followup", session_date: "16/12/2026" }), 400, "bad_request", "session_date must be YYYY-MM-DD");
  expectNotFound(await A.client.createSession({ patient_id: MISSING_ID, mode: "dictation", format_id: "followup" }), "A session for a patient that does not exist answers 404");
  expectNotFound(await A.client.session("not-a-uuid"), "A malformed session id answers 404");
});

test("sessions: transcribe chunks out of order and with a repeated seq", async () => {
  for (const seq of [2, 0, 1]) {
    const r = expectOk(await A.client.transcribe(ids.liveA, { seq, start: seq * 2, dur: 2, wav: CHUNK }), `POST /sessions/:id/transcribe accepts chunk ${seq} (16 kHz mono WAV)`);
    expectShape(r, { seq: "number", text: "string", provider: "string" }, "transcribe answer", { exact: true });
    assert.equal(r.seq, seq, "transcribe answers the seq it was given");
    assert.ok(r.text.length > 0, "In fake mode the canned transcript line is not empty");
    assert.equal(r.provider, "fake", "x-fake-ai: 1 on a test clinic answers provider: fake (no paid call)");
  }
  const again = expectOk(await A.client.transcribe(ids.liveA, { seq: 1, start: 2, dur: 2, wav: CHUNK }), "A repeated seq is accepted (a retried upload)");
  assert.equal(again.seq, 1, "A repeated seq answers that seq");
  const s = expectOk(await A.client.session(ids.liveA), "GET /sessions/:id works").session;
  expectSessionDetail(s);
  assert.deepEqual(s.segments.map((g) => g.seq), [0, 1, 2], "Segments are stored once per seq and come back in seq order");
  assert.equal(s.segments[1].start_ms, 2000, "start= is stored as start_ms");
  assert.equal(s.segments[1].dur_ms, 2000, "dur= is stored as dur_ms");
  assert.equal(s.status, "recording", "A session with audio is recording");
  assert.ok(s.duration_seconds >= 6, `duration_seconds covers the chunks received (>= 6); got ${s.duration_seconds}`);
  assert.equal(s.stt_provider, "fake", "stt_provider records the speech service (fake in fake mode)");
});

test("sessions: bad audio is refused", async () => {
  const junk = new Uint8Array(4000).map((_, i) => (i * 37) & 255);
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: junk }), 400, null, "Bytes that are not a WAV file answer 400 (bad_audio)");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: toneWav(2, { sampleRate: 8000 }) }), 400, null, "A WAV that is not 16 kHz answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: toneWav(2, { channels: 2 }) }), 400, null, "A stereo WAV answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: toneWav(2, { bitsPerSample: 8 }) }), 400, null, "An 8-bit WAV answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: new Uint8Array(0) }), 400, null, "An empty body answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 33, wav: toneWav(33) }), 400, null, "A chunk over 30 seconds (33 s) answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 45, wav: CHUNK }), 400, "bad_request", "A dur= over 30 seconds answers 400");
  expectError(await A.client.transcribe(ids.liveA, { seq: -1, start: 0, dur: 2, wav: CHUNK }), 400, "bad_request", "A negative seq answers 400");
  expectError(await A.client.request("POST", `/sessions/${ids.liveA}/transcribe`, { raw: CHUNK, query: { start: 0, dur: 2 } }), 400, "bad_request", "A chunk without seq answers 400");
  const huge = new Uint8Array(6 * 1024 * 1024 + 4096);
  huge.set(toneWav(1).subarray(0, 44));
  expectStatus(await A.client.transcribe(ids.liveA, { seq: 10, start: 20, dur: 2, wav: huge, timeoutMs: 60_000 }), [413, 400], "A chunk over 6 MB is refused (413)");
  const s = expectOk(await A.client.session(ids.liveA), "GET /sessions/:id works").session;
  assert.deepEqual(s.segments.map((g) => g.seq), [0, 1, 2], "Refused chunks are not stored");
});

test("sessions: nothing_recorded before any audio, no_note before a note", async () => {
  expectError(await A.client.writeNote(ids.dictA), [400, 409, 422], "nothing_recorded", "Writing a note for a session with no transcript answers nothing_recorded");
  expectError(await A.client.assist(ids.dictA), [400, 409, 422], "nothing_recorded", "The assistant on a session with no transcript answers nothing_recorded");
  expectError(await A.client.sign(ids.dictA), [400, 409, 422], "no_note", "Signing a session without a note answers no_note");
});

test("sessions: assist, note, edit, illegal status, sign, signed is immutable", async () => {
  const a = expectOk(await A.client.assist(ids.liveA), "POST /sessions/:id/assist works on a session with a transcript");
  expectShape(a.assistant, SHAPES.assistant, "Assistant");
  assert.equal(a.assistant.at_seq, 2, "assistant.at_seq is the last seq heard");

  const noted = expectOk(await A.client.writeNote(ids.liveA), "POST /sessions/:id/note writes the note").session;
  expectSessionDetail(noted, "drafted SessionDetail");
  assert.equal(noted.status, "drafted", "After /note the status is drafted");
  assert.ok(noted.note && noted.note.sections.some((s) => s.lines.length), "The drafted note is not empty");
  assert.ok(Array.isArray(noted.needs_review), "needs_review is a list");
  assert.equal(noted.needs_review_count, noted.needs_review.length, "needs_review_count equals the length of needs_review");
  assert.ok(noted.visit_summary.length > 0, "The note comes with a visit_summary for the patient");
  assert.ok(!noted.visit_summary.includes("[?]"), "The patient-facing visit_summary never contains [?]");
  assert.equal(noted.llm_provider, "fake", "llm_provider records the writer (fake in fake mode)");
  ids.noteLineA = noted.note.sections.flatMap((s) => s.lines).find((l) => l.length > 12);
  ids.reviewA = noted.needs_review[0] ?? null;

  const edited = structuredClone(noted.note);
  edited.sections[0].lines = ["Edited by the practitioner: pain 2/10 today"];
  edited.sections.push({ key: "invented", heading: "Not in the format", lines: ["dropped"] });
  const saved = expectOk(await A.client.updateSession(ids.liveA, { note: edited, needs_review: ["Check the knee flexion figure"], visit_summary: "We checked your knee today.", duration_seconds: 612 }), "PATCH /sessions/:id saves the edited note").session;
  assert.deepEqual(saved.note.sections[0].lines, ["Edited by the practitioner: pain 2/10 today"], "An edited note line is saved as typed");
  assert.deepEqual(saved.note.sections.map((s) => s.key), noted.note.sections.map((s) => s.key), "A saved note keeps exactly the format's sections (unknown ones are dropped)");
  assert.deepEqual(saved.needs_review, ["Check the knee flexion figure"], "needs_review is saved");
  assert.equal(saved.visit_summary, "We checked your knee today.", "visit_summary is saved");
  assert.equal(saved.duration_seconds, 612, "duration_seconds is saved");
  assert.equal(saved.status, "drafted", "Editing keeps the session drafted");

  expectError(await A.client.updateSession(ids.liveA, { status: "signed" }), 400, "bad_request", "status cannot be set to signed with PATCH (only /sign signs)");
  expectError(await A.client.updateSession(ids.liveA, { status: "drafted" }), 400, "bad_request", "status cannot be set to drafted with PATCH (only /note drafts)");
  expectError(await A.client.updateSession(ids.liveA, { status: "bogus" }), 400, "bad_request", "An unknown status answers 400");
  expectError(await A.client.updateSession(ids.liveA, { note: "text" }), 400, "bad_request", "note must be an object");
  expectError(await A.client.updateSession(ids.liveA, { duration_seconds: -5 }), 400, "bad_request", "duration_seconds cannot be negative");

  const memBefore = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works").patient.memory;
  const signed = expectOk(await A.client.sign(ids.liveA), "POST /sessions/:id/sign signs the note").session;
  assert.equal(signed.status, "signed", "After /sign the status is signed");
  assert.equal(typeof signed.signed_at, "string", "signed_at is set when signed");
  const memAfter = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works").patient.memory;
  assert.ok(JSON.stringify(memAfter) !== JSON.stringify(memBefore), "Signing updates the patient's memory");
  assert.ok(memAfter.progress.length >= memBefore.progress.length, "Signing never loses earlier memory progress entries");
  for (const p of memBefore.precautions) assert.ok(memAfter.precautions.includes(p), `Signing never removes a precaution from the memory ("${p}")`);

  const immutable = "A signed session cannot be changed (409 already_signed)";
  expectError(await A.client.updateSession(ids.liveA, { visit_summary: "changed" }), 409, "already_signed", immutable);
  expectError(await A.client.transcribe(ids.liveA, { seq: 3, start: 6, dur: 2, wav: CHUNK }), 409, "already_signed", `${immutable}: no more audio`);
  expectError(await A.client.writeNote(ids.liveA), 409, "already_signed", `${immutable}: no new note`);
  expectError(await A.client.sign(ids.liveA), 409, "already_signed", `${immutable}: cannot be signed twice`);
  expectError(await A.client.assist(ids.liveA), 409, "already_signed", `${immutable}: no assistant`);
  const still = expectOk(await A.client.session(ids.liveA), "GET /sessions/:id works").session;
  assert.equal(still.visit_summary, "We checked your knee today.", "A refused change to a signed session leaves it as it was");
});

test("sessions: a custom format is used for the note; list by date; delete", async () => {
  const custom = expectOk(await A.client.createSession({ patient_id: ids.patientA, mode: "dictation", format_id: ids.formatA, session_date: today(-1) }), "A session can use the clinic's own format").session;
  assert.equal(custom.format_id, ids.formatA, "The session records the custom format id");
  assert.deepEqual(custom.format.sections.map((s) => s.heading), ["Pool work", "Advice"], "The session keeps a snapshot of the custom format");
  expectOk(await A.client.transcribe(custom.id, { seq: 0, start: 0, dur: 2, wav: CHUNK }), "Dictation audio is accepted");
  const noted = expectOk(await A.client.writeNote(custom.id), "A note is written in the custom format").session;
  expectNote(noted.note, noted.format, "custom-format note");
  assert.equal(noted.note.format_id, ids.formatA, "The note says which format it is in");
  ids.yesterdayA = custom.id;

  // Switching to a built-in format when writing the note.
  const switched = expectOk(await A.client.writeNote(custom.id, "progress"), "POST /note { format_id } writes in another format").session;
  assert.equal(switched.format_id, "progress", "POST /note { format_id } changes the session's format");
  expectNote(switched.note, switched.format, "switched note");

  const todayList = expectOk(await A.client.sessionsOn(clinicToday()), "GET /sessions?date= works");
  todayList.sessions.forEach((s) => {
    expectShape(s, SHAPES.sessionSummary, "SessionSummary");
    assert.equal(s.session_date, clinicToday(), "GET /sessions?date= lists only that day's sessions");
  });
  assert.ok(todayList.sessions.some((s) => s.id === ids.liveA) && todayList.sessions.some((s) => s.id === ids.dictA), "Today's list has today's sessions");
  assert.ok(!todayList.sessions.some((s) => s.id === ids.yesterdayA), "Today's list does not have yesterday's session");
  const live = todayList.sessions.find((s) => s.id === ids.liveA);
  assert.equal(live.patient.id, ids.patientA, "SessionSummary.patient.id");
  assert.equal(live.patient.name, `Harriet ${SURNAME}`, "SessionSummary.patient.name");
  assert.equal(live.format_name, "Follow-up (SOAP)", "SessionSummary.format_name is the format's name");
  const yesterday = expectOk(await A.client.sessionsOn(today(-1)), "GET /sessions?date= works");
  assert.deepEqual(yesterday.sessions.map((s) => s.id), [ids.yesterdayA], "Yesterday's list has only yesterday's session");
  expectError(await A.client.sessionsOn("yesterday"), 400, "bad_request", "date must be YYYY-MM-DD");

  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  detail.sessions.forEach((s) => expectShape(s, SHAPES.sessionSummary, "PatientDetail.sessions[]"));
  const order = detail.sessions.map((s) => s.session_date);
  assert.deepEqual(order, [...order].sort().reverse(), "PatientDetail.sessions are newest first");
  const listed = expectOk(await A.client.patients("Harriet"), "GET /patients works").patients[0];
  assert.equal(listed.sessions_count, 3, "GET /patients sessions_count counts the patient's sessions");
  assert.equal(listed.last_session_date, clinicToday(), "GET /patients last_session_date is the latest session's date");

  const temp = expectOk(await A.client.createSession({ patient_id: ids.patientA2, mode: "dictation", format_id: "followup" }), "POST /sessions works").session;
  expectOk(await A.client.del(`/sessions/${temp.id}`), "DELETE /sessions/:id deletes the session");
  expectNotFound(await A.client.session(temp.id), "A deleted session answers 404");
  expectNotFound(await A.client.del(`/sessions/${temp.id}`), "Deleting a deleted session answers 404");
});

// ---------------------------------------------------------------- plan

test("plan: generate, save (normalised), publish, edit after publish, unpublish", async () => {
  const empty = await A.client.generatePlan(ids.patientA2);
  expectStatus(empty, [400, 409, 422], "A plan cannot be drafted for a patient with no notes");

  const gen = expectOk(await A.client.generatePlan(ids.patientA), "POST /patients/:id/plan/generate drafts a plan");
  expectShape(gen, { plan: "object", published: "boolean", published_at: "string|null" }, "plan answer");
  expectPlan(gen.plan, "generated Plan");
  assert.equal(gen.published, false, "A generated plan is not published");
  assert.ok(gen.plan.exercises.length > 0, "The canned plan has exercises");

  const draft = structuredClone(gen.plan);
  draft.goals.push({ text: "Get down the back steps without the rail", status: "bananas", extra: "dropped" });
  draft.exercises.push({ name: "Calf raise", sets: "3 sets", reps: 12, instructions: "Rise up on your toes.\nLower slowly." });
  draft.unexpected_key = "should not be stored";
  draft.patient_view.headline = "Headline v1";
  const saved = expectOk(await A.client.savePlan(ids.patientA, draft), "PUT /patients/:id/plan saves the plan");
  expectPlan(saved.plan, "saved Plan (normalised)");
  const newGoal = saved.plan.goals.find((g) => g.text.startsWith("Get down the back steps"));
  assert.ok(newGoal && newGoal.id, "A goal saved without an id is given one");
  assert.equal(newGoal.status, "active", "An unknown goal status is saved as active");
  const calf = saved.plan.exercises.find((e) => e.name === "Calf raise");
  assert.ok(calf && calf.id && !gen.plan.exercises.some((e) => e.id === calf.id), "An exercise saved without an id gets one that no other exercise has");
  assert.equal(calf.reps, "12", "reps is always text");
  assert.ok(!("unexpected_key" in saved.plan), "Keys outside the Plan shape are not stored");
  assert.equal(saved.published, false, "Saving does not publish");
  ids.planA = saved.plan;

  const pub = expectOk(await A.client.publishPlan(ids.patientA, true), "POST /plan/publish { published: true } publishes");
  assert.equal(pub.published, true, "published is true after publishing");
  assert.equal(typeof pub.published_at, "string", "published_at is set after publishing");
  expectError(await A.client.publishPlan(ids.patientA, "yes"), 400, "bad_request", "published must be true or false");
  expectStatus(await A.client.publishPlan(ids.patientA2, true), [400, 409, 422], "A patient without a plan cannot publish one");

  const share = expectOk(await A.client.share(ids.patientA), "POST /patients/:id/share makes a link");
  ids.shareA = share.share_token;
  const portal1 = expectOk(await anon.portal(ids.shareA), "The patient's link opens the published plan");
  assert.equal(portal1.plan?.headline, "Headline v1", "The portal shows the published plan");

  const editedDraft = structuredClone(saved.plan);
  editedDraft.patient_view.headline = "Headline v2 (draft)";
  editedDraft.exercises = editedDraft.exercises.filter((e) => e.name !== "Calf raise");
  const savedAgain = expectOk(await A.client.savePlan(ids.patientA, editedDraft), "PUT /plan saves edits");
  assert.equal(savedAgain.published, true, "Saving a draft keeps the plan published");
  assert.equal(savedAgain.plan.patient_view.headline, "Headline v2 (draft)", "The practitioner sees the saved draft");
  const portal2 = expectOk(await anon.portal(ids.shareA), "The portal still opens");
  assert.equal(portal2.plan?.headline, "Headline v1", "Saving a plan does not change what the patient sees until it is published again");
  assert.ok(portal2.exercises.some((e) => e.name === "Calf raise"), "The patient keeps seeing the published exercises until the next publish");

  expectOk(await A.client.publishPlan(ids.patientA, true), "Publishing again works");
  const portal3 = expectOk(await anon.portal(ids.shareA), "The portal opens");
  assert.equal(portal3.plan?.headline, "Headline v2 (draft)", "After publishing again the patient sees the new plan");
  assert.ok(!portal3.exercises.some((e) => e.name === "Calf raise"), "After publishing again a removed exercise is gone from the portal");

  const unpub = expectOk(await A.client.publishPlan(ids.patientA, false), "POST /plan/publish { published: false } unpublishes");
  assert.equal(unpub.published, false, "published is false after unpublishing");
  assert.equal(unpub.published_at, null, "published_at is null after unpublishing");
  const portal4 = expectOk(await anon.portal(ids.shareA), "The link still opens after unpublishing");
  expectPortal(portal4, "Portal (unpublished)");
  assert.equal(portal4.plan, null, "After unpublishing the portal shows no plan");
  assert.deepEqual(portal4.exercises, [], "After unpublishing the portal shows no exercises");
  assert.deepEqual(portal4.timeline, [], "Nothing reaches the patient until the practitioner publishes: no timeline");

  expectOk(await A.client.publishPlan(ids.patientA, true), "Publishing again works");
  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  expectPlan(detail.plan, "PatientDetail.plan");
  assert.equal(detail.published, true, "PatientDetail.published");
  assert.equal(typeof detail.published_at, "string", "PatientDetail.published_at");
});

test("plan: describe an exercise (not saved)", async () => {
  const r = expectOk(await A.client.post(`/patients/${ids.patientA}/exercises/describe`, { name: "Wall sit" }), "POST /exercises/describe writes an exercise from its name");
  expectShape(r.exercise, SHAPES.exercise, "described Exercise");
  assert.equal(r.exercise.name, "Wall sit", "The described exercise keeps the name");
  const plan = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works").plan;
  assert.ok(!plan.exercises.some((e) => e.id === r.exercise.id), "A described exercise gets an id the plan does not already use");
  assert.ok(!plan.exercises.some((e) => e.name === "Wall sit"), "Describing an exercise does not save it to the plan");
  expectError(await A.client.post(`/patients/${ids.patientA}/exercises/describe`, { name: "" }), 400, "bad_request", "An exercise needs a name");
});

// ---------------------------------------------------------------- documents

test("documents: each type, custom needs instructions, get, update, delete", async () => {
  for (const type of ["referral_letter", "imaging_request", "surgeon_letter", "gp_letter", "progress_letter", "work_capacity_letter", "insurer_report"]) {
    const r = expectOk(await A.client.post(`/patients/${ids.patientA}/documents`, { type, session_id: ids.liveA }), `POST /patients/:id/documents drafts a ${type}`);
    expectShape(r.document, SHAPES.document, `${type} document`);
    assert.equal(r.document.type, type, "The document has the type asked for");
    assert.ok(r.document.title && r.document.body, `A ${type} has a title and a body`);
    ids[`doc_${type}`] = r.document.id;
  }
  expectError(await A.client.post(`/patients/${ids.patientA}/documents`, { type: "custom" }), 400, "bad_request", "A custom document without instructions answers 400");
  const custom = expectOk(await A.client.post(`/patients/${ids.patientA}/documents`, { type: "custom", instructions: "A short note for the gym saying which exercises to avoid." }), "A custom document with instructions is drafted");
  assert.equal(custom.document.type, "custom", "The custom document has type custom");
  ids.docA = custom.document.id;
  expectError(await A.client.post(`/patients/${ids.patientA}/documents`, { type: "poem" }), 400, "bad_request", "An unknown document type answers 400");
  const other = expectOk(await A.client.createSession({ patient_id: ids.patientA2, mode: "dictation", format_id: "followup" }), "POST /sessions works").session;
  expectStatus(await A.client.post(`/patients/${ids.patientA}/documents`, { type: "gp_letter", session_id: other.id }), [400, 404], "A document cannot be drafted from another patient's session");

  const got = expectOk(await A.client.get(`/documents/${ids.docA}`), "GET /documents/:id works");
  expectShape(got.document, SHAPES.document, "GET /documents/:id document");
  const body = "Dear coach,\n\n  Please avoid deep squats.\n\nThanks";
  const upd = expectOk(await A.client.patch(`/documents/${ids.docA}`, { title: "Note for the gym", body }), "PATCH /documents/:id saves edits");
  assert.equal(upd.document.title, "Note for the gym", "PATCH /documents/:id changes the title");
  assert.equal(upd.document.body, body, "PATCH /documents/:id keeps the body exactly as typed (layout included)");
  expectError(await A.client.patch(`/documents/${ids.docA}`, { body: 42 }), 400, "bad_request", "A document body must be text");

  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  detail.documents.forEach((d) => expectShape(d, { id: "uuid", type: "string", title: "string", created_at: "string" }, "PatientDetail.documents[]"));
  assert.equal(detail.documents.length, 8, "PatientDetail lists the patient's documents");

  expectOk(await A.client.del(`/documents/${ids.doc_imaging_request}`), "DELETE /documents/:id deletes it");
  expectNotFound(await A.client.get(`/documents/${ids.doc_imaging_request}`), "A deleted document answers 404");
  expectNotFound(await A.client.get("/documents/not-a-uuid"), "A malformed document id answers 404");
});

// ---------------------------------------------------------------- portal

test("portal: unknown link 404 link_not_found; payload holds only what was published", async () => {
  expectError(await anon.portal("x".repeat(32)), 404, "link_not_found", "An unknown link answers 404 link_not_found");
  expectError(await anon.portal("short"), 404, "link_not_found", "A malformed link answers 404 link_not_found");
  const r = await anon.portal(ids.shareA);
  const p = expectOk(r, "GET /portal/:token is public");
  expectPortal(p);
  assert.equal(p.patient_first_name, "Harriet", "The portal shows the patient's first name only");
  assert.equal(p.clinic_name, A.clinicName, "The portal shows the clinic's name");
  assert.ok(p.practitioner_name.length > 0, "The portal shows the practitioner's name");
  assert.ok(p.plan && p.exercises.length > 0, "The published plan and its exercises are visible");
  assert.ok(p.timeline.length >= 1 && p.timeline.every((t) => t.summary.length > 0), "The timeline lists signed sessions with their visit summary");
  assert.ok(p.timeline.some((t) => t.summary === "We checked your knee today."), "The timeline shows the signed session's visit_summary");

  const json = JSON.stringify(p);
  const leaks = [
    [SURNAME, "the patient's surname"],
    [PATIENT_EMAIL, "the patient's email"],
    ["0411 111 111", "the patient's phone"],
    ["Edited by the practitioner", "clinical note text"],
    ["Retired teacher", "the patient's memory"],
    ["Warfarin", "the patient's memory (precautions)"],
    ["Check the knee flexion figure", "the needs_review list"],
    ["needs_review", "the needs_review key"],
    ["memory", "the memory key"],
    ['"note"', "a note"],
    ["Left knee OA", "the patient's condition"],
    ["share_token", "the share token"],
    [A.practitioner.email, "the practitioner's email"],
  ];
  if (ids.noteLineA) leaks.push([ids.noteLineA, "a line of the drafted note"]);
  for (const [needle, what] of leaks) assert.ok(!json.includes(needle), `The portal must never contain ${what} (found "${needle}" in the serialised answer)`);
});

test("portal: progress accepted; bad exercise and bad days rejected", async () => {
  const exerciseId = (await anon.portal(ids.shareA)).body.exercises[0].id;
  ids.exerciseA = exerciseId;
  const ok = expectOk(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(), done: true, pain: 3, comment: "Felt fine" }), "POST /portal/:token/progress records progress");
  assert.deepEqual(ok, { ok: true }, "Progress answers { ok: true }");
  expectOk(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(-2), done: false }), "Progress without pain or comment is accepted");
  expectOk(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(), done: true, pain: 2 }), "Progress for the same day replaces the earlier entry");
  expectError(await anon.portalProgress(ids.shareA, { exercise_id: "e-not-in-plan", day: today(), done: true }), 400, "bad_request", "Progress for an exercise not in the published plan answers 400");
  expectError(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(3), done: true }), 400, "bad_request", "Progress for a future day answers 400");
  expectError(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(-60), done: true }), 400, "bad_request", "Progress for a day long ago answers 400");
  expectError(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(), done: true, pain: 11 }), 400, "bad_request", "Pain must be 0 to 10");
  expectError(await anon.portalProgress(ids.shareA, { exercise_id: exerciseId, day: today(), done: "yes" }), 400, "bad_request", "done must be true or false");
  expectError(await anon.portalProgress("y".repeat(32), { exercise_id: exerciseId, day: today(), done: true }), 404, "link_not_found", "Progress on an unknown link answers 404");

  const p = expectOk(await anon.portal(ids.shareA), "The portal opens");
  const todays = p.progress.filter((g) => g.exercise_id === exerciseId && g.day === today());
  assert.equal(todays.length, 1, "One progress entry per exercise and day");
  assert.equal(todays[0].pain, 2, "The later entry for a day replaces the earlier one");
  assert.ok(!JSON.stringify(p.progress).includes("Felt fine"), "The portal's progress list carries no comments");
  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  detail.progress.forEach((g) => expectShape(g, { exercise_id: "string", day: "date", done: "boolean", pain: "number|null", comment: "string" }, "PatientDetail.progress[]"));
  assert.ok(detail.progress.some((g) => g.exercise_id === exerciseId && g.day === today(-2) && g.done === false), "The practitioner sees the patient's progress");
});

test("portal: rotating the share link kills the old one; unshare kills it", async () => {
  const old = ids.shareA;
  const fresh = expectOk(await A.client.share(ids.patientA), "POST /share makes a new link").share_token;
  assert.ok(typeof fresh === "string" && fresh.length >= 20, "A share token is long enough not to be guessed");
  assert.notEqual(fresh, old, "Each POST /share makes a new token");
  expectError(await anon.portal(old), 404, "link_not_found", "After a new link is made, the old link stops working");
  expectOk(await anon.portal(fresh), "The new link works");
  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  assert.equal(detail.patient.share_token, fresh, "PatientDetail.patient.share_token is the current link");
  expectOk(await A.client.del(`/patients/${ids.patientA}/share`), "DELETE /share removes the link");
  expectError(await anon.portal(fresh), 404, "link_not_found", "After unsharing, the link stops working");
  expectError(await anon.portalProgress(fresh, { exercise_id: ids.exerciseA, day: today(), done: true }), 404, "link_not_found", "After unsharing, progress on the link is refused");
  ids.shareA = expectOk(await A.client.share(ids.patientA), "POST /share works again").share_token;
});

// ---------------------------------------------------------------- videos

async function uploadVideo(client, path, body, readyPath) {
  const made = expectOk(await client.post(path, body), `POST ${path} gives an upload address`);
  expectShape(made, { video: "object", upload: "object" }, "video upload answer");
  assert.ok(UUID_RE.test(made.video.id), "video.id is a UUID");
  assert.ok(/^https?:\/\//.test(made.upload.url), "upload.url is an absolute URL");
  const put = await rawFetch(made.upload.url, { method: "PUT", headers: { "content-type": "video/webm" }, body: tinyWebm() });
  assert.ok(put.status >= 200 && put.status < 300, `A PUT of the file to upload.url with its content-type must succeed; got ${put.status} ${new TextDecoder().decode(put.bytes).slice(0, 200)}`);
  const ready = expectOk(await client.post(readyPath(made.video.id)), "Confirming an uploaded video works");
  return { id: made.video.id, ready };
}

test("videos: upload, ready, listed with a working URL, limits, delete", async () => {
  const exercise = ids.exerciseA;
  const notYet = expectOk(await A.client.post(`/patients/${ids.patientA}/videos`, { exercise_id: exercise, content_type: "video/webm", size_bytes: 571 }), "An upload address is given");
  expectError(await A.client.post(`/videos/${notYet.video.id}/ready`), 400, null, "Confirming a video before its file arrived answers 400");
  expectOk(await A.client.del(`/videos/${notYet.video.id}`), "A pending video can be deleted");

  const { id, ready } = await uploadVideo(A.client, `/patients/${ids.patientA}/videos`, { exercise_id: exercise, title: "Sit to stand demo", content_type: "video/webm", size_bytes: 571 }, (v) => `/videos/${v}/ready`);
  expectShape(ready.video, { id: "uuid", exercise_id: "string", title: "string", uploaded_by: "string", url: "string", created_at: "string" }, "ready video");
  assert.equal(ready.video.uploaded_by, "practitioner", "A video added by the practitioner says uploaded_by: practitioner");
  ids.videoA = id;
  const detail = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  const listed = detail.videos.find((v) => v.id === id);
  assert.ok(listed, "A ready video appears in PatientDetail.videos");
  expectShape(listed, { id: "uuid", exercise_id: "string", title: "string", uploaded_by: "string", url: "string", created_at: "string" }, "PatientDetail.videos[]");
  assert.equal(listed.exercise_id, exercise, "The video is attached to its exercise");
  const bytes = await rawFetch(listed.url);
  assert.equal(bytes.status, 200, `The video's signed URL must return the file; got ${bytes.status}`);
  assert.ok(bytes.bytes.length > 100, "The video's URL returns bytes");
  const portal = expectOk(await anon.portal(ids.shareA), "The portal opens");
  assert.ok(portal.exercises.find((e) => e.id === exercise)?.videos.some((v) => v.id === id), "A ready video of a published exercise shows on the portal");

  const v = (b) => A.client.post(`/patients/${ids.patientA}/videos`, { exercise_id: exercise, content_type: "video/webm", size_bytes: 1000, ...b });
  expectStatus(await v({ size_bytes: 41 * 1024 * 1024 }), [413, 400], "A video over 40 MB is refused");
  expectError(await v({ content_type: "image/gif" }), 400, "bad_request", "Only MP4, MOV or WebM videos are accepted");
  expectError(await v({ exercise_id: "e-not-in-plan" }), 400, "bad_request", "A video must belong to an exercise of the saved plan");
  expectError(await v({ size_bytes: 0 }), 400, "bad_request", "size_bytes must be at least 1");

  expectOk(await A.client.del(`/videos/${id}`), "DELETE /videos/:id deletes it");
  const after = expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works");
  assert.ok(!after.videos.some((x) => x.id === id), "A deleted video is no longer listed");
  expectNotFound(await A.client.del(`/videos/${id}`), "Deleting a deleted video answers 404");
  expectNotFound(await A.client.post("/videos/not-a-uuid/ready"), "A malformed video id answers 404");
});

test("videos: the patient uploads through the portal; 6 from the portal, 12 per patient", async () => {
  const portalUpload = await uploadVideo(anon, `/portal/${ids.shareA}/videos`, { exercise_id: ids.exerciseA, title: "My form", content_type: "video/webm", size_bytes: 571 }, (v) => `/portal/${ids.shareA}/videos/${v}/ready`);
  assert.deepEqual(portalUpload.ready, { ok: true }, "Confirming a portal upload answers { ok: true }");
  const portal = expectOk(await anon.portal(ids.shareA), "The portal opens");
  const shown = portal.exercises.find((e) => e.id === ids.exerciseA).videos.find((x) => x.id === portalUpload.id);
  assert.equal(shown?.uploaded_by, "patient", "A video the patient sent shows uploaded_by: patient");
  expectError(await anon.post(`/portal/${ids.shareA}/videos`, { exercise_id: "e-not-in-plan", content_type: "video/webm", size_bytes: 10 }), 400, "bad_request", "The patient can only add a video to an exercise of the published plan");
  expectNotFound(await anon.post(`/portal/${ids.shareA}/videos/${MISSING_ID}/ready`), "Confirming a video that is not the patient's answers 404");

  // Limits: five more from the portal (6 in all), then a seventh is refused.
  const slot = (client, path) => client.post(path, { exercise_id: ids.exerciseA, content_type: "video/webm", size_bytes: 1000 });
  for (let i = 0; i < 5; i++) expectOk(await slot(anon, `/portal/${ids.shareA}/videos`), `Portal upload ${i + 2} of 6 is accepted`);
  expectError(await slot(anon, `/portal/${ids.shareA}/videos`), 409, "video_limit", "At most 6 videos come through the portal");
  for (let i = 0; i < 6; i++) expectOk(await slot(A.client, `/patients/${ids.patientA}/videos`), `Practitioner upload ${i + 7} of 12 is accepted`);
  expectError(await slot(A.client, `/patients/${ids.patientA}/videos`), 409, "video_limit", "At most 12 videos per patient");
});

// ---------------------------------------------------------------- day summary

test("day summary: today's sessions, and an empty day", async () => {
  const r = expectOk(await A.client.post("/day-summary", { date: clinicToday() }), "POST /day-summary works");
  expectShape(r, { date: "date", summary: "object", sessions_count: "number" }, "day summary answer", { exact: true });
  expectShape(r.summary, SHAPES.daySummary, "DaySummary");
  r.summary.sessions.forEach((s) => expectShape(s, { patient_name: "string", one_line: "string" }, "DaySummary.sessions[]"));
  const mine = expectOk(await A.client.sessionsOn(clinicToday()), "GET /sessions works").sessions.length;
  assert.equal(r.sessions_count, mine, "sessions_count is the number of the caller's sessions that day");
  assert.equal(r.date, clinicToday(), "The answer names the date");
  const empty = expectOk(await A.client.post("/day-summary", { date: "2020-01-01" }), "POST /day-summary works for a day without sessions");
  assert.equal(empty.sessions_count, 0, "A day without sessions has sessions_count 0");
  expectShape(empty.summary, SHAPES.daySummary, "empty DaySummary");
  expectError(await A.client.post("/day-summary", { date: "monday" }), 400, "bad_request", "date must be YYYY-MM-DD");
});

// ---------------------------------------------------------------- organisation

/** The 6-digit code an authenticator app shows for a base32 key (RFC 6238: SHA-1, 30 seconds). */
test("organisation: settings, invites, own patients, front desk, schedule, hand-over and access off", async () => {
  const tag = randomTag(10);
  const password = `Pw-${randomTag(12)}`;
  const at = (hours) => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + hours * 3_600_000).toISOString();
  const range = `from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(72))}`;

  // Settings: safe defaults, owner-only changes.
  const clinic = expectOk(await A.client.get("/clinic"), "GET /clinic works");
  assert.deepEqual(clinic.clinic.settings, { own_patients_only: true, link_days: 30, idle_minutes: 30, join_code_on: false, transcript_days: 0, require_two_step: false, timezone: "Australia/Sydney", daily_audio_hours: 0 }, "A new clinic starts with the safe settings");
  const self = clinic.members.find((m) => m.id === A.practitioner.id);
  assert.equal(self.suspended, false, "members[].suspended says whether access is off");
  assert.equal(typeof self.patients, "number", "The owner sees how many patients each person has");
  expectError(await A.client.patch("/clinic", { settings: { link_days: 0 } }), 400, "bad_request", "A setting out of range answers 400");
  assert.equal(expectOk(await A.client.patch("/clinic", { settings: { link_days: 14 } }), "The owner can change a setting").clinic.settings.link_days, 14, "PATCH /clinic answers the changed settings");
  const detail = expectOk(await A.client.get(`/patients/${ids.patientA}`), "GET /patients/:id works");
  if (detail.patient.share_token) assert.equal(typeof detail.patient.share_expires_at, "string", "A patient link has an end date");

  // An invite is for one email address and works once.
  const email = `physio-invited-${tag}@example.test`;
  const invited = expectOk(await A.client.post("/clinic/invites", { email, role: "member" }), "The owner can invite a therapist");
  assert.match(invited.token, /^[A-Za-z0-9_-]{32,}$/, "POST /clinic/invites answers the link's token once");
  assert.ok(expectOk(await A.client.get("/clinic/invites"), "GET /clinic/invites works").invites.some((i) => i.email === email && i.token === undefined), "Open invites are listed without their tokens");
  expectError(await anon.post("/auth/signup", { name: "Someone Else", email: `physio-other-${tag}@example.test`, password, invite_token: invited.token }), 403, "invite_email", "An invite cannot be used with another email address");
  const joined = expectOk(await anon.post("/auth/signup", { name: "Invited Therapist", email, password, invite_token: invited.token }), "The invited address can sign up with the invite");
  assert.equal(joined.practitioner.role, "member", "The invite sets the role");
  assert.equal(joined.practitioner.clinic.id, A.practitioner.clinic.id, "The invite joins the inviting clinic");
  expectError(await anon.post("/auth/signup", { name: "Second Use", email: `physio-again-${tag}@example.test`, password, invite_token: invited.token }), 403, "bad_invite", "An invite works once");
  const T = createClient({ base: BASE, token: joined.session.access_token, onResult: countAuth });
  const therapistId = joined.practitioner.id;

  // A therapist sees only their own patients; the owner sees everyone's.
  assert.ok(!expectOk(await T.get("/patients"), "A therapist can list patients").patients.some((p) => p.id === ids.patientA), "A therapist does not see another therapist's patients in the list");
  expectError(await T.get(`/patients/${ids.patientA}`), 404, "not_found", "Another therapist's patient answers 404");
  if (detail.sessions[0]) expectError(await T.get(`/sessions/${detail.sessions[0].id}`), 404, "not_found", "A session of another therapist's patient answers 404");
  expectError(await T.post("/sessions", { patient_id: ids.patientA, mode: "dictation", format_id: "initial" }), 404, "not_found", "A therapist cannot start a session for a patient they cannot open");
  expectError(await T.post(`/patients/${ids.patientA}/share`), 404, "not_found", "A therapist cannot make a link for a patient they cannot open");
  const own = expectOk(await T.post("/patients", { name: `Own Patient ${tag}` }), "A therapist can add a patient").patient;
  assert.equal(own.practitioner_id, therapistId, "A therapist's new patient is their own");
  assert.ok(expectOk(await A.client.get("/patients"), "GET /patients works").patients.some((p) => p.id === own.id), "The owner sees every therapist's patients");
  expectOk(await A.client.get(`/patients/${own.id}`), "The owner can open any therapist's patient");
  expectError(await T.patch(`/patients/${own.id}`, { practitioner_id: A.practitioner.id }), 403, "forbidden", "A therapist cannot move a patient to another therapist");
  expectError(await T.get("/clinic/activity"), 403, "forbidden", "Only the owner reads the activity log");
  expectError(await T.post("/clinic/invites", { email: `physio-x-${tag}@example.test` }), 403, "forbidden", "Only the owner invites people");

  // Schedule.
  const visit = expectOk(await T.post("/appointments", { patient_id: own.id, starts_at: at(26), minutes: 30, kind: "first", note: "Bring the referral" }), "A therapist can book a visit").visit;
  assert.equal(visit.state, "booked", "A new visit is booked");
  assert.equal(visit.practitioner.id, therapistId, "A therapist books in their own diary");
  assert.equal(visit.patient.name, own.name, "A visit carries the patient's name");
  expectError(await T.post("/appointments", { patient_id: own.id, starts_at: new Date(Date.parse(at(26)) + 15 * 60_000).toISOString() }), 409, "slot_taken", "A clashing visit answers 409 slot_taken");
  expectError(await T.post("/appointments", { patient_id: ids.patientA, starts_at: at(30) }), 404, "not_found", "A therapist cannot book for a patient they cannot open");
  expectError(await T.post("/appointments", { patient_id: own.id, starts_at: "tomorrow at nine" }), 400, "bad_request", "A start without a date, time and time zone answers 400");
  assert.ok(expectOk(await T.get(`/appointments?${range}`), "GET /appointments works").visits.some((v) => v.id === visit.id), "A therapist's diary lists their visit");
  expectError(await T.get(`/appointments?${range}&practitioner=${A.practitioner.id}`), 403, "forbidden", "A therapist cannot read another person's diary");
  assert.ok(expectOk(await A.client.get(`/appointments?${range}&practitioner=all`), "The owner can read everyone's diary").visits.some((v) => v.id === visit.id), "The owner sees every therapist's visits");
  const day = expectOk(await T.get(`/today?${range}`), "GET /today works");
  assert.ok(day.visits.some((v) => v.id === visit.id), "/today lists the day's visits");
  assert.equal(day.next?.patient?.id, own.id, "/today describes the next patient");
  assert.equal(typeof day.counts.notes_to_sign, "number", "/today counts the notes to sign");
  const started = expectOk(await T.post("/sessions", { patient_id: own.id, mode: "dictation", format_id: "initial", appointment_id: visit.id }), "A session can be started from a visit").session;
  const linked = expectOk(await T.get(`/appointments?${range}`), "GET /appointments works").visits.find((v) => v.id === visit.id);
  assert.equal(linked.session_id, started.id, "The visit is tied to its session");
  assert.equal(linked.state, "to_sign", "A visit with an unsigned session is a note to sign");
  assert.equal(expectOk(await T.patch(`/appointments/${visit.id}`, { status: "cancelled" }), "A visit can be cancelled").visit.state, "cancelled", "A cancelled visit says so");

  // The front desk: the schedule and contact details, nothing clinical.
  const deskEmail = `physio-desk-${tag}@example.test`;
  const deskInvite = expectOk(await A.client.post("/clinic/invites", { email: deskEmail, role: "front_desk" }), "The owner can invite a front desk person");
  const desk = expectOk(await anon.post("/auth/signup", { name: "Front Desk", email: deskEmail, password, invite_token: deskInvite.token }), "The front desk person can sign up");
  assert.equal(desk.practitioner.role, "front_desk", "The invite sets the front desk role");
  const D = createClient({ base: BASE, token: desk.session.access_token, onResult: countAuth });
  const deskList = expectOk(await D.get("/patients"), "The front desk can list patients").patients;
  assert.ok(deskList.some((p) => p.id === ids.patientA), "The front desk sees every patient's name");
  assert.ok(deskList.every((p) => p.condition === null), "The front desk does not see what patients are treated for");
  expectError(await D.get(`/patients/${ids.patientA}`), 403, "forbidden", "The front desk cannot open a patient's record");
  expectError(await D.post("/sessions", { patient_id: ids.patientA, mode: "dictation", format_id: "initial" }), 403, "forbidden", "The front desk cannot start a session");
  expectError(await D.get("/formats"), 403, "forbidden", "The front desk cannot reach clinical routes");
  expectError(await D.post("/patients/sample"), 403, "forbidden", "The front desk cannot make a practice patient");
  expectOk(await D.post("/feedback", { text: "The schedule is easy to read.", page: "/schedule" }), "The front desk can send feedback");
  expectError(await T.get("/clinic/export"), 403, "forbidden", "Only the owner can download the whole clinic");
  expectError(await T.post("/clinic/close", { confirm: "anything" }), 403, "forbidden", "Only the owner can close the clinic");
  expectError(await D.post("/patients", { name: `Desk Patient ${tag}` }), 400, "bad_request", "The front desk must name the patient's therapist");
  const deskPatient = expectOk(await D.post("/patients", { name: `Desk Patient ${tag}`, phone: "0400 000 000", condition: "Knee pain", practitioner_id: therapistId }), "The front desk can add a patient for a therapist").patient;
  assert.equal(deskPatient.memory, undefined, "The front desk gets contact details back, not the record");
  expectError(await D.patch(`/patients/${deskPatient.id}`, { condition: "Knee pain" }), 403, "forbidden", "The front desk cannot change clinical fields");
  assert.equal(expectOk(await D.patch(`/patients/${deskPatient.id}`, { phone: "0400 111 222" }), "The front desk can change contact details").patient.phone, "0400 111 222", "PATCH answers the new contact details");
  assert.equal(expectOk(await T.get(`/patients/${deskPatient.id}`), "The therapist can open the patient the front desk added").patient.condition, null, "A condition sent by the front desk is not stored");
  expectError(await D.post("/appointments", { patient_id: deskPatient.id, starts_at: at(28) }), 400, "bad_request", "The front desk must choose the therapist for a visit");
  const booked = expectOk(await D.post("/appointments", { patient_id: deskPatient.id, practitioner_id: therapistId, starts_at: at(28) }), "The front desk can book for a therapist").visit;
  assert.equal(booked.practitioner.id, therapistId, "The visit is in the chosen therapist's diary");
  expectOk(await D.del(`/appointments/${booked.id}`), "The front desk can remove a visit");

  // Files on a record, and the whole record as one document.
  const pdf = new TextEncoder().encode("%PDF-1.4\n% a test file\n");
  expectError(await A.client.post(`/patients/${ids.patientA}/files`, { name: "setup.exe", content_type: "application/x-msdownload", size_bytes: 10 }), 400, "bad_request", "Only PDF, Word and image files are accepted");
  expectError(await D.post(`/patients/${ids.patientA}/files`, { name: "x.pdf", content_type: "application/pdf", size_bytes: 10 }), 403, "forbidden", "The front desk cannot add files to a record");
  const slot = expectOk(await A.client.post(`/patients/${ids.patientA}/files`, { name: "MRI report.pdf", content_type: "application/pdf", size_bytes: pdf.length }), "An upload address is given for a file").file;
  expectError(await A.client.post(`/files/${slot.id}/ready`), 400, null, "Confirming a file before it arrived answers 400");
  const put = await rawFetch(slot.upload_url, { method: "PUT", headers: { "content-type": "application/pdf" }, body: pdf });
  assert.ok(put.status >= 200 && put.status < 300, `A PUT of the file to its upload address must succeed; got ${put.status}`);
  const listed = expectOk(await A.client.post(`/files/${slot.id}/ready`), "Confirming an uploaded file works").files.find((f) => f.id === slot.id);
  assert.ok(listed && listed.name === "MRI report.pdf" && /^https?:\/\//.test(listed.url), "The file is listed with its name and a link");
  assert.equal((await rawFetch(listed.url)).status, 200, "The file's link downloads it");
  assert.ok(expectOk(await A.client.patient(ids.patientA), "GET /patients/:id works").files.some((f) => f.id === slot.id), "PatientDetail lists the file");
  expectError(await T.del(`/files/${slot.id}`), 404, "not_found", "Another therapist cannot reach the file");
  const record = expectOk(await A.client.get(`/patients/${ids.patientA}/export`), "The owner can download a patient's whole record");
  expectShape(record, { exported_at: "string", patient: "object", sessions: "array", documents: "array", files: "array", visits: "array" }, "exported record");
  assert.ok(record.sessions.length >= 1 && record.sessions.every((x) => typeof x.transcript === "string"), "The record holds each session with its transcript");
  assert.equal(record.patient.share_token, undefined, "The exported record does not carry the patient link");
  expectError(await T.get(`/patients/${ids.patientA}/export`), 404, "not_found", "A therapist cannot export another therapist's patient");
  expectOk(await A.client.del(`/files/${slot.id}`), "A file can be deleted");

  // Activity log.
  const log = expectOk(await A.client.get("/clinic/activity"), "The owner can read the activity log");
  for (const action of ["invite.create", "patient.view", "visit.create", "file.create", "patient.export"]) assert.ok(log.entries.some((e) => e.action === action), `The activity log records ${action}`);
  assert.ok(log.entries.every((e) => typeof e.at === "string" && "who" in e), "Each entry says when and who");

  // Passwords: a one-hour link from the owner, and changing your own.
  const fresh = `Pw-${randomTag(12)}`;
  const newest = `Pw-${randomTag(12)}`;
  expectError(await T.post(`/clinic/members/${A.practitioner.id}/reset`), 403, "forbidden", "Only the owner makes reset links");
  expectError(await A.client.post(`/clinic/members/${A.practitioner.id}/reset`), 400, "bad_request", "An owner changes their own password in their profile");
  const reset = expectOk(await A.client.post(`/clinic/members/${therapistId}/reset`), "The owner can make a reset link for a person");
  expectError(await anon.post("/auth/reset", { token: "x".repeat(32), password: fresh }), 403, "bad_reset", "An unknown reset link is refused");
  expectError(await anon.post("/auth/reset", { token: reset.token, password: "short" }), 400, "bad_request", "A short new password answers 400");
  expectOk(await anon.post("/auth/reset", { token: reset.token, password: fresh }), "The link sets a new password");
  expectError(await anon.post("/auth/reset", { token: reset.token, password: newest }), 403, "bad_reset", "A reset link works once");
  expectError(await T.get("/me"), 401, "unauthorised", "A new password ends the sessions that were open under the old one");
  const again = expectOk(await anon.post("/auth/login", { email, password: fresh }), "The new password signs in");
  const T2 = createClient({ base: BASE, token: again.session.access_token, onResult: countAuth });
  expectError(await T2.patch("/me/password", { current_password: "not-the-password", new_password: newest }), 403, "bad_password", "Changing a password needs the current one");
  expectOk(await T2.patch("/me/password", { current_password: fresh, new_password: newest }), "A person can change their own password");
  const T3 = createClient({ base: BASE, token: expectOk(await anon.post("/auth/login", { email, password: newest }), "The changed password signs in").session.access_token, onResult: countAuth });

  // Two-step sign-in with an authenticator app.
  const setup = expectOk(await T3.post("/me/two-step"), "A person can start setting up two-step sign-in");
  assert.match(setup.secret, /^[A-Z2-7]+=*$/, "The answer carries the key for the authenticator app");
  assert.ok(setup.qr.startsWith("data:image/svg+xml"), "The answer carries a QR code");
  const wrong = totp(setup.secret) === "000000" ? "111111" : "000000";
  expectError(await T3.post("/me/two-step/confirm", { factor_id: setup.factor_id, code: wrong }), 403, "bad_code", "A wrong code does not turn it on");
  const on = expectOk(await T3.post("/me/two-step/confirm", { factor_id: setup.factor_id, code: totp(setup.secret) }), "The right code turns two-step sign-in on");
  assert.equal(on.practitioner.two_step, true, "The person is marked as having two-step sign-in");
  expectOk(await createClient({ base: BASE, token: on.session.access_token }).get("/me"), "The session that gave the code keeps working");
  assert.equal(expectOk(await A.client.get("/clinic"), "GET /clinic works").members.find((m) => m.id === therapistId).two_step, true, "The owner sees who has two-step sign-in on");
  const half = expectOk(await anon.post("/auth/login", { email, password: newest }), "The password is accepted as the first step");
  assert.equal(half.mfa_required, true, "The answer says a code is still needed");
  const weak = createClient({ base: BASE, token: half.session.access_token });
  expectError(await weak.get("/me"), 401, "mfa_required", "A session that has not given the code opens nothing");
  expectError(await weak.post("/auth/mfa/verify", { code: "12" }), 400, "bad_request", "A code is six digits");
  await sleep(30_000 - (Date.now() % 30_000) + 1_000); // a code is good once: wait for the next one
  const full = expectOk(await weak.post("/auth/mfa/verify", { code: totp(setup.secret) }), "The code finishes the sign-in");
  expectOk(await createClient({ base: BASE, token: full.session.access_token }).get("/me"), "After the code, the app opens");
  expectOk(await A.client.post(`/clinic/members/${therapistId}/two-step-off`), "The owner can turn a person's two-step sign-in off, for a lost phone");
  const plain = expectOk(await anon.post("/auth/login", { email, password: newest }), "With two-step off, the password signs in");
  assert.equal(plain.mfa_required, undefined, "No code is asked for once it is off");
  const T4 = createClient({ base: BASE, token: plain.session.access_token, onResult: countAuth });

  // Hand-over, then access off.
  expectError(await A.client.patch(`/clinic/members/${A.practitioner.id}`, { suspended: true }), 409, "own_access", "An owner cannot turn off their own access");
  expectError(await A.client.patch(`/clinic/members/${therapistId}`, { role: "front_desk" }), 409, "has_patients", "A therapist with patients cannot become front desk until they are handed over");
  assert.ok(expectOk(await A.client.post(`/clinic/members/${therapistId}/handover`, { to: A.practitioner.id }), "The owner can hand a therapist's patients to another").moved >= 2, "Hand-over says how many patients moved");
  expectError(await T4.get(`/patients/${own.id}`), 404, "not_found", "After a hand-over the first therapist no longer sees the patient");
  const off = expectOk(await A.client.patch(`/clinic/members/${therapistId}`, { suspended: true }), "The owner can turn a person's access off");
  assert.equal(off.members.find((m) => m.id === therapistId).suspended, true, "The person is listed as off");
  // The sign-in service refuses a person whose access is off before this backend is asked, so the
  // answer is the same as for a wrong password and tells a stranger nothing about the account.
  const refused = await anon.post("/auth/login", { email, password: newest });
  expectStatus(refused, [401, 403], "A person whose access is off cannot sign in");
  assert.ok(!refused.body?.session, "A refused sign-in must not answer a session");
});

test("two-step sign-in can be required of everyone in a clinic", async () => {
  const C = await createSignedInAccount(BASE, { onResult: countAuth });
  const turnOn = { settings: { require_two_step: true } };
  expectError(await C.client.patch("/clinic", turnOn), 409, "two_step_first", "An owner must set up two-step sign-in before requiring it of everyone");
  const mine = expectOk(await C.client.post("/me/two-step"), "The owner starts setting it up");
  const strong = expectOk(await C.client.post("/me/two-step/confirm", { factor_id: mine.factor_id, code: totp(mine.secret) }), "The owner turns it on for themselves");
  const owner = createClient({ base: BASE, token: strong.session.access_token, onResult: countAuth });
  assert.equal(expectOk(await owner.patch("/clinic", turnOn), "The owner can now require it of everyone").clinic.settings.require_two_step, true, "The setting is on");

  const email = `physio-must-${randomTag(10)}@example.test`;
  const invite = expectOk(await owner.post("/clinic/invites", { email }), "The owner invites a therapist");
  const joined = expectOk(await anon.post("/auth/signup", { name: "New Therapist", email, password: `Pw-${randomTag(12)}`, invite_token: invite.token }), "The therapist signs up");
  const fresh = createClient({ base: BASE, token: joined.session.access_token, onResult: countAuth });
  expectError(await fresh.get("/patients"), 403, "two_step_needed", "Without two-step sign-in the app's routes are closed");
  expectError(await fresh.post("/patients", { name: "Should not exist" }), 403, "two_step_needed", "…for writing as well as reading");
  expectOk(await fresh.get("/me"), "The person's own profile stays open");
  assert.equal(expectOk(await fresh.get("/clinic"), "The clinic's settings stay open").clinic.settings.require_two_step, true, "…so the app can say what is required");
  const theirs = expectOk(await fresh.post("/me/two-step"), "Setting it up stays open");
  const done = expectOk(await fresh.post("/me/two-step/confirm", { factor_id: theirs.factor_id, code: totp(theirs.secret) }), "The therapist sets it up");
  expectOk(await createClient({ base: BASE, token: done.session.access_token }).get("/patients"), "After setting it up, the app opens");
});

test("outcome measures: recorded in clinic, scored by the patient, kept with the record", async () => {
  const C = await createSignedInAccount(BASE, { onResult: countAuth });
  const patient = expectOk(await C.client.post("/patients", { name: `Outcome Patient ${randomTag(6)}` }), "A patient can be added").patient;
  const at = `/patients/${patient.id}/outcomes`;
  expectError(await C.client.post(at, { measure: "mood", score: 3 }), 400, "bad_request", "An unknown measure answers 400");
  expectError(await C.client.post(at, { measure: "pain", score: 11 }), 400, "bad_request", "Pain is 0 to 10");
  expectError(await C.client.post(at, { measure: "activities", items: [] }), 400, "bad_request", "Activities need at least one item");
  expectError(await C.client.post(at, { measure: "activities", items: Array.from({ length: 6 }, (_, i) => ({ label: `Activity ${i}`, score: 5 })) }), 400, "bad_request", "At most five activities");
  expectError(await C.client.post(at, { measure: "pain", score: 4, recorded_on: today(30) }), 400, "bad_request", "A record cannot be dated in the future");
  const first = expectOk(await C.client.post(at, { measure: "activities", recorded_on: today(-14), items: [{ label: "Walking the dog for 30 minutes", score: 3 }, { label: "Stairs without the rail", score: 4 }] }), "Activities can be recorded").outcomes;
  assert.equal(first.length, 1, "The answer lists the patient's records");
  assert.equal(first[0].score, 3.5, "The score is the average of the activities");
  assert.equal(first[0].source, "clinic", "A record made by the therapist says so");
  const withPain = expectOk(await C.client.post(at, { measure: "pain", score: 6 }), "A pain score can be recorded").outcomes;
  assert.equal(withPain.find((o) => o.measure === "pain").recorded_on, clinicToday(), "A record with no date is dated today where the clinic is");
  assert.equal(expectOk(await C.client.get(`/patients/${patient.id}`), "GET /patients/:id works").outcomes.length, 2, "PatientDetail lists the outcome records");

  // The patient scores the same activities on their page, once the plan is shared.
  const link = expectOk(await C.client.post(`/patients/${patient.id}/share`), "A patient link can be made").share_token;
  assert.deepEqual(expectOk(await anon.get(`/portal/${link}`), "The patient page opens").activities, { labels: [], history: [] }, "Nothing is asked of the patient before the plan is shared");
  expectError(await anon.post(`/portal/${link}/outcomes`, { scores: [5, 5] }), 400, "bad_request", "Scores are refused before the plan is shared");
  expectOk(await C.client.put(`/patients/${patient.id}/plan`, { plan: { diagnosis: "Knee pain", goals: [{ text: "Walk the dog", status: "active" }], exercises: [] } }), "A plan can be saved");
  expectOk(await C.client.post(`/patients/${patient.id}/plan/publish`, { published: true }), "The plan can be shared");
  const page = expectOk(await anon.get(`/portal/${link}`), "The patient page opens").activities;
  assert.deepEqual(page.labels, ["Walking the dog for 30 minutes", "Stairs without the rail"], "The patient is asked about the activities the clinic recorded");
  expectError(await anon.post(`/portal/${link}/outcomes`, { scores: [5] }), 400, "bad_request", "Every activity must be scored");
  expectError(await anon.post(`/portal/${link}/outcomes`, { scores: [5, 12] }), 400, "bad_request", "Scores are 0 to 10");
  assert.equal(expectOk(await anon.post(`/portal/${link}/outcomes`, { scores: [6, 7] }), "The patient can send their scores").score, 6.5, "The answer gives the average");
  expectOk(await anon.post(`/portal/${link}/outcomes`, { scores: [7, 8] }), "A second go the same day replaces the first");
  const all = expectOk(await C.client.get(`/patients/${patient.id}`), "GET /patients/:id works").outcomes;
  const fromPatient = all.filter((o) => o.source === "patient");
  assert.equal(fromPatient.length, 1, "The patient has one record a day");
  assert.equal(fromPatient[0].score, 7.5, "The later scores replaced the earlier ones");
  assert.equal(fromPatient[0].recorded_on, clinicToday(), "The patient's record is dated by the clinic's day, not the device's");
  assert.deepEqual(fromPatient[0].items.map((i) => i.label), page.labels, "The patient's record carries the clinic's activity names");
  assert.equal(expectOk(await C.client.get(`/patients/${patient.id}/export`), "The record can be downloaded").outcomes.length, 3, "The downloaded record holds the outcome records");

  // Another clinic cannot reach them.
  expectError(await B.client.del(`/outcomes/${fromPatient[0].id}`), 404, "not_found", "Another clinic cannot delete the record");
  expectError(await B.client.post(at, { measure: "pain", score: 1 }), 404, "not_found", "Another clinic cannot add a record");
  expectOk(await C.client.del(`/outcomes/${fromPatient[0].id}`), "A record can be deleted");
  assert.equal(expectOk(await C.client.get(`/patients/${patient.id}`), "GET /patients/:id works").outcomes.length, 2, "The deleted record is gone");
});

test("running the service: practice patient, feedback, whole-clinic download, closing the clinic", async () => {
  const health = expectOk(await createClient({ base: BASE }).get("/health"), "GET /health works");
  assert.ok(health.errors_last_hour === null || Number.isInteger(health.errors_last_hour), "/health says how many server errors were logged in the last hour");

  const C = await createSignedInAccount(BASE, { onResult: countAuth });
  // Practice patient: invented, one for each person, an ordinary record in every other way.
  const made = expectOk(await C.client.post("/patients/sample"), "A practice patient can be made");
  assert.equal(made.created, true, "The first call makes it");
  assert.equal(made.patient.sample, true, "The record says it is a practice patient");
  assert.match(made.patient.condition, /invented/i, "Its main problem says the record is invented");
  const again = expectOk(await C.client.post("/patients/sample"), "Asking again works");
  assert.equal(again.created, false, "Asking again makes no second one");
  assert.equal(again.patient.id, made.patient.id, "The same practice patient comes back");
  assert.equal(again.session_id, made.session_id, "With the same session");
  const draft = expectOk(await C.client.get(`/sessions/${made.session_id}`), "The practice session opens").session;
  assert.equal(draft.status, "drafted", "The practice session has a draft note waiting to be signed");
  assert.ok(draft.note.sections.some((s) => s.lines.length), "The draft note has content");
  assert.ok(draft.segments.length === 1 && draft.segments[0].text.length > 50, "The practice session has a transcript");
  expectOk(await C.client.post(`/sessions/${made.session_id}/sign`), "The practice note can be signed like any other");
  const real = expectOk(await C.client.post("/patients", { name: `Export Patient ${randomTag(6)}`, condition: "Shoulder pain" }), "A patient can be added").patient;
  assert.equal(real.sample, false, "An ordinary patient is not marked as practice");

  // Feedback.
  expectError(await C.client.post("/feedback", { text: " " }), 400, "bad_request", "Empty feedback answers 400");
  expectError(await C.client.post("/feedback", {}), 400, "bad_request", "Feedback needs text");
  expectOk(await C.client.post("/feedback", { text: "The draft note missed the exercises.", page: "/sessions/:id" }), "Feedback is accepted");

  // Everything the clinic holds, in pages.
  const all = expectOk(await C.client.get("/clinic/export"), "The owner can download the whole clinic");
  expectShape(all, { total: "number", offset: "number", patients: "array", people: "array", clinic: "object", exported_at: "string", exported_by: "string" }, "clinic export");
  assert.equal(all.total, 2, "Both patients are counted");
  assert.equal(all.next_offset, null, "A small clinic fits in one page");
  assert.equal(all.people.length, 1, "The clinic's people are listed");
  assert.equal(all.people[0].email, C.account.email, "With their email address");
  const sampleOut = all.patients.find((x) => x.patient.id === made.patient.id);
  assert.ok(sampleOut && sampleOut.sessions.length === 1 && sampleOut.sessions[0].transcript.length > 50, "Each patient comes with sessions and transcripts");
  assert.ok(sampleOut.sessions[0].signed_at, "And with what was signed");
  assert.equal(sampleOut.patient.share_token, undefined, "The private link is left out");
  const later = expectOk(await C.client.get("/clinic/export?offset=2"), "A page past the end works");
  assert.deepEqual([later.patients.length, later.next_offset, later.people], [0, null, undefined], "It is empty and carries no clinic header");

  // Closing the clinic deletes everything and ends every sign-in.
  const clinicName = expectOk(await C.client.get("/clinic"), "GET /clinic works").clinic.name;
  expectError(await C.client.post("/clinic/close", {}), 400, "bad_request", "Closing needs the clinic's name");
  expectError(await C.client.post("/clinic/close", { confirm: clinicName + " x" }), 400, "bad_request", "A wrong name closes nothing");
  expectOk(await C.client.get(`/patients/${real.id}`), "The patient is still there after a refused close");
  const closed = expectOk(await C.client.post("/clinic/close", { confirm: `  ${clinicName.toUpperCase()} ` }), "The owner can close the clinic by typing its name");
  assert.equal(closed.closed, true, "The answer says it is closed");
  const after = await C.client.get("/me");
  assert.equal(after.status, 401, `A closed clinic's sign-in no longer works; got ${after.status}`);
  const back = await createClient({ base: BASE, onResult: countAuth }).post("/auth/login", { email: C.account.email, password: C.account.password });
  assert.ok(back.status === 400 || back.status === 401, `The account cannot sign in again; got ${back.status}`);
});

test("google sign-in: the provider check answers, and a code that Google did not give is refused", async () => {
  const providers = expectOk(await anon.get("/auth/providers"), "GET /auth/providers works without signing in");
  assert.equal(typeof providers.google, "boolean", "It says whether Google sign-in is switched on");
  assert.match(providers.authorize_url, /^https?:\/\/.+\/authorize$/, "It says where the browser goes to start");
  const verifier = "v".repeat(64);
  expectError(await anon.post("/auth/google", { code: "not-a-real-code", code_verifier: verifier }), 400, "google_failed", "A made-up code is refused");
  expectError(await anon.post("/auth/google", { code: "not-a-real-code" }), 400, "google_failed", "A code without the browser's secret is refused");
  expectError(await anon.post("/auth/google", {}), 400, "google_failed", "Nothing at all is refused");
  expectError(await A.client.post("/me/google", { code: "not-a-real-code", code_verifier: verifier }), 400, "google_failed", "Connecting with a made-up code is refused");
  expectError(await anon.post("/me/google", { code: "x", code_verifier: verifier }), 401, "unauthorised", "Connecting needs a signed-in person");
  expectError(await anon.post("/auth/google/finish", { clinic_name: "No Session Clinic" }), 401, "unauthorised", "Starting a clinic needs the session Google sign-in gave");
  expectError(await A.client.post("/auth/google/finish", { clinic_name: "Second Clinic" }), [403, 409], null, "A person who already has an account cannot start another through this route");
  const me = expectOk(await A.client.get("/me"), "GET /me works").practitioner;
  assert.equal(me.google, false, "An account made with a password does not accept Google until its owner connects it");
});

// ---------------------------------------------------------------- tenancy

test("tenancy: clinic B gets 404 on every read, update, delete and sub-route of clinic A's records", async () => {
  // A fresh set of A's records, so nothing earlier (signing, deleting) hides a leak.
  const pat = expectOk(await A.client.createPatient({ name: "Tenancy Target", condition: "Clinic A only" }), "POST /patients works").patient;
  const ses = expectOk(await A.client.createSession({ patient_id: pat.id, mode: "dictation", format_id: "followup" }), "POST /sessions works").session;
  expectOk(await A.client.transcribe(ses.id, { seq: 0, start: 0, dur: 2, wav: CHUNK }), "transcribe works");
  expectOk(await A.client.writeNote(ses.id), "note works");
  const plan = expectOk(await A.client.generatePlan(pat.id), "plan generate works").plan;
  expectOk(await A.client.publishPlan(pat.id, true), "publish works");
  const doc = expectOk(await A.client.post(`/patients/${pat.id}/documents`, { type: "gp_letter" }), "document works").document;
  const vid = expectOk(await A.client.post(`/patients/${pat.id}/videos`, { exercise_id: plan.exercises[0].id, content_type: "video/webm", size_bytes: 571 }), "video slot works").video;
  const put = await rawFetch((await A.client.post(`/patients/${pat.id}/videos`, { exercise_id: plan.exercises[0].id, content_type: "video/webm", size_bytes: 571 })).body.upload.url, { method: "PUT", headers: { "content-type": "video/webm" }, body: tinyWebm() });
  assert.ok(put.status < 300, "upload works");
  const fmt = ids.formatA;
  const b = B.client;
  const plain = { name: "Taken over by B" };

  const attempts = [
    ["GET", `/patients/${pat.id}`], ["PATCH", `/patients/${pat.id}`, plain], ["PATCH", `/patients/${pat.id}`, { memory: { summary: "B wrote this" } }], ["PATCH", `/patients/${pat.id}`, { archived: true }],
    ["POST", `/patients/${pat.id}/plan/generate`], ["PUT", `/patients/${pat.id}/plan`, { plan: { diagnosis: "B" } }], ["POST", `/patients/${pat.id}/plan/publish`, { published: false }],
    ["POST", `/patients/${pat.id}/exercises/describe`, { name: "Squat" }], ["POST", `/patients/${pat.id}/documents`, { type: "gp_letter" }],
    ["POST", `/patients/${pat.id}/share`], ["DELETE", `/patients/${pat.id}/share`],
    ["POST", `/patients/${pat.id}/videos`, { exercise_id: plan.exercises[0].id, content_type: "video/webm", size_bytes: 10 }],
    ["GET", `/sessions/${ses.id}`], ["PATCH", `/sessions/${ses.id}`, { visit_summary: "B" }], ["POST", `/sessions/${ses.id}/assist`], ["POST", `/sessions/${ses.id}/note`],
    ["POST", `/sessions/${ses.id}/sign`],
    ["GET", `/documents/${doc.id}`], ["PATCH", `/documents/${doc.id}`, { body: "B" }],
    ["POST", `/videos/${vid.id}/ready`],
    ["PATCH", `/formats/${fmt}`, { name: "B" }],
  ];
  for (const [method, path, json] of attempts) {
    expectNotFound(await b.request(method, path, json === undefined ? {} : { json }), `Clinic B: ${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} on clinic A's record`);
  }
  expectNotFound(await b.transcribe(ses.id, { seq: 5, start: 10, dur: 2, wav: CHUNK }), "Clinic B: transcribe into clinic A's session");
  expectNotFound(await b.createSession({ patient_id: pat.id, mode: "dictation", format_id: "followup" }), "Clinic B cannot create a session for clinic A's patient");
  expectNotFound(await b.createSession({ patient_id: pat.id, mode: "live", format_id: "followup", consent: { given: true } }), "Clinic B cannot create a live session for clinic A's patient");
  expectError(await b.createSession({ patient_id: expectOk(await b.createPatient({ name: "B patient" }), "B can create its own patient").patient.id, mode: "dictation", format_id: fmt }), 400, "bad_request", "Clinic B cannot use clinic A's custom note format");

  // B's lists never contain A's records.
  const bPatients = expectOk(await b.patients(), "B lists its patients").patients;
  assert.ok(!bPatients.some((p) => p.id === pat.id || p.id === ids.patientA || p.id === ids.patientA2), "Clinic B's patient list never contains clinic A's patients");
  assert.equal(expectOk(await b.patients("Tenancy"), "B searches").patients.length, 0, "Clinic B's search never finds clinic A's patients");
  assert.equal(expectOk(await b.patients("Harriet"), "B searches").patients.length, 0, "Clinic B's search never finds clinic A's patients");
  assert.ok(!expectOk(await b.get("/patients", { query: { archived: 1 } }), "B lists with archived=1").patients.some((p) => p.id === pat.id), "Clinic B's list with archived patients never contains clinic A's");
  assert.ok(!expectOk(await b.sessionsOn(today()), "B lists sessions").sessions.some((s) => s.id === ses.id), "Clinic B's session list never contains clinic A's sessions");
  assert.ok(!expectOk(await b.get("/formats"), "B lists formats").formats.some((f) => f.id === fmt), "Clinic B's formats never include clinic A's custom format");
  const bClinic = expectOk(await b.get("/clinic"), "B reads its clinic");
  assert.ok(!bClinic.members.some((m) => m.id === A.practitioner.id), "Clinic B's member list never contains clinic A's practitioner");
  assert.equal(expectOk(await b.post("/day-summary", { date: today() }), "B day summary").sessions_count, 0, "Clinic B's day summary never counts clinic A's sessions");

  // B cannot point its plan at A's video, or draft from A's session.
  const bPat = bPatients[0] ?? expectOk(await b.patients(), "B lists").patients[0];
  const bPlan = expectOk(await b.savePlan(bPat.id, { exercises: [{ id: "e1", name: "Borrowed video", video_id: vid.id }] }), "B saves its own plan");
  assert.equal(bPlan.plan.exercises[0].video_id, null, "Clinic B cannot attach clinic A's video to its plan (video_id becomes null)");
  expectNotFound(await b.post(`/patients/${bPat.id}/documents`, { type: "gp_letter", session_id: ses.id }), "Clinic B cannot draft a document from clinic A's session");

  // Deletes last, so that a leak in a delete cannot hide a leak in a read.
  for (const path of [`/documents/${doc.id}`, `/videos/${vid.id}`, `/sessions/${ses.id}`, `/formats/${fmt}`, `/patients/${pat.id}`]) {
    expectNotFound(await b.del(path), `Clinic B: DELETE ${path.replace(/[0-9a-f-]{36}/g, ":id")} on clinic A's record`);
  }

  // A's records are untouched.
  const check = expectOk(await A.client.patient(pat.id), "Clinic A's patient still exists after clinic B's attempts");
  assert.equal(check.patient.name, "Tenancy Target", "Clinic B's attempts did not change clinic A's patient");
  assert.equal(check.patient.archived, false, "Clinic B's attempts did not archive clinic A's patient");
  assert.equal(check.published, true, "Clinic B's attempts did not unpublish clinic A's plan");
  assert.equal(expectOk(await A.client.session(ses.id), "A's session").session.status, "drafted", "Clinic B's attempts did not sign or change clinic A's session");
  assert.ok(expectOk(await A.client.get(`/documents/${doc.id}`), "A's document").document.body !== "B", "Clinic B's attempts did not change clinic A's document");
  assert.ok(expectOk(await A.client.get("/formats"), "A's formats").formats.some((f) => f.id === fmt && f.name !== "B"), "Clinic B's attempts did not change clinic A's format");
  ids.tenancyPatient = pat.id;
});

// ---------------------------------------------------------------- delete cascade

test("patients: delete removes sessions, plan, documents, videos and the link", async () => {
  const pat = expectOk(await A.client.createPatient({ name: "Cascade Patient" }), "POST /patients works").patient;
  const ses = expectOk(await A.client.createSession({ patient_id: pat.id, mode: "dictation", format_id: "followup" }), "POST /sessions works").session;
  expectOk(await A.client.transcribe(ses.id, { seq: 0, start: 0, dur: 2, wav: CHUNK }), "transcribe works");
  expectOk(await A.client.writeNote(ses.id), "note works");
  const plan = expectOk(await A.client.generatePlan(pat.id), "plan works").plan;
  expectOk(await A.client.publishPlan(pat.id, true), "publish works");
  const doc = expectOk(await A.client.post(`/patients/${pat.id}/documents`, { type: "gp_letter" }), "document works").document;
  const { id: vid } = await uploadVideo(A.client, `/patients/${pat.id}/videos`, { exercise_id: plan.exercises[0].id, content_type: "video/webm", size_bytes: 571 }, (v) => `/videos/${v}/ready`);
  const token = expectOk(await A.client.share(pat.id), "share works").share_token;

  expectOk(await A.client.del(`/patients/${pat.id}`), "DELETE /patients/:id deletes the patient");
  expectNotFound(await A.client.patient(pat.id), "A deleted patient answers 404");
  expectNotFound(await A.client.session(ses.id), "Deleting a patient removes their sessions");
  expectNotFound(await A.client.get(`/documents/${doc.id}`), "Deleting a patient removes their documents");
  expectNotFound(await A.client.del(`/videos/${vid}`), "Deleting a patient removes their videos");
  expectError(await anon.portal(token), 404, "link_not_found", "Deleting a patient kills their link");
  assert.ok(!expectOk(await A.client.patients(), "GET /patients works").patients.some((p) => p.id === pat.id), "A deleted patient is not listed");
});

// ---------------------------------------------------------------- admin

test("admin: test routes refuse a wrong self-test token; key routes refuse the self-test token and no auth", async () => {
  expectError(await anon.post("/admin/test-account", {}, { headers: { "x-selftest-token": "wrong-token" } }), 401, "unauthorised", "POST /admin/test-account refuses a wrong self-test token");
  expectError(await anon.post("/admin/test-account", {}), 401, "unauthorised", "POST /admin/test-account refuses a request without admin credentials");
  expectError(await anon.post("/admin/test-cleanup", {}, { headers: { "x-selftest-token": "wrong-token" } }), 401, "unauthorised", "POST /admin/test-cleanup refuses a wrong self-test token");
  expectError(await A.client.post("/admin/test-cleanup", {}), 401, "unauthorised", "POST /admin/test-cleanup refuses a practitioner's token");
  const selftest = process.env.PHYSIO_SELFTEST_TOKEN || "not-the-real-selftest-token";
  for (const path of ["/admin/keys", "/admin/keys/check"]) {
    expectError(await anon.post(path, {}, { headers: { "x-selftest-token": selftest } }), 401, "unauthorised", `POST ${path} accepts GitHub identity tokens only, never the self-test token`);
    expectError(await anon.post(path, {}), 401, "unauthorised", `POST ${path} refuses a request without credentials`);
    expectError(await A.client.post(path, {}), 401, "unauthorised", `POST ${path} refuses a practitioner's token`);
    expectError(await anon.post(path, {}, { token: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJodHRwczovL3Rva2VuLmFjdGlvbnMuZ2l0aHVidXNlcmNvbnRlbnQuY29tIn0.c2ln" }), 401, "unauthorised", `POST ${path} refuses a forged GitHub token`);
  }
});

// The key routes accept a GitHub identity token from the "Sync API keys" workflow only.
// This suite runs in the "Physio live tests" workflow, so its own token must be refused.
test("admin: /admin/keys/check refuses the live-test workflow's GitHub identity token", { skip: !WILL_BE_LOCAL && process.env.ACTIONS_ID_TOKEN_REQUEST_URL ? false : "runs only in GitHub Actions against a deployment" }, async () => {
  const headers = await adminAuthHeaders(BASE);
  expectError(await anon.post("/admin/keys/check", {}, { headers }), 401, "unauthorised", "POST /admin/keys/check refuses an identity token that does not come from the key-sync workflow");
});

// ---------------------------------------------------------------- real writing model (optional, costs money)

test("real AI: canned speech, real note, plan and document", { skip: REAL_AI ? false : "set PHYSIO_REAL_AI=1 to run (calls the paid writing model 3 times)", timeout: 300_000 }, async () => {
  const ai = createClient({ base: BASE, token: A.client.token, fake: "speech", timeoutMs: 120_000, onResult: countAuth });
  const pat = expectOk(await ai.createPatient({ name: "Real Writer", dob: "1958-02-03", condition: "Left knee osteoarthritis" }), "POST /patients works").patient;
  const ses = expectOk(await ai.createSession({ patient_id: pat.id, mode: "live", format_id: "followup", consent: { given: true, method: "verbal" } }), "POST /sessions works").session;
  for (let seq = 0; seq < 12; seq++) {
    const r = expectOk(await ai.transcribe(ses.id, { seq, start: seq * 2, dur: 2, wav: CHUNK }), `canned speech chunk ${seq}`);
    assert.equal(r.provider, "fake", "x-fake-ai: speech fakes the speech step");
  }
  const noted = expectOk(await ai.writeNote(ses.id), "The real model writes the note").session;
  expectSessionDetail(noted, "real-model SessionDetail");
  assert.ok(["anthropic", "sarvam"].includes(noted.llm_provider), `With x-fake-ai: speech the real writer runs (llm_provider anthropic|sarvam); got ${noted.llm_provider}`);
  // Invented patient: safe to print, and the only way to judge what the model wrote.
  console.log(`real note (${noted.llm_model}): ${JSON.stringify({ sections: noted.note.sections, needs_review: noted.needs_review, visit_summary: noted.visit_summary, heard: noted.segments.map((g) => g.text.slice(0, 40)) })}`);
  const lineCount = noted.note.sections.reduce((n, s) => n + s.lines.length, 0);
  for (const key of ["subjective", "objective", "treatment", "plan"]) {
    assert.ok(noted.note.sections.find((s) => s.key === key).lines.length > 0, `The consult has something for ${key}, so the real note must too`);
  }
  assert.match(JSON.stringify(noted.note), /120/, "The measured knee flexion is in the note");
  assert.ok(lineCount >= 4, `The real note is not empty (at least 4 lines from a 12-line consult); got ${lineCount}`);
  assert.ok(noted.visit_summary.length > 0 && !noted.visit_summary.includes("[?]"), "The real note has a patient-safe visit summary");
  const plan = expectOk(await ai.generatePlan(pat.id), "The real model drafts the plan").plan;
  expectPlan(plan, "real-model Plan");
  console.log(`real plan: ${JSON.stringify(plan)}`);
  assert.ok(plan.exercises.length > 0, "The real plan has the home exercises said in the consult");
  const doc = expectOk(await ai.post(`/patients/${pat.id}/documents`, { type: "gp_letter", session_id: ses.id }), "The real model drafts a GP letter").document;
  assert.ok(doc.title.length > 0 && doc.body.length > 200, "The real GP letter has a title and a body");
});

test("real speech: a spoken clip is transcribed, then the real model writes the note", { skip: REAL_AI ? false : "set PHYSIO_REAL_AI=1 to run (calls the paid speech and writing services)", timeout: 300_000 }, async () => {
  // Synthetic voice (ffmpeg flite), made-up words: no person was recorded.
  const wav = new Uint8Array(await readFile(new URL("./fixtures/speech.wav", import.meta.url)));
  const dur = (wav.length - 44) / 32000;
  const real = createClient({ base: BASE, token: A.client.token, timeoutMs: 120_000, onResult: countAuth });
  const pat = expectOk(await real.createPatient({ name: "Real Speaker", dob: "1961-05-06", condition: "Left knee pain" }), "POST /patients works").patient;
  const ses = expectOk(await real.createSession({ patient_id: pat.id, mode: "live", format_id: "followup", consent: { given: true, method: "verbal" } }), "POST /sessions works").session;
  const r = expectOk(await real.transcribe(ses.id, { seq: 0, start: 0, dur, wav }), "The real speech service transcribes the clip");
  assert.equal(r.provider, "sarvam", "Speech runs on Sarvam");
  console.log(`real speech transcript: ${r.text}`);
  assert.match(r.text, /knee/i, "The transcript has the word knee");
  assert.match(r.text, /stairs/i, "The transcript has the word stairs");
  const noted = expectOk(await real.writeNote(ses.id), "The real model writes the note from the real transcript").session;
  expectSessionDetail(noted, "real-speech SessionDetail");
  assert.match(JSON.stringify(noted.note), /knee/i, "The note is about the knee");
  console.log(`real speech note (${noted.llm_provider}): ${JSON.stringify(noted.note.sections)}`);
});

// ---------------------------------------------------------------- budget

test("the suite stays within its sign-in budget", () => {
  assert.ok(authCalls.length <= AUTH_BUDGET, `The suite must make at most ${AUTH_BUDGET} sign-ups, sign-ins and refreshes (the backend's address is rate limited); it made ${authCalls.length}:\n  ${authCalls.join("\n  ")}`);
});
