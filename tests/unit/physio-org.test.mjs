// Unit tests for the organisation rules of the physio backend
// (supabase/functions/physio/org.ts): who may open which patient, what the front desk may
// reach, clinic settings, invites and visits.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  frontDeskMay,
  hashToken,
  instant,
  inviteProblem,
  googleName,
  isRole,
  isTimeZone,
  strayGoogleUser,
  VERIFIER_RE,
  localDay,
  normaliseSettings,
  overlaps,
  seesPatient,
  settingsChange,
  twoStepSetupRoute,
  visitFields,
  visitRange,
  visitState,
} from "../../supabase/functions/physio/org.ts";
import { HttpError } from "../../supabase/functions/scribe/util.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const viewer = (role, own = true, id = A) => ({ id, role, clinic: { settings: { ...DEFAULT_SETTINGS, own_patients_only: own } } });
const refuses = (fn, text) => assert.throws(fn, (err) => err instanceof HttpError && err.status === 400 && (!text || err.message.includes(text)));

test("roles: only the three known roles are roles", () => {
  for (const role of ["owner", "member", "front_desk"]) assert.equal(isRole(role), true);
  for (const role of ["admin", "", null, 1, "Owner"]) assert.equal(isRole(role), false);
});

test("seesPatient: the owner sees every patient, also one whose therapist has left", () => {
  assert.equal(seesPatient(viewer("owner"), B), true);
  assert.equal(seesPatient(viewer("owner"), null), true);
});

test("seesPatient: a therapist limited to their own patients sees only those", () => {
  assert.equal(seesPatient(viewer("member"), A), true);
  assert.equal(seesPatient(viewer("member"), B), false);
  assert.equal(seesPatient(viewer("member"), null), false, "a patient with no therapist is the owner's to hand on");
  assert.equal(seesPatient(viewer("member"), undefined), false);
});

test("seesPatient: with sharing on, a therapist sees the clinic's patients", () => {
  assert.equal(seesPatient(viewer("member", false), B), true);
  assert.equal(seesPatient(viewer("member", false), null), true);
});

test("seesPatient: the front desk never opens a clinical record, whatever the setting", () => {
  assert.equal(seesPatient(viewer("front_desk"), A), false);
  assert.equal(seesPatient(viewer("front_desk", false), A), false);
});

test("frontDeskMay: the schedule and contact details, nothing clinical", () => {
  const yes = [
    ["GET", ["me"]], ["PATCH", ["me"]], ["PATCH", ["me", "password"]], ["GET", ["clinic"]], ["GET", ["today"]],
    ["GET", ["appointments"]], ["POST", ["appointments"]], ["PATCH", ["appointments", A]], ["DELETE", ["appointments", A]],
    ["GET", ["patients"]], ["POST", ["patients"]], ["PATCH", ["patients", A]],
  ];
  const no = [
    ["GET", ["patients", A]], ["DELETE", ["patients", A]], ["PUT", ["patients", A, "plan"]], ["POST", ["patients", A, "share"]],
    ["POST", ["patients", A, "documents"]], ["GET", ["sessions"]], ["POST", ["sessions"]], ["GET", ["sessions", A]],
    ["POST", ["sessions", A, "transcribe"]], ["GET", ["documents", A]], ["DELETE", ["videos", A]], ["POST", ["day-summary"]],
    ["GET", ["formats"]], ["PATCH", ["clinic"]], ["GET", ["clinic", "activity"]], ["POST", ["clinic", "invites"]],
    ["PATCH", ["clinic", "members", A]], ["POST", ["clinic", "join-code"]],
  ];
  for (const [m, r] of yes) assert.equal(frontDeskMay(m, r), true, `${m} /${r.join("/")} should be allowed`);
  for (const [m, r] of no) assert.equal(frontDeskMay(m, r), false, `${m} /${r.join("/")} should be refused`);
});

test("settings: missing or damaged values take the safe defaults", () => {
  assert.deepEqual(normaliseSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normaliseSettings({ own_patients_only: "no", link_days: 0, idle_minutes: -5, join_code_on: 1 }), DEFAULT_SETTINGS);
  assert.equal(DEFAULT_SETTINGS.own_patients_only, true);
  assert.equal(DEFAULT_SETTINGS.join_code_on, false);
  assert.deepEqual(normaliseSettings({ own_patients_only: false, link_days: 14, idle_minutes: 0, join_code_on: true, transcript_days: 90, require_two_step: true, timezone: "Australia/Perth", daily_audio_hours: 50 }), { own_patients_only: false, link_days: 14, idle_minutes: 0, join_code_on: true, transcript_days: 90, require_two_step: true, timezone: "Australia/Perth", daily_audio_hours: 50 });
  assert.equal(normaliseSettings({ timezone: "Mars/Olympus" }).timezone, "Australia/Sydney", "an unknown time zone falls back to the default");
  assert.equal(DEFAULT_SETTINGS.require_two_step, false);
  assert.equal(DEFAULT_SETTINGS.transcript_days, 0, "transcripts are kept unless the clinic says otherwise");
});

test("settings: a change names only what it changes, and is checked", () => {
  assert.deepEqual(settingsChange({ link_days: 7 }), { link_days: 7 });
  assert.deepEqual(settingsChange({ own_patients_only: false, unknown: 1 }), { own_patients_only: false });
  refuses(() => settingsChange({ link_days: 0 }), "link_days");
  refuses(() => settingsChange({ link_days: 1.5 }));
  refuses(() => settingsChange({ idle_minutes: 721 }));
  assert.deepEqual(settingsChange({ transcript_days: 30 }), { transcript_days: 30 });
  refuses(() => settingsChange({ transcript_days: -1 }));
  refuses(() => settingsChange({ join_code_on: "yes" }));
  refuses(() => settingsChange([]));
});

test("two-step required: only a person's own profile and the clinic's settings stay open until it is set up", () => {
  for (const [m, r] of [["GET", ["me"]], ["POST", ["me", "two-step"]], ["POST", ["me", "two-step", "confirm"]], ["PATCH", ["me", "password"]], ["GET", ["clinic"]]]) {
    assert.equal(twoStepSetupRoute(m, r), true, `${m} /${r.join("/")} stays open`);
  }
  for (const [m, r] of [["GET", ["patients"]], ["GET", ["today"]], ["PATCH", ["clinic"]], ["GET", ["clinic", "activity"]], ["POST", ["sessions"]], ["GET", ["appointments"]]]) {
    assert.equal(twoStepSetupRoute(m, r), false, `${m} /${r.join("/")} is closed`);
  }
});

test("time zones: a clinic's day runs from its own midnight", () => {
  assert.equal(isTimeZone("Australia/Sydney"), true);
  for (const v of ["Sydney/Australia", "", null, 11, "x".repeat(80)]) assert.equal(isTimeZone(v), false);
  const at = new Date("2027-01-14T14:30:00Z"); // 01:30 on the 15th in Sydney, 22:30 on the 14th in Perth
  assert.equal(localDay("Australia/Sydney", at), "2027-01-15");
  assert.equal(localDay("Australia/Perth", at), "2027-01-14");
  assert.equal(localDay("UTC", at), "2027-01-14");
  assert.equal(localDay("nowhere", at), "2027-01-14", "an unknown zone counts in UTC");
  assert.deepEqual(settingsChange({ timezone: "Australia/Perth", daily_audio_hours: 50 }), { timezone: "Australia/Perth", daily_audio_hours: 50 });
  refuses(() => settingsChange({ timezone: "Perth" }));
  refuses(() => settingsChange({ daily_audio_hours: 2001 }));
});

test("invites: the token is stored as a SHA-256 hash", async () => {
  assert.equal(await hashToken("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("invites: used, expired and wrong-address invites are refused", () => {
  const now = Date.parse("2027-01-10T00:00:00Z");
  const open = { email: "Sam@Clinic.example", used_at: null, expires_at: "2027-01-11T00:00:00Z" };
  assert.equal(inviteProblem(open, "sam@clinic.example", now), null, "the address is compared without case");
  assert.equal(inviteProblem(open, "other@clinic.example", now), "email");
  assert.equal(inviteProblem({ ...open, used_at: "2027-01-09T00:00:00Z" }, "sam@clinic.example", now), "used");
  assert.equal(inviteProblem({ ...open, expires_at: "2027-01-10T00:00:00Z" }, "sam@clinic.example", now), "expired");
  assert.equal(inviteProblem({ ...open, expires_at: "soon" }, "sam@clinic.example", now), "expired");
});

test("visits: a moment must carry its time zone", () => {
  assert.equal(instant("2027-01-15T09:00:00+11:00", "x"), "2027-01-14T22:00:00.000Z");
  assert.equal(instant("2027-01-15T09:00Z", "x"), "2027-01-15T09:00:00.000Z");
  for (const v of ["2027-01-15T09:00:00", "2027-01-15", "tomorrow", null, 5, "2027-13-45T09:00:00Z"]) refuses(() => instant(v, "x"));
});

test("visits: creating needs a patient and a start, and fills the length", () => {
  const now = Date.parse("2027-01-10T00:00:00Z");
  const made = visitFields({ patient_id: A, starts_at: "2027-01-15T09:00:00+11:00", kind: "first", note: "  Bring   the referral " }, true, now);
  assert.deepEqual(made, { patient_id: A, starts_at: "2027-01-14T22:00:00.000Z", minutes: 30, kind: "first", note: "Bring the referral" });
  refuses(() => visitFields({ starts_at: "2027-01-15T09:00:00Z" }, true, now), "patient");
  refuses(() => visitFields({ patient_id: A }, true, now));
  refuses(() => visitFields({ patient_id: A, starts_at: "2031-01-15T09:00:00Z" }, true, now), "two years");
  refuses(() => visitFields({ patient_id: A, starts_at: "2027-01-15T09:00:00Z", minutes: 4 }, true, now));
  refuses(() => visitFields({ patient_id: A, starts_at: "2027-01-15T09:00:00Z", kind: "chat" }, true, now));
  refuses(() => visitFields({ patient_id: A, starts_at: "2027-01-15T09:00:00Z", practitioner_id: "me" }, true, now));
  assert.equal(visitFields({ patient_id: A, starts_at: "2027-01-15T09:00:00Z", status: "cancelled" }, true, now).status, undefined, "a new visit is always booked");
});

test("visits: updating changes only what is sent", () => {
  assert.deepEqual(visitFields({ status: "cancelled" }, false), { status: "cancelled" });
  assert.deepEqual(visitFields({ note: "" }, false), { note: null });
  assert.deepEqual(visitFields({}, false), {});
  refuses(() => visitFields({ status: "done" }, false));
  refuses(() => visitFields({ note: "x".repeat(301) }, false));
});

test("visits: clashes, and back-to-back visits that are not clashes", () => {
  const t = Date.parse("2027-01-15T09:00:00Z");
  assert.equal(overlaps(t, 30, t + 15 * 60_000, 30), true);
  assert.equal(overlaps(t, 30, t - 15 * 60_000, 30), true);
  assert.equal(overlaps(t, 60, t + 15 * 60_000, 15), true, "one inside the other");
  assert.equal(overlaps(t, 30, t + 30 * 60_000, 30), false, "one ends as the next starts");
  assert.equal(overlaps(t, 30, t - 30 * 60_000, 30), false);
});

test("visits: a range is two moments in order, at most 62 days apart", () => {
  assert.deepEqual(visitRange("2027-01-11T00:00:00+11:00", "2027-01-18T00:00:00+11:00"), { from: "2027-01-10T13:00:00.000Z", to: "2027-01-17T13:00:00.000Z" });
  refuses(() => visitRange("2027-01-18T00:00:00Z", "2027-01-11T00:00:00Z"));
  refuses(() => visitRange("2027-01-01T00:00:00Z", "2027-04-01T00:00:00Z"), "62 days");
  refuses(() => visitRange(null, "2027-01-11T00:00:00Z"));
});

test("visits: what the schedule shows", () => {
  assert.equal(visitState("booked", null), "booked");
  assert.equal(visitState("booked", "open"), "to_sign");
  assert.equal(visitState("booked", "drafted"), "to_sign");
  assert.equal(visitState("booked", "signed"), "signed");
  assert.equal(visitState("cancelled", "signed"), "cancelled");
  assert.equal(visitState("no_show", null), "no_show");
});

test("google: the name comes from Google, else from the address", () => {
  assert.equal(googleName({ email: "gita@example.com", user_metadata: { full_name: "  Gita   Sharma " } }), "Gita Sharma");
  assert.equal(googleName({ email: "gita@example.com", user_metadata: { name: "Gita S" } }), "Gita S");
  assert.equal(googleName({ email: "gita.sharma@example.com", user_metadata: {} }), "gita.sharma");
  assert.equal(googleName({ email: "gita@example.com", user_metadata: null }), "gita");
  assert.equal(googleName({}), "New person");
  assert.equal(googleName({ user_metadata: { full_name: "x".repeat(300) } }).length, 120);
});

test("google: only a person made minutes ago with no way in but Google may be removed", () => {
  const now = Date.parse("2027-01-15T10:00:00Z");
  const fresh = "2027-01-15T09:58:00Z";
  assert.equal(strayGoogleUser({ created_at: fresh, app_metadata: { providers: ["google"] }, identities: [{ provider: "google" }] }, now), true);
  assert.equal(strayGoogleUser({ created_at: fresh, app_metadata: { providers: ["email", "google"] }, identities: [{ provider: "email" }, { provider: "google" }] }, now), false, "an account with a password is never removed");
  assert.equal(strayGoogleUser({ created_at: "2027-01-15T09:40:00Z", app_metadata: { providers: ["google"] }, identities: [{ provider: "google" }] }, now), false, "nor one older than ten minutes");
  assert.equal(strayGoogleUser({ created_at: fresh, app_metadata: {}, identities: [] }, now), false, "nor one whose way in is unknown");
  assert.equal(strayGoogleUser({ created_at: "not a date", app_metadata: { providers: ["google"] } }, now), false);
  assert.equal(strayGoogleUser({ created_at: "2027-01-15T11:00:00Z", app_metadata: { providers: ["google"] } }, now), false, "nor one dated in the future");
});

test("google: the browser's secret is 43 to 128 URL-safe characters", () => {
  assert.equal(VERIFIER_RE.test("a".repeat(43)), true);
  assert.equal(VERIFIER_RE.test("A-b_c.d~0".repeat(10)), true);
  for (const v of ["a".repeat(42), "a".repeat(129), "a".repeat(50) + "+", "a".repeat(50) + " ", ""]) assert.equal(VERIFIER_RE.test(v), false);
});

