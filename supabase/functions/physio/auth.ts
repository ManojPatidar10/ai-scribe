// Who is calling: sign-up, sign-in, token refresh, the bearer-token check used by every
// signed-in route, and the two ways an admin route can be authorised (a GitHub Actions
// identity token, or the self-test token).
//
// Supabase Auth holds the users. The admin client (db()) creates and looks up users;
// it never signs anyone in, because that would replace its secret key with the user's
// token and break every database call that follows. Signing in and refreshing happen
// on a throwaway client made with the publishable key.

import { createRemoteJWKSet, decodeJwt, jwtVerify } from "npm:jose@5";
import { HttpError, timingSafeEqual } from "../scribe/util.ts";
import { audit, authService, db, dbFail, getSecret, publicClient, type Row } from "./db.ts";
import { type ClinicSettings, googleName, hashToken, INVITE_TOKEN_RE, inviteProblem, normaliseSettings, type Role, strayGoogleUser, VERIFIER_RE } from "./org.ts";

export interface Practitioner {
  id: string;
  clinic_id: string;
  email: string;
  name: string;
  role: Role;
  /** The owner has turned this person's access off. */
  suspended: boolean;
  /** Signs in with a code from an authenticator app as well as a password. */
  two_step: boolean;
  /** May sign in with Google: the account was made with Google, or its owner connected Google while signed in. */
  google: boolean;
  clinic: { id: string; name: string; join_code: string; is_test: boolean; settings: ClinicSettings };
}

export interface SessionTokens {
  access_token: string;
  refresh_token: string;
  /** Epoch seconds. */
  expires_at: number;
}

export interface PractitionerAnswer {
  id: string;
  name: string;
  email: string;
  role: Role;
  two_step: boolean;
  google: boolean;
  clinic: { id: string; name: string; join_code: string | null; settings: ClinicSettings };
}

const MIN_PASSWORD = 10;
const MAX_PASSWORD = 72; // Supabase Auth hashes with bcrypt, which reads at most 72 bytes
const FAIL_DELAY_MS = 400;
const PRACTITIONER_TTL_MS = 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- random values

/** URL-safe random text: 24 bytes gives 32 characters. */
export function randomToken(bytes = 24): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let bin = "";
  for (const b of raw) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomFrom(alphabet: string, length: number): string {
  // Alphabets here have 32 symbols, so masking five bits picks each one equally often.
  const raw = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of raw) out += alphabet[b & 31];
  return out;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I, easy to read out

/** A clinic join code: ten characters, about 50 bits. */
export function newJoinCode(): string {
  return randomFrom(CODE_ALPHABET, 10);
}

/** Random lower-case hex, for the names of test clinics and their accounts. */
export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Join codes are typed by hand, so ignore case, spaces and dashes. */
export function normaliseJoinCode(v: unknown): string {
  return typeof v === "string" ? v.toUpperCase().replace(/[\s-]+/g, "").slice(0, 40) : "";
}

// ---------------------------------------------------------------- input

function cleanName(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

export function cleanEmail(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

function requireEmail(v: unknown): string {
  const email = cleanEmail(v);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new HttpError(400, "bad_request", "Enter a valid email address.");
  }
  return email;
}

// ---------------------------------------------------------------- practitioner lookup

const practitionerCache = new Map<string, { value: Practitioner; at: number }>();

/** Drop one cached practitioner, or everyone (after a clinic is renamed or its code changes). */
export function forgetPractitioner(id?: string): void {
  if (id) practitionerCache.delete(id);
  else practitionerCache.clear();
}

/**
 * The practitioner row and its clinic for an auth user id, or null when that user is
 * not a practitioner. Cached for 60 seconds; pass `fresh` to read the database.
 */
export async function loadPractitioner(userId: string, fresh = false): Promise<Practitioner | null> {
  if (!UUID_RE.test(userId)) return null;
  if (!fresh) {
    const hit = practitionerCache.get(userId);
    if (hit && Date.now() - hit.at < PRACTITIONER_TTL_MS) return hit.value;
  }
  // One round trip: the person and, through the foreign key, their clinic.
  const { data: row, error } = await db()
    .from("physio_practitioners")
    .select("id,clinic_id,email,name,role,suspended_at,two_step_at,google_at,clinic:physio_clinics(id,name,join_code,is_test,settings)")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw dbFail("practitioner read", error);
  // deno-lint-ignore no-explicit-any
  const clinic: any = Array.isArray(row?.clinic) ? row?.clinic[0] : row?.clinic;
  if (!row || !clinic) {
    practitionerCache.delete(userId);
    return null;
  }
  const value: Practitioner = {
    id: row.id,
    clinic_id: row.clinic_id,
    email: row.email,
    name: row.name,
    role: row.role === "owner" ? "owner" : row.role === "front_desk" ? "front_desk" : "member",
    suspended: Boolean(row.suspended_at),
    two_step: Boolean(row.two_step_at),
    google: Boolean(row.google_at),
    clinic: { id: clinic.id, name: clinic.name, join_code: clinic.join_code, is_test: clinic.is_test === true, settings: normaliseSettings(clinic.settings) },
  };
  if (practitionerCache.size > 2000) practitionerCache.clear();
  practitionerCache.set(userId, { value, at: Date.now() });
  return value;
}

/** The `practitioner` shape of the spec. Only the owner sees the join code. */
export function practitionerAnswer(p: Practitioner): PractitionerAnswer {
  return {
    id: p.id,
    name: p.name,
    email: p.email,
    role: p.role,
    two_step: p.two_step,
    google: p.google,
    clinic: { id: p.clinic.id, name: p.clinic.name, join_code: p.role === "owner" ? p.clinic.join_code : null, settings: p.clinic.settings },
  };
}

// ---------------------------------------------------------------- bearer token

function bearer(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const m = header.match(/^Bearer\s+(\S+)\s*$/i);
  return m ? m[1] : "";
}

function signInAgain(): HttpError {
  return new HttpError(401, "unauthorised", "Sign in to continue.");
}

/** Every signed-in route starts here. Throws 401 `unauthorised` unless the token is good. */
export async function requirePractitioner(req: Request): Promise<Practitioner> {
  const token = bearer(req);
  if (!token || token.length > 4096) throw signInAgain();
  // getUser(jwt) only asks the auth server about this token; it does not sign the admin client in.
  // The person's row is read at the same time, by the id the token claims. It is used only if the
  // sign-in service then confirms that id, so an unchecked token learns nothing.
  const claimed = tokenClaim(token, "sub");
  const [{ data, error }, guess] = await Promise.all([db().auth.getUser(token), claimed ? loadPractitioner(claimed).catch(() => null) : Promise.resolve(null)]);
  if (error || !data?.user?.id) {
    const status = Number((error as { status?: number } | null)?.status ?? 0);
    // An auth server that is down must not look like "you are signed out".
    if (error && (status === 0 || status >= 500 || status === 429)) {
      console.error(`auth getUser failed: status ${status}`);
      throw new HttpError(502, "upstream_error", "The sign-in service did not answer. Try again in a moment.");
    }
    throw signInAgain();
  }
  // A person with two-step sign-in on must have given the code in this session.
  if (verifiedFactor(data.user) && tokenLevel(token) !== "aal2") throw codeNeeded();
  const practitioner = guess && guess.id === data.user.id ? guess : await loadPractitioner(data.user.id);
  if (!practitioner) throw signInAgain();
  if (practitioner.suspended) throw accessOff();
  return practitioner;
}

// ---------------------------------------------------------------- two-step sign-in (authenticator app)

function codeNeeded(): HttpError {
  return new HttpError(401, "mfa_required", "Enter the code from your authenticator app to finish signing in.");
}

/** The id of the user's confirmed authenticator, or null. `user` is what the sign-in service says about them. */
// deno-lint-ignore no-explicit-any
function verifiedFactor(user: any): string | null {
  const factors = Array.isArray(user?.factors) ? user.factors : [];
  // deno-lint-ignore no-explicit-any
  return factors.find((f: any) => f?.status === "verified" && (f?.factor_type ?? "totp") === "totp")?.id ?? null;
}

/** One claim of a token, as text. The token is not checked here: trust the value only once the sign-in service has accepted the token. */
function tokenClaim(token: string, name: string): string {
  try {
    const part = token.split(".")[1] ?? "";
    const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
    return String(JSON.parse(atob(padded))[name] ?? "");
  } catch (_) {
    return "";
  }
}

/** "aal2" once a code was given in this session. Read from a token the sign-in service has already checked. */
const tokenLevel = (token: string): string => tokenClaim(token, "aal");

/** One call to the sign-in service as the user. status 0 means it did not answer. */
// deno-lint-ignore no-explicit-any
async function asUser(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const { url, key } = authService();
  try {
    const res = await fetch(url + path, {
      method,
      headers: { apikey: key, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    return { status: res.status, data };
  } catch (_) {
    return { status: 0, data: null };
  }
}

function sixDigits(v: unknown): string {
  const code = typeof v === "string" ? v.replace(/\s+/g, "") : "";
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, "bad_request", "Enter the 6-digit code from your authenticator app.");
  return code;
}

/** Checks a code against an authenticator. Answers the new, stronger session, or throws 403 `bad_code`. */
async function checkCode(token: string, factorId: string, code: string): Promise<SessionTokens> {
  const down = () => new HttpError(502, "upstream_error", "The sign-in service did not answer. Try again in a moment.");
  const challenge = await asUser(token, "POST", `/factors/${encodeURIComponent(factorId)}/challenge`);
  if (challenge.status === 0 || challenge.status >= 500) throw down();
  if (challenge.status === 429) throw new HttpError(429, "rate_limited", "Too many attempts. Wait a minute, then try again.");
  if (!challenge.data?.id) throw new HttpError(403, "bad_code", "That code could not be checked. Start again.");
  const verify = await asUser(token, "POST", `/factors/${encodeURIComponent(factorId)}/verify`, { challenge_id: challenge.data.id, code });
  if (verify.status === 0 || verify.status >= 500) throw down();
  if (verify.status === 429) throw new HttpError(429, "rate_limited", "Too many attempts. Wait a minute, then try again.");
  const session = toTokens(verify.data);
  if (verify.status !== 200 || !session) {
    await sleep(FAIL_DELAY_MS);
    throw new HttpError(403, "bad_code", "That code is not right. Codes change every 30 seconds; enter the one showing now.");
  }
  return session;
}

async function userOf(req: Request): Promise<{ token: string; user: { id: string } }> {
  const token = bearer(req);
  if (!token || token.length > 4096) throw signInAgain();
  const { data, error } = await db().auth.getUser(token);
  if (error || !data?.user?.id) throw signInAgain();
  return { token, user: data.user };
}

/** POST /auth/mfa/verify  { code }  The second step of signing in, with the session the password step gave. */
export async function verifyTwoStep(req: Request, body: Row): Promise<{ session: SessionTokens; practitioner: PractitionerAnswer }> {
  const { token, user } = await userOf(req);
  const code = sixDigits(body.code);
  const factor = verifiedFactor(user);
  if (!factor) throw new HttpError(400, "bad_request", "Two-step sign-in is not set up for this account.");
  const session = await checkCode(token, factor, code);
  const practitioner = await loadPractitioner(user.id, true);
  if (!practitioner) throw signInAgain();
  if (practitioner.suspended) throw accessOff();
  return { session, practitioner: practitionerAnswer(practitioner) };
}

async function removeFactors(userId: string, only?: (status: string) => boolean): Promise<void> {
  const { data, error } = await db().auth.admin.mfa.listFactors({ userId });
  if (error) {
    console.error(`two-step: could not list factors: status ${(error as { status?: number }).status ?? "?"}`);
    throw new HttpError(502, "upstream_error", "The sign-in service did not answer. Try again in a moment.");
  }
  for (const factor of data?.factors ?? []) {
    if (only && !only(String(factor.status))) continue;
    const { error: gone } = await db().auth.admin.mfa.deleteFactor({ id: factor.id, userId });
    if (gone) console.error(`two-step: could not remove a factor: status ${(gone as { status?: number }).status ?? "?"}`);
  }
}

async function markTwoStep(p: Practitioner, on: boolean, by: string): Promise<PractitionerAnswer> {
  const { error } = await db().from("physio_practitioners").update({ two_step_at: on ? new Date().toISOString() : null }).eq("id", p.id);
  if (error) throw dbFail("two-step flag", error);
  forgetPractitioner(p.id);
  await audit({ clinic_id: p.clinic_id, practitioner_id: by, action: on ? "two_step.on" : "two_step.off", entity: "practitioner", entity_id: p.id });
  return practitionerAnswer({ ...p, two_step: on });
}

/** POST /me/two-step  Starts setting up an authenticator app. Answers the key to put into it. */
export async function startTwoStep(req: Request, p: Practitioner): Promise<{ factor_id: string; secret: string; uri: string; qr: string }> {
  const { token, user } = await userOf(req);
  if (verifiedFactor(user)) throw new HttpError(409, "already_on", "Two-step sign-in is already on.");
  await removeFactors(p.id, (status) => status !== "verified"); // a set-up that was started and never finished
  const made = await asUser(token, "POST", "/factors", { factor_type: "totp", issuer: "AI Scribe Physio", friendly_name: `app-${randomHex(4)}` });
  if (made.status !== 200 || !made.data?.id || !made.data?.totp?.secret) {
    console.error(`two-step enrol failed: status ${made.status}`);
    throw new HttpError(502, "upstream_error", "Two-step sign-in could not be started. Try again in a moment.");
  }
  // The service answers the QR code as SVG markup. An <img> needs it as an encoded data address.
  const svg = String(made.data.totp.qr_code ?? "");
  const qr = !svg ? "" : svg.startsWith("data:") ? svg : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return { factor_id: made.data.id, secret: made.data.totp.secret, uri: String(made.data.totp.uri ?? ""), qr };
}

/** POST /me/two-step/confirm  { factor_id, code }  Turns two-step sign-in on. Answers the stronger session to use from now on. */
export async function confirmTwoStep(req: Request, p: Practitioner, body: Row): Promise<{ session: SessionTokens; practitioner: PractitionerAnswer }> {
  const { token } = await userOf(req);
  const factorId = typeof body.factor_id === "string" && UUID_RE.test(body.factor_id) ? body.factor_id : "";
  if (!factorId) throw new HttpError(400, "bad_request", "Start setting up two-step sign-in again.");
  const session = await checkCode(token, factorId, sixDigits(body.code));
  return { session, practitioner: await markTwoStep(p, true, p.id) };
}

/** DELETE /me/two-step  Turns it off. Reached only with a session that gave the code. */
export async function stopTwoStep(p: Practitioner): Promise<{ practitioner: PractitionerAnswer }> {
  await removeFactors(p.id);
  return { practitioner: await markTwoStep(p, false, p.id) };
}

/** The owner turns a person's two-step sign-in off, for a lost or replaced phone. */
export async function ownerStopTwoStep(owner: Practitioner, memberId: string): Promise<{ ok: true }> {
  requireOwner(owner);
  const member = await loadPractitioner(memberId, true);
  if (!member || member.clinic_id !== owner.clinic_id) throw new HttpError(404, "not_found", "That person does not exist. It may have been deleted.");
  await removeFactors(member.id);
  await markTwoStep(member, false, owner.id);
  return { ok: true };
}

function accessOff(): HttpError {
  return new HttpError(403, "suspended", "Your access to this clinic has been turned off. Ask the clinic owner.");
}

export function requireOwner(p: Practitioner): void {
  if (p.role !== "owner") throw new HttpError(403, "forbidden", "Only the clinic owner can do this.");
}

// ---------------------------------------------------------------- sessions

// deno-lint-ignore no-explicit-any
function toTokens(session: any): SessionTokens | null {
  if (!session?.access_token || !session?.refresh_token) return null;
  const expires = Number(session.expires_at) || Math.floor(Date.now() / 1000) + (Number(session.expires_in) || 3600);
  return { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: expires };
}

type SignIn = { ok: true; session: SessionTokens; userId: string; twoStep: boolean } | { ok: false; status: number };

async function passwordSignIn(email: string, password: string): Promise<SignIn> {
  try {
    const { data, error } = await publicClient().auth.signInWithPassword({ email, password });
    const session = toTokens(data?.session);
    if (error || !session || !data?.user?.id) return { ok: false, status: Number((error as { status?: number } | null)?.status ?? 400) || 0 };
    return { ok: true, session, userId: data.user.id, twoStep: Boolean(verifiedFactor(data.user)) };
  } catch (_) {
    return { ok: false, status: 0 };
  }
}

function authServiceError(status: number): HttpError | null {
  if (status === 429) return new HttpError(429, "rate_limited", "Too many sign-in attempts. Wait a minute, then try again.");
  if (status === 0 || status >= 500) return new HttpError(502, "upstream_error", "The sign-in service did not answer. Try again in a moment.");
  return null;
}

// ---------------------------------------------------------------- account creation

interface NewAccount {
  name: string;
  email: string;
  password: string;
  /** The sign-in service already has this person (they came through Google): no password account is made. */
  userId?: string;
  /** Join this clinic... */
  joinClinicId?: string;
  /** ...in this role (a therapist when not given)... */
  role?: Role;
  /** ...or create this clinic and own it. */
  newClinic?: { name: string; is_test: boolean };
}

async function removeAccount(userId: string | null, clinicId: string | null): Promise<void> {
  // Deleting the auth user removes the practitioner row with it (foreign key, cascade).
  if (userId) {
    const { error } = await db().auth.admin.deleteUser(userId);
    if (error) console.error(`signup cleanup: could not delete auth user ${userId}: status ${(error as { status?: number }).status ?? "?"}`);
  }
  if (clinicId) {
    const { error } = await db().from("physio_clinics").delete().eq("id", clinicId);
    if (error) console.error(`signup cleanup: could not delete clinic ${clinicId}: ${error.code ?? "?"}`);
  }
}

/**
 * Creates the auth user (already confirmed, so no email is sent), then the clinic if a
 * new one was asked for, then the practitioner row. If a later step fails, the earlier
 * ones are undone so the email address is not left stranded.
 */
export async function createAccount(input: NewAccount): Promise<{ userId: string; clinicId: string; createdClinic: boolean }> {
  const { data, error } = input.userId
    ? { data: { user: { id: input.userId } }, error: null }
    : await db().auth.admin.createUser({ email: input.email, password: input.password, email_confirm: true });
  if (error || !data?.user?.id) {
    const status = Number((error as { status?: number } | null)?.status ?? 0);
    const code = String((error as { code?: string } | null)?.code ?? "");
    const message = String(error?.message ?? "");
    if (code === "email_exists" || code === "user_already_exists" || /already (been )?registered|already exists/i.test(message)) {
      throw new HttpError(409, "email_taken", "An account with this email address already exists. Sign in instead.");
    }
    if (code === "weak_password" || (status === 422 && /password/i.test(message))) {
      throw new HttpError(400, "bad_request", "Choose a stronger password: at least 10 characters, and not one that is easy to guess.");
    }
    if (code === "validation_failed" || code === "email_address_invalid" || (status === 400 && /email/i.test(message))) {
      throw new HttpError(400, "bad_request", "Enter a valid email address.");
    }
    console.error(`auth createUser failed: status ${status} code ${code || "?"}`);
    throw new HttpError(502, "upstream_error", "The account could not be created. Try again in a moment.");
  }
  const userId = data.user.id;
  let clinicId = input.joinClinicId ?? null;
  let createdClinicId: string | null = null;
  try {
    if (!clinicId && input.newClinic) {
      // The join code is unique; on the rare collision, draw another.
      for (let attempt = 0; attempt < 4 && !clinicId; attempt++) {
        const { data: clinic, error: clinicError } = await db()
          .from("physio_clinics")
          .insert({ name: input.newClinic.name, join_code: newJoinCode(), is_test: input.newClinic.is_test })
          .select("id")
          .single();
        if (clinic?.id) {
          clinicId = clinic.id;
          createdClinicId = clinic.id;
        } else if (clinicError?.code !== "23505" || attempt === 3) {
          throw dbFail("clinic insert", clinicError);
        }
      }
    }
    if (!clinicId) throw new HttpError(500, "server_error", "Something went wrong on the server. Try again.");
    const { error: rowError } = await db().from("physio_practitioners").insert({
      id: userId,
      clinic_id: clinicId,
      email: input.email,
      name: input.name,
      role: createdClinicId ? "owner" : (input.role ?? "member"),
      last_login_at: new Date().toISOString(), // signing up signs the person in
      google_at: input.userId ? new Date().toISOString() : null,
    });
    if (rowError) throw dbFail("practitioner insert", rowError);
  } catch (err) {
    // A person who came through Google is left with the sign-in service; the caller decides about them.
    await removeAccount(input.userId ? null : userId, createdClinicId);
    throw err;
  }
  return { userId, clinicId, createdClinic: Boolean(createdClinicId) };
}

// ---------------------------------------------------------------- public auth routes

/**
 * Works out where a new person belongs from what they sent: a personal invite, a clinic's
 * join code, or the app's invite code for a new clinic. Fills in `account` and answers the
 * id of the personal invite that was used, if any. The same rules for a password and for Google.
 */
async function placeNewPerson(body: Row, account: NewAccount): Promise<string | null> {
  const invite = typeof body.invite_code === "string" ? body.invite_code.trim().slice(0, 200) : "";
  const join = normaliseJoinCode(body.join_code);
  // A personal invite: a link the clinic owner made for one email address.
  const personal = typeof body.invite_token === "string" ? body.invite_token.trim() : "";
  const given = [invite, join, personal].filter(Boolean).length;
  if (given === 0) throw new HttpError(400, "bad_request", "Enter an invite code to start a clinic, or a join code to join one.");
  if (given > 1) throw new HttpError(400, "bad_request", "Enter an invite code or a join code, not both.");

  const { name, email } = account;
  let inviteId: string | null = null;
  if (personal) {
    const stale = async () => {
      await sleep(FAIL_DELAY_MS); // slows down guessing
      return new HttpError(403, "bad_invite", "This invite link no longer works. Ask the clinic owner for a new one.");
    };
    if (!INVITE_TOKEN_RE.test(personal)) throw await stale();
    const { data: row, error } = await db()
      .from("physio_invites")
      .select("id,clinic_id,email,role,used_at,expires_at")
      .eq("token_hash", await hashToken(personal))
      .maybeSingle();
    if (error) throw dbFail("invite lookup", error);
    const problem = row ? inviteProblem(row, email) : "used";
    if (problem === "email") {
      throw new HttpError(403, "invite_email", "This invite was made for a different email address. Sign up with the address it was sent to.");
    }
    if (problem || !row) throw await stale();
    inviteId = row.id;
    account.joinClinicId = row.clinic_id;
    account.role = row.role === "owner" ? "owner" : row.role === "front_desk" ? "front_desk" : "member";
  } else if (join) {
    const { data: clinic, error } = await db().from("physio_clinics").select("id,settings").eq("join_code", join).maybeSingle();
    if (error) throw dbFail("join code lookup", error);
    if (!clinic) {
      await sleep(FAIL_DELAY_MS); // slows down guessing
      throw new HttpError(403, "bad_join_code", "That join code is not correct. Ask your clinic owner for the current one.");
    }
    if (!normaliseSettings(clinic.settings).join_code_on) {
      await sleep(FAIL_DELAY_MS);
      throw new HttpError(403, "join_code_off", "This clinic does not use a join code. Ask the clinic owner for an invite link.");
    }
    account.joinClinicId = clinic.id;
  } else {
    const expected = await getSecret("physio_invite_code");
    if (!expected) throw new HttpError(500, "not_configured", "New clinics cannot be created yet. No invite code is set for this app.");
    if (!timingSafeEqual(invite, expected)) {
      await sleep(FAIL_DELAY_MS);
      throw new HttpError(403, "bad_invite_code", "That invite code is not correct.");
    }
    let clinicName = cleanName(body.clinic_name);
    if (clinicName.length > 120) throw new HttpError(400, "bad_request", "That clinic name is too long. Use 120 characters or fewer.");
    if (!clinicName) clinicName = `${name}'s clinic`.slice(0, 120);
    account.newClinic = { name: clinicName, is_test: false };
  }
  return inviteId;
}

/** POST /auth/signup */
export async function signup(body: Row): Promise<{ session: SessionTokens; practitioner: PractitionerAnswer }> {
  const name = cleanName(body.name);
  if (!name) throw new HttpError(400, "bad_request", "Enter your name.");
  if (name.length > 120) throw new HttpError(400, "bad_request", "That name is too long. Use 120 characters or fewer.");
  const email = requireEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < MIN_PASSWORD) throw new HttpError(400, "bad_request", `Use a password of at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) throw new HttpError(400, "bad_request", `Use a password of ${MAX_PASSWORD} characters or fewer.`);

  const account: NewAccount = { name, email, password };
  const inviteId = await placeNewPerson(body, account);

  const made = await createAccount(account);
  let session: SessionTokens;
  let practitioner: Practitioner;
  try {
    const signedIn = await passwordSignIn(email, password);
    if (!signedIn.ok) {
      console.error(`signup: sign-in after create failed: status ${signedIn.status}`);
      throw authServiceError(signedIn.status) ?? new HttpError(502, "upstream_error", "The account could not be created. Try again in a moment.");
    }
    const row = await loadPractitioner(made.userId, true);
    if (!row) throw new HttpError(500, "server_error", "Something went wrong on the server. Try again.");
    session = signedIn.session;
    practitioner = row;
  } catch (err) {
    // Do not leave an account behind that its owner was told does not exist.
    await removeAccount(made.userId, made.createdClinic ? made.clinicId : null);
    throw err;
  }
  if (inviteId) {
    // One invite, one account. A failure here leaves the invite usable only by an address that is now taken.
    const { error } = await db().from("physio_invites").update({ used_at: new Date().toISOString() }).eq("id", inviteId).is("used_at", null);
    if (error) console.error(`signup: could not mark invite used: ${error.code ?? "?"}`);
  }
  await audit({
    clinic_id: practitioner.clinic_id,
    practitioner_id: practitioner.id,
    action: "signup",
    entity: "practitioner",
    entity_id: practitioner.id,
    meta: { role: practitioner.role, new_clinic: made.createdClinic, invited: Boolean(inviteId) },
  });
  return { session, practitioner: practitionerAnswer(practitioner) };
}

/** What every sign-in does once the person is known: the time, the clinic's rule on old transcripts, the log. All at once. */
async function recordSignIn(practitioner: Practitioner, via: "password" | "google"): Promise<void> {
  const keep = practitioner.clinic.settings.transcript_days;
  const [seen, purge] = await Promise.all([
    db().from("physio_practitioners").update({ last_login_at: new Date().toISOString() }).eq("id", practitioner.id),
    // The clinic's rule on old transcripts is carried out whenever someone signs in. It never holds a sign-in up.
    keep > 0 ? db().rpc("physio_purge_transcripts", { p_clinic: practitioner.clinic_id, p_days: keep }) : Promise.resolve({ error: null }),
    audit({ clinic_id: practitioner.clinic_id, practitioner_id: practitioner.id, action: "login", entity: "practitioner", entity_id: practitioner.id, meta: via === "google" ? { via } : undefined }),
  ]);
  if (seen.error) console.error(`login: could not record the sign-in time: ${seen.error.code ?? "?"}`);
  if (purge.error) console.error(`login: transcript purge failed: ${purge.error.code ?? "?"}`);
}

// ---------------------------------------------------------------- Google sign-in
//
// The browser goes to the sign-in service's /authorize, on to Google, and comes back to the app
// with a one-time code. The code is exchanged here, with the secret the browser kept (PKCE), so
// the session never travels in an address. Google has checked the address, so no invite code is
// asked for: a new address chooses to start its own clinic, or to join a clinic that invited it.
// An account made with a password accepts Google only after its owner connects Google while
// signed in. (Password accounts' addresses are not checked by email, so the first to click
// "Google" for an address must not be handed someone else's account.)

let providersSeen: { at: number; google: boolean } | null = null;

/** GET /auth/providers  Whether Google sign-in is switched on in the sign-in service. Asked at most once in five minutes. */
export async function signInProviders(): Promise<{ google: boolean; authorize_url: string }> {
  const { url, key } = authService();
  const answer = (google: boolean) => ({ google, authorize_url: `${url}/authorize` });
  if (providersSeen && Date.now() - providersSeen.at < 5 * 60_000) return answer(providersSeen.google);
  try {
    const res = await fetch(`${url}/settings`, { headers: { apikey: key }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return answer(providersSeen?.google ?? false);
    providersSeen = { at: Date.now(), google: (await res.json())?.external?.google === true };
  } catch (_) {
    return answer(providersSeen?.google ?? false);
  }
  return answer(providersSeen.google);
}

/** Exchanges the one-time code from Google's return for a session. Throws 400 `google_failed` when it is stale or was used. */
// deno-lint-ignore no-explicit-any
async function googleSession(body: Row): Promise<{ session: SessionTokens; user: any }> {
  const failed = () => new HttpError(400, "google_failed", "The Google sign-in did not finish, or took too long. Start again.");
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const verifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";
  if (!code || code.length > 500 || !VERIFIER_RE.test(verifier)) throw failed();
  const { url, key } = authService();
  let status = 0;
  // deno-lint-ignore no-explicit-any
  let data: any = null;
  try {
    const res = await fetch(`${url}/token?grant_type=pkce`, {
      method: "POST",
      headers: { apikey: key, "content-type": "application/json" },
      body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
      signal: AbortSignal.timeout(10_000),
    });
    status = res.status;
    data = await res.json().catch(() => null);
  } catch (_) {
    status = 0;
  }
  const session = toTokens(data);
  if (status !== 200 || !session || !data?.user?.id) {
    const unavailable = authServiceError(status);
    if (unavailable) throw unavailable;
    await sleep(FAIL_DELAY_MS);
    throw failed();
  }
  return { session, user: data.user };
}

/** Removes a person the sign-in service made a moment ago for a Google address that has no account here. */
// deno-lint-ignore no-explicit-any
async function dropStray(user: any): Promise<void> {
  if (!strayGoogleUser(user)) return;
  const { error } = await db().auth.admin.deleteUser(user.id);
  if (error) console.error(`google: could not remove an unused sign-in: status ${(error as { status?: number }).status ?? "?"}`);
}

export interface GoogleNewcomer {
  new_person: true;
  /** The sign-in service's session for this Google address. It opens nothing until /auth/google/finish makes the account. */
  session: SessionTokens;
  email: string;
  name: string;
  /** Clinics that have invited this address and are still waiting. */
  invites: { id: string; clinic_name: string; role: Role }[];
}

type SignedIn = { session: SessionTokens; practitioner: PractitionerAnswer; mfa_required?: true };

const asRole = (v: unknown): Role => (v === "owner" ? "owner" : v === "front_desk" ? "front_desk" : "member");

/** Open invites for an address, newest first, with the inviting clinic's name. */
async function openInvitesFor(email: string): Promise<GoogleNewcomer["invites"]> {
  const { data, error } = await db()
    .from("physio_invites")
    .select("id,role,clinic:physio_clinics(name)")
    .eq("email", email)
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(3);
  if (error) throw dbFail("invites for address", error);
  // deno-lint-ignore no-explicit-any
  return (data ?? []).map((row: any) => ({ id: row.id, clinic_name: String((Array.isArray(row.clinic) ? row.clinic[0] : row.clinic)?.name ?? ""), role: asRole(row.role) }));
}

// A brake on open sign-up: at most this many new clinics in 24 hours. Change it with PHYSIO_NEW_CLINICS_PER_DAY.
const NEW_CLINICS_PER_DAY = 25;

async function newClinicBrake(): Promise<void> {
  const limit = Number(Deno.env.get("PHYSIO_NEW_CLINICS_PER_DAY")) > 0 ? Number(Deno.env.get("PHYSIO_NEW_CLINICS_PER_DAY")) : NEW_CLINICS_PER_DAY;
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { count, error } = await db().from("physio_clinics").select("id", { count: "exact", head: true }).eq("is_test", false).gt("created_at", since);
  if (error) throw dbFail("new clinics count", error);
  if ((count ?? 0) >= limit) {
    console.error("open sign-up: the day's limit of new clinics is reached");
    throw new HttpError(429, "signups_paused", "New clinics cannot be started just now. Try again tomorrow.");
  }
}

/** Makes the account of a person who came through Google, in a clinic that invited them or in a new one of their own. */
// deno-lint-ignore no-explicit-any
async function makeGoogleAccount(user: any, email: string, place: { invite?: Row; clinicName?: string; name?: string }): Promise<Practitioner> {
  const name = (cleanName(place.name) || googleName(user)).slice(0, 120);
  const account: NewAccount = { name, email, password: "", userId: user.id };
  if (place.invite) {
    account.joinClinicId = place.invite.clinic_id as string;
    account.role = asRole(place.invite.role);
  } else {
    await newClinicBrake();
    account.newClinic = { name: (cleanName(place.clinicName) || `${name}'s clinic`).slice(0, 120), is_test: false };
  }
  const made = await createAccount(account);
  const practitioner = await loadPractitioner(user.id, true);
  if (!practitioner) throw new HttpError(500, "server_error", "Something went wrong on the server. Try again.");
  if (place.invite) {
    const { error } = await db().from("physio_invites").update({ used_at: new Date().toISOString() }).eq("id", place.invite.id).is("used_at", null);
    if (error) console.error(`google: could not mark invite used: ${error.code ?? "?"}`);
  }
  await audit({
    clinic_id: practitioner.clinic_id, practitioner_id: practitioner.id, action: "signup", entity: "practitioner", entity_id: practitioner.id,
    meta: { role: practitioner.role, new_clinic: made.createdClinic, invited: Boolean(place.invite), via: "google" },
  });
  return practitioner;
}

/** An invite for this address that can still be used, by its link's token or by its id. Throws 403 otherwise. */
async function usableInvite(by: { token?: string; id?: string }, email: string): Promise<Row> {
  const stale = async () => {
    await sleep(FAIL_DELAY_MS); // slows down guessing
    return new HttpError(403, "bad_invite", "This invite no longer works. Ask the clinic owner for a new one.");
  };
  if (by.token ? !INVITE_TOKEN_RE.test(by.token) : !UUID_RE.test(by.id ?? "")) throw await stale();
  const query = db().from("physio_invites").select("id,clinic_id,email,role,used_at,expires_at");
  const { data: row, error } = await (by.token ? query.eq("token_hash", await hashToken(by.token)) : query.eq("id", by.id as string)).maybeSingle();
  if (error) throw dbFail("invite lookup", error);
  const problem = row ? inviteProblem(row, email) : "used";
  if (problem === "email") throw new HttpError(403, "invite_email", "This invite was made for a different email address. Choose the Google account for the address it was sent to.");
  if (problem || !row) throw await stale();
  return row;
}

/**
 * POST /auth/google  { code, code_verifier, invite_token? }
 * Signs in. A Google address with no account yet joins at once when it brings an invite link's
 * token; otherwise nothing is made and the answer says `new_person`, for /auth/google/finish.
 */
export async function googleSignIn(body: Row): Promise<SignedIn | GoogleNewcomer> {
  const { session, user } = await googleSession(body);
  const email = cleanEmail(user.email);
  let practitioner = await loadPractitioner(user.id, true);
  if (practitioner && !practitioner.google) {
    throw new HttpError(403, "google_not_connected", "This email address already has an account with a password. Sign in with the password, then connect Google under Your profile.");
  }
  if (!practitioner) {
    if (!email) {
      await dropStray(user);
      throw new HttpError(400, "google_failed", "Google did not share an email address. Start again and allow it.");
    }
    const token = typeof body.invite_token === "string" ? body.invite_token.trim() : "";
    // No invite link in hand: the person chooses on the next screen. Nothing is made until they do.
    if (!token) return { new_person: true, session, email, name: googleName(user), invites: await openInvitesFor(email) };
    try {
      practitioner = await makeGoogleAccount(user, email, { invite: await usableInvite({ token }, email) });
    } catch (err) {
      await dropStray(user);
      throw err;
    }
  }
  if (practitioner.suspended) throw accessOff();
  await recordSignIn(practitioner, "google");
  // Two-step sign-in applies to Google as well: this session opens nothing until the code is given.
  if (verifiedFactor(user) && tokenLevel(session.access_token) !== "aal2") return { session, practitioner: practitionerAnswer(practitioner), mfa_required: true };
  return { session, practitioner: practitionerAnswer(practitioner) };
}

/**
 * POST /auth/google/finish  { invite_id? | clinic_name?, name? }  with the session /auth/google answered.
 * A new Google address joins a clinic that invited it, or starts a clinic of its own. No invite code:
 * Google has checked the address.
 */
export async function googleFinish(req: Request, body: Row): Promise<{ practitioner: PractitionerAnswer }> {
  const token = bearer(req);
  if (!token || token.length > 4096) throw signInAgain();
  const { data, error } = await db().auth.getUser(token);
  // deno-lint-ignore no-explicit-any
  const user: any = data?.user;
  if (error || !user?.id) throw signInAgain();
  const providers = Array.isArray(user.app_metadata?.providers) ? user.app_metadata.providers : [];
  if (!providers.includes("google")) throw new HttpError(403, "forbidden", "Start with Continue with Google.");
  const email = cleanEmail(user.email);
  if (!email) throw new HttpError(400, "google_failed", "Google did not share an email address. Start again and allow it.");
  if (await loadPractitioner(user.id, true)) throw new HttpError(409, "email_taken", "This address already has an account. Sign in instead.");
  const inviteId = typeof body.invite_id === "string" ? body.invite_id.trim() : "";
  const practitioner = await makeGoogleAccount(user, email, {
    invite: inviteId ? await usableInvite({ id: inviteId }, email) : undefined,
    clinicName: typeof body.clinic_name === "string" ? body.clinic_name : "",
    name: typeof body.name === "string" ? body.name : "",
  });
  return { practitioner: practitionerAnswer(practitioner) };
}

async function markGoogle(p: Practitioner, on: boolean): Promise<{ practitioner: PractitionerAnswer }> {
  const { error } = await db().from("physio_practitioners").update({ google_at: on ? new Date().toISOString() : null }).eq("id", p.id);
  if (error) throw dbFail("google flag", error);
  forgetPractitioner(p.id);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: on ? "google.connect" : "google.disconnect", entity: "practitioner", entity_id: p.id });
  return { practitioner: practitionerAnswer({ ...p, google: on }) };
}

/**
 * POST /me/google  { code, code_verifier }  A signed-in person connects their Google account.
 * It must be the Google account of the same email address: that is what proves the address is theirs.
 */
export async function connectGoogle(p: Practitioner, body: Row): Promise<{ practitioner: PractitionerAnswer }> {
  const { user } = await googleSession(body);
  if (user.id !== p.id) {
    await dropStray(user);
    throw new HttpError(409, "google_other_account", `That Google account is for a different email address. Choose the Google account for ${p.email}.`);
  }
  return markGoogle(p, true);
}

/** DELETE /me/google  Google no longer signs this person in. */
export const disconnectGoogle = (p: Practitioner): Promise<{ practitioner: PractitionerAnswer }> => markGoogle(p, false);

/** POST /auth/login */
export async function login(body: Row): Promise<{ session: SessionTokens; practitioner: PractitionerAnswer; mfa_required?: true }> {
  const email = cleanEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  const wrong = new HttpError(401, "bad_login", "That email address and password do not match an account.");
  if (!email || email.length > 254 || !password || password.length > 200) {
    await sleep(FAIL_DELAY_MS);
    throw wrong;
  }
  const signedIn = await passwordSignIn(email, password);
  if (!signedIn.ok) {
    const unavailable = authServiceError(signedIn.status);
    if (unavailable) throw unavailable;
    await sleep(FAIL_DELAY_MS);
    throw wrong;
  }
  // The auth project is shared with other apps; only practitioners may sign in here.
  const practitioner = await loadPractitioner(signedIn.userId, true);
  if (!practitioner) {
    await sleep(FAIL_DELAY_MS);
    throw wrong;
  }
  // Said only after the password was right, so it tells a stranger nothing.
  if (practitioner.suspended) throw accessOff();
  await recordSignIn(practitioner, "password");
  // With two-step sign-in on, this session opens nothing until the code is given at /auth/mfa/verify.
  if (signedIn.twoStep) return { session: signedIn.session, practitioner: practitionerAnswer(practitioner), mfa_required: true };
  return { session: signedIn.session, practitioner: practitionerAnswer(practitioner) };
}

/** A new password that meets the length rules, or a 400. */
function newPassword(v: unknown): string {
  const password = typeof v === "string" ? v : "";
  if (password.length < MIN_PASSWORD) throw new HttpError(400, "bad_request", `Use a password of at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) throw new HttpError(400, "bad_request", `Use a password of ${MAX_PASSWORD} characters or fewer.`);
  return password;
}

async function storePassword(userId: string, password: string): Promise<void> {
  const { error } = await db().auth.admin.updateUserById(userId, { password });
  if (!error) return;
  const status = Number((error as { status?: number }).status ?? 0);
  const code = String((error as { code?: string }).code ?? "");
  if (code === "weak_password" || code === "same_password" || status === 422) {
    throw new HttpError(400, "bad_request", "Choose a different, stronger password: at least 10 characters, and not one that is easy to guess.");
  }
  console.error(`password update failed: status ${status} code ${code || "?"}`);
  throw new HttpError(502, "upstream_error", "The password could not be changed. Try again in a moment.");
}

/** POST /auth/reset  { token, password }  Sets a new password with a link the clinic owner made. The link works once. */
export async function resetPassword(body: Row): Promise<{ ok: true }> {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const stale = async () => {
    await sleep(FAIL_DELAY_MS); // slows down guessing
    return new HttpError(403, "bad_reset", "This link no longer works. Ask the clinic owner for a new one.");
  };
  if (!INVITE_TOKEN_RE.test(token)) throw await stale();
  const { data: row, error } = await db().from("physio_resets").select("id,clinic_id,practitioner_id,used_at,expires_at").eq("token_hash", await hashToken(token)).maybeSingle();
  if (error) throw dbFail("reset lookup", error);
  if (!row || row.used_at || !(Date.parse(row.expires_at) > Date.now())) throw await stale();
  const password = newPassword(body.password);
  // Claimed before the password changes, so two requests with one link cannot both succeed.
  const { data: claimed, error: claimError } = await db().from("physio_resets").update({ used_at: new Date().toISOString() }).eq("id", row.id).is("used_at", null).select("id");
  if (claimError) throw dbFail("reset claim", claimError);
  if (!claimed?.length) throw await stale();
  await storePassword(row.practitioner_id, password);
  await audit({ clinic_id: row.clinic_id, practitioner_id: row.practitioner_id, action: "password.reset", entity: "practitioner", entity_id: row.practitioner_id });
  return { ok: true };
}

/** PATCH /me/password  { current_password, new_password }  A signed-in person changes their own password. */
export async function changePassword(p: Practitioner, body: Row): Promise<{ ok: true }> {
  const current = typeof body.current_password === "string" ? body.current_password : "";
  const password = newPassword(body.new_password);
  const check = current && current.length <= 200 ? await passwordSignIn(p.email, current) : { ok: false as const, status: 400 };
  if (!check.ok) {
    const unavailable = authServiceError(check.status);
    if (unavailable) throw unavailable;
    await sleep(FAIL_DELAY_MS);
    throw new HttpError(403, "bad_password", "Your current password is not correct.");
  }
  await storePassword(p.id, password);
  await audit({ clinic_id: p.clinic_id, practitioner_id: p.id, action: "password.change", entity: "practitioner", entity_id: p.id });
  return { ok: true };
}

/** POST /auth/refresh */
export async function refresh(body: Row): Promise<{ session: SessionTokens }> {
  const token = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  if (!token || token.length > 2000) throw new HttpError(400, "bad_request", "A refresh token is needed.");
  let status = 0;
  try {
    const { data, error } = await publicClient().auth.refreshSession({ refresh_token: token });
    const session = toTokens(data?.session);
    if (!error && session) return { session };
    status = Number((error as { status?: number } | null)?.status ?? 400) || 0;
  } catch (_) {
    status = 0;
  }
  const unavailable = authServiceError(status);
  if (unavailable) throw unavailable;
  throw new HttpError(401, "unauthorised", "Your session has ended. Sign in again.");
}

// ---------------------------------------------------------------- admin routes

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_AUDIENCE = "physio-admin";
const GITHUB_REPOSITORY = "ManojPatidar10/ai-scribe";
const GITHUB_REF = "refs/heads/main";

const githubKeys = createRemoteJWKSet(new URL(`${GITHUB_ISSUER}/.well-known/jwks`), {
  timeoutDuration: 6000,
  cooldownDuration: 30_000,
  cacheMaxAge: 10 * 60_000,
});

/**
 * True when `token` is an identity token that GitHub Actions signed for a workflow run
 * on the main branch of this app's repository, asked for with our audience.
 */
const WORKFLOW_PREFIX = "ManojPatidar10/ai-scribe/.github/workflows/";
const WORKFLOW_SUFFIX = "@refs/heads/main";

export async function verifyGithubOidc(token: string, workflows: string[] = ["sync-keys.yml", "physio-live-tests.yml"]): Promise<boolean> {
  if (!token || token.length > 8192 || token.split(".").length !== 3) return false;
  try {
    // Cheap look first, so a token from anyone else does not cost a key download.
    if (decodeJwt(token).iss !== GITHUB_ISSUER) return false;
    const { payload } = await jwtVerify(token, githubKeys, {
      issuer: GITHUB_ISSUER,
      audience: GITHUB_AUDIENCE,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "repository", "ref", "job_workflow_ref", "event_name"],
      clockTolerance: 30,
    });
    if (payload.repository !== GITHUB_REPOSITORY || payload.ref !== GITHUB_REF) {
      console.error("admin token refused: wrong repository or branch");
      return false;
    }
    // Only our own named workflows, and never runs started by someone else's pull request.
    const allowed = workflows.map((w) => WORKFLOW_PREFIX + w + WORKFLOW_SUFFIX);
    if (!allowed.includes(String(payload.job_workflow_ref)) || String(payload.event_name).startsWith("pull_request")) {
      console.error("admin token refused: workflow not allowed");
      return false;
    }
    return true;
  } catch (err) {
    console.error(`admin token refused: ${(err as { code?: string })?.code ?? "invalid"}`);
    return false;
  }
}

/** Admin routes: a GitHub identity token, or (unless `oidcOnly`) the self-test token header. */
export async function requireAdmin(req: Request, opts: { oidcOnly?: boolean } = {}): Promise<"oidc" | "selftest"> {
  const token = bearer(req);
  if (token && (await verifyGithubOidc(token, opts.oidcOnly ? ["sync-keys.yml"] : undefined))) return "oidc";
  if (!opts.oidcOnly) {
    const given = (req.headers.get("x-selftest-token") ?? "").trim();
    if (given && given.length <= 400) {
      const expected = await getSecret("selftest_token");
      if (expected && timingSafeEqual(given, expected)) return "selftest";
    }
  }
  await sleep(FAIL_DELAY_MS);
  throw new HttpError(401, "unauthorised", "This route needs an admin token.");
}
