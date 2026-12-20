// Shared helpers for the physio API tests (api.test.mjs) and the load test (load.mjs).
// Plain Node 22, no dependencies. Nothing here knows whether it is talking to the
// deployed backend or to the mock: it only needs a base URL.
//
//   node tests/physio/lib.mjs cleanup [--base <url>] [--older-than <minutes>]
//   deletes the test clinics on a backend (see cleanup() below).

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createHmac } from "node:crypto";

export const API_PREFIX = "/functions/v1/physio";
export const DEPLOYED_BASE = "https://ikqkelvxelclsrsyngez.supabase.co" + API_PREFIX;
export const MOCK_PORT = 4720;
export const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}${API_PREFIX}`;
/** The mock's fixed credentials. They open nothing but the mock. */
export const MOCK_INVITE_CODE = "TEST-INVITE-0001";
export const MOCK_SELFTEST_TOKEN = "mock-selftest-token";
export const OIDC_AUDIENCE = "physio-admin";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The backend signs every user in from its own IP address, and Supabase Auth allows
 * roughly this many sign-ups plus sign-ins per five minutes per IP. Tests share
 * tokens and stay well under it.
 */
export const AUTH_RATE_LIMIT = { attempts: 30, windowSeconds: 300 };

// ---------------------------------------------------------------- small helpers

const REGION = process.env.PHYSIO_REGION === "off" ? "" : process.env.PHYSIO_REGION || "ap-southeast-2";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The 6-digit code an authenticator app shows for a base32 key at a moment (TOTP, 30-second steps). */
export function totp(secret, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Today's date where a new clinic is (its default time zone), as YYYY-MM-DD. The backend dates a session this way when no date is sent. */
export function clinicToday(timeZone = "Australia/Sydney") {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** `const lap = stopwatch(); ...; lap()` gives the milliseconds since it was started. */
export function stopwatch() {
  const started = performance.now();
  return () => performance.now() - started;
}

/** Run `fn` and report how long it took: `{ value, ms }`. */
export async function timed(fn) {
  const lap = stopwatch();
  const value = await fn();
  return { value, ms: lap() };
}

/** The UTC date `offsetDays` from today, as YYYY-MM-DD. The backend counts days in UTC. */
export function today(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** A short random tag, lower case letters and digits, for names that must not collide. */
export function randomTag(length = 8) {
  let out = "";
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
}

/**
 * The p-th percentile (0 to 100) of a list of numbers, by the nearest-rank method:
 * the smallest value that at least p% of the values do not exceed. NaN for an empty list.
 */
export function percentile(values, p) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}

/** Count, mean, p50, p95, p99 and max of a list of latencies, rounded to a tenth of a millisecond. */
export function latencyStats(values) {
  const round = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
  if (!values.length) return { count: 0, min: null, mean: null, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
  return {
    count: sorted.length,
    min: round(sorted[0]),
    mean: round(sorted.reduce((sum, v) => sum + v, 0) / sorted.length),
    p50: round(at(50)),
    p95: round(at(95)),
    p99: round(at(99)),
    max: round(sorted[sorted.length - 1]),
  };
}

// ---------------------------------------------------------------- test media

/**
 * A valid WAV file of `seconds` of a quiet tone: 16 kHz, mono, 16-bit unless told
 * otherwise. Quiet, but well above digital silence, which the backend does not send
 * to the speech service.
 * @param {number} seconds
 * @param {{ sampleRate?: number, channels?: number, bitsPerSample?: number, frequency?: number, amplitude?: number }} [options]
 * @returns {Uint8Array}
 */
export function toneWav(seconds, { sampleRate = 16000, channels = 1, bitsPerSample = 16, frequency = 220, amplitude = 0.05 } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const bytesPerSample = bitsPerSample / 8;
  const dataBytes = frames * channels * bytesPerSample;
  const out = Buffer.alloc(44 + dataBytes);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVE", 8, "latin1");
  out.write("fmt ", 12, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  out.writeUInt16LE(channels * bytesPerSample, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(dataBytes, 40);
  const step = (2 * Math.PI * frequency) / sampleRate;
  for (let i = 0; i < frames; i++) {
    const level = Math.sin(step * i) * amplitude;
    for (let c = 0; c < channels; c++) {
      const at = 44 + (i * channels + c) * bytesPerSample;
      if (bitsPerSample === 16) out.writeInt16LE(Math.round(level * 32767), at);
      else if (bitsPerSample === 8) out.writeUInt8(Math.round(128 + level * 127), at);
    }
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** One second of a dark 32 x 32 frame as WebM (VP8): 571 bytes of real, playable video. */
export const TINY_WEBM_BASE64 =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAILEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggH17AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECPQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYhDsq8UHzo8iZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhB3NZQDgibCBILqBIJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYhDsq8UHzo8iWfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuMDAwMDAwMDAwAB9DtnXR54EAo7WBAACAkAIAnQEqIAAgAABHCIWFiIWEiAICAnWqAgf5AYvA/v8VD30fXCLIy//IMeSnoazXAKOVgQH0ALEBAAEQEAAYABhYL/QACHAAHFO7a5G7j7OBALeK94EB8YIBn/CBAw==";

/** The tiny video as bytes, for upload tests. @returns {Uint8Array} */
export function tinyWebm() {
  const b = Buffer.from(TINY_WEBM_BASE64, "base64");
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

// ---------------------------------------------------------------- API client

/**
 * What every client call answers. A call never throws for an HTTP error or a lost
 * connection: read `status` (0 when no answer arrived) and `body`.
 * @typedef {object} ApiResult
 * @property {number} status   HTTP status, or 0 when the request got no answer
 * @property {boolean} ok      true for 2xx
 * @property {any} body        the parsed JSON answer, or null
 * @property {string} text     the raw answer when it was not JSON, otherwise ""
 * @property {Headers|null} headers
 * @property {number} ms       time from sending the request to reading the whole answer
 * @property {"timeout"|"network"|""} failure   why status is 0
 * @property {string} method
 * @property {string} path
 */

/**
 * @typedef {object} RequestOptions
 * @property {any} [json]                 sent as a JSON body
 * @property {Uint8Array|Buffer} [raw]    sent as raw bytes (audio, video)
 * @property {string} [contentType]       for `raw`; "audio/wav" when left out
 * @property {string} [rawText]           sent as is, with content-type application/json (for malformed bodies)
 * @property {Record<string, string|number|boolean|null|undefined>} [query]
 * @property {Record<string, string>} [headers]
 * @property {string|null} [token]        overrides the client's bearer token; null sends none
 * @property {number} [timeoutMs]
 * @property {AbortSignal} [signal]
 */

/**
 * A small client for the physio API.
 * @param {object} options
 * @param {string} options.base            e.g. https://<project>.supabase.co/functions/v1/physio
 * @param {string|null} [options.token]    access token sent as a bearer token
 * @param {boolean|"1"|"speech"|null} [options.fake]  sends `x-fake-ai` (true means "1"); only test clinics honour it
 * @param {number} [options.timeoutMs]     default 30 seconds
 * @param {(result: ApiResult) => void} [options.onResult]  called with every answer (the load test records latencies here)
 */
export function createClient({ base, token = null, fake = null, timeoutMs = 30_000, onResult = null }) {
  const root = String(base).replace(/\/+$/, "");
  const fakeHeader = fake === true ? "1" : fake ? String(fake) : "";

  /**
   * @param {string} method
   * @param {string} path   starts with "/", e.g. "/patients"
   * @param {RequestOptions} [options]
   * @returns {Promise<ApiResult>}
   */
  async function request(method, path, options = {}) {
    const url = new URL(root + path);
    // As the app does: run the backend next to its database (Sydney) wherever this test runs from.
    // PHYSIO_REGION=off measures what a caller gets without it.
    if (REGION && /\.supabase\.co$/.test(url.hostname)) url.searchParams.set("forceFunctionRegion", REGION);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers = {};
    const bearer = options.token === undefined ? client.token : options.token;
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (fakeHeader) headers["x-fake-ai"] = fakeHeader;
    let body;
    if (options.raw !== undefined) {
      headers["content-type"] = options.contentType ?? "audio/wav";
      body = options.raw;
    } else if (options.rawText !== undefined) {
      headers["content-type"] = "application/json";
      body = options.rawText;
    } else if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    Object.assign(headers, options.headers ?? {});
    const limit = AbortSignal.timeout(options.timeoutMs ?? timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
    const lap = stopwatch();
    /** @type {ApiResult} */
    const result = { status: 0, ok: false, body: null, text: "", headers: null, ms: 0, failure: "", method, path };
    try {
      const res = await fetch(url, { method, headers, body, signal });
      const text = await res.text();
      result.status = res.status;
      result.ok = res.ok;
      result.headers = res.headers;
      try {
        result.body = text ? JSON.parse(text) : null;
      } catch (_) {
        result.text = text.slice(0, 2000);
      }
    } catch (err) {
      result.failure = err?.name === "TimeoutError" || limit.aborted ? "timeout" : "network";
      result.text = String(err?.cause?.code ?? err?.cause?.message ?? err?.message ?? err).slice(0, 200);
    }
    result.ms = lap();
    if (onResult) onResult(result);
    return result;
  }

  const client = {
    base: root,
    token,
    fake,
    request,
    /** A client for the same backend with another bearer token (null for none). */
    as: (otherToken) => createClient({ base: root, token: otherToken, fake, timeoutMs, onResult }),
    /** @param {string} path @param {RequestOptions} [o] */
    get: (path, o) => request("GET", path, o),
    /** @param {string} path @param {any} [json] @param {RequestOptions} [o] */
    post: (path, json, o) => request("POST", path, { json, ...o }),
    /** @param {string} path @param {any} [json] @param {RequestOptions} [o] */
    put: (path, json, o) => request("PUT", path, { json, ...o }),
    /** @param {string} path @param {any} [json] @param {RequestOptions} [o] */
    patch: (path, json, o) => request("PATCH", path, { json, ...o }),
    /** @param {string} path @param {RequestOptions} [o] */
    del: (path, o) => request("DELETE", path, o),

    // The routes both the tests and the load test use, by name.
    health: () => request("GET", "/health", { token: null }),
    /** @param {string} email @param {string} password */
    login: (email, password) => request("POST", "/auth/login", { json: { email, password }, token: null }),
    /** @param {string} refreshToken */
    refresh: (refreshToken) => request("POST", "/auth/refresh", { json: { refresh_token: refreshToken }, token: null }),
    /** @param {string} [q] */
    patients: (q) => request("GET", "/patients", { query: { q } }),
    /** @param {{ name: string, dob?: string|null, sex?: string|null, phone?: string|null, email?: string|null, condition?: string|null }} fields */
    createPatient: (fields) => request("POST", "/patients", { json: fields }),
    /** @param {string} id */
    patient: (id) => request("GET", `/patients/${id}`),
    /** @param {string} date YYYY-MM-DD */
    sessionsOn: (date) => request("GET", "/sessions", { query: { date } }),
    /** @param {{ patient_id: string, mode: "live"|"dictation", format_id: string, session_date?: string, consent?: { given: boolean, method?: string } }} fields */
    createSession: (fields) => request("POST", "/sessions", { json: fields }),
    /** @param {string} id */
    session: (id) => request("GET", `/sessions/${id}`),
    /** @param {string} id @param {object} changes */
    updateSession: (id, changes) => request("PATCH", `/sessions/${id}`, { json: changes }),
    /**
     * Send one audio chunk.
     * @param {string} id
     * @param {{ seq: number, start?: number, dur?: number, wav: Uint8Array, timeoutMs?: number }} chunk
     */
    transcribe: (id, { seq, start, dur, wav, timeoutMs: t }) =>
      request("POST", `/sessions/${id}/transcribe`, { query: { seq, start, dur }, raw: wav, contentType: "audio/wav", timeoutMs: t }),
    /** @param {string} id */
    assist: (id, o) => request("POST", `/sessions/${id}/assist`, o),
    /** @param {string} id @param {string} [formatId] */
    writeNote: (id, formatId, o) => request("POST", `/sessions/${id}/note`, { json: formatId ? { format_id: formatId } : {}, ...o }),
    /** @param {string} id */
    sign: (id, o) => request("POST", `/sessions/${id}/sign`, o),
    /** @param {string} patientId */
    generatePlan: (patientId, o) => request("POST", `/patients/${patientId}/plan/generate`, o),
    /** @param {string} patientId @param {object} plan */
    savePlan: (patientId, plan) => request("PUT", `/patients/${patientId}/plan`, { json: { plan } }),
    /** @param {string} patientId @param {boolean} published */
    publishPlan: (patientId, published) => request("POST", `/patients/${patientId}/plan/publish`, { json: { published } }),
    /** @param {string} patientId */
    share: (patientId) => request("POST", `/patients/${patientId}/share`),
    /** @param {string} shareToken */
    portal: (shareToken) => request("GET", `/portal/${shareToken}`, { token: null }),
    /** @param {string} shareToken @param {{ exercise_id: string, day: string, done: boolean, pain?: number|null, comment?: string }} entry */
    portalProgress: (shareToken, entry) => request("POST", `/portal/${shareToken}/progress`, { json: entry, token: null }),
  };
  return client;
}

// ---------------------------------------------------------------- admin routes and test accounts

/** True for a backend on this machine, which is taken to be the mock. */
export function isLocalBase(base) {
  try {
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(base).hostname);
  } catch (_) {
    return false;
  }
}

/** The backend refused a sign-up or sign-in because too many arrived from its address (HTTP 429). */
export class AuthRateLimitError extends Error {
  /** @param {string} what @param {ApiResult} result */
  constructor(what, result) {
    const wait = Number(result.headers?.get("retry-after"));
    super(
      `auth rate limit: ${what} was answered with 429 (${result.body?.error ?? "no code"}). The backend signs users in from one address and ` +
        `Supabase Auth allows about ${AUTH_RATE_LIMIT.attempts} sign-ups plus sign-ins per ${AUTH_RATE_LIMIT.windowSeconds / 60} minutes from it. ` +
        `Wait ${Number.isFinite(wait) && wait > 0 ? `${wait} seconds` : "five minutes"} and run again. This is not a bug in the route under test.`,
    );
    this.name = "AuthRateLimitError";
    this.retryAfterSeconds = Number.isFinite(wait) && wait > 0 ? wait : null;
    this.result = result;
  }
}

/**
 * Headers that open the admin routes.
 * In GitHub Actions (when the job has `id-token: write`) this asks GitHub for a FRESH
 * identity token with audience `physio-admin` on every call, because they expire within
 * minutes. Anywhere else it sends PHYSIO_SELFTEST_TOKEN as `x-selftest-token`.
 * For a backend on this machine (the mock) it always sends the self-test token, the
 * mock's own when the variable is not set.
 * @param {string} [base]
 * @returns {Promise<Record<string, string>>}
 */
export async function adminAuthHeaders(base = "") {
  const local = base && isLocalBase(base);
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!local && requestUrl && requestToken) {
    const url = new URL(requestUrl);
    url.searchParams.set("audience", OIDC_AUDIENCE);
    let lastProblem = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { headers: { authorization: `bearer ${requestToken}` }, signal: AbortSignal.timeout(15_000) });
        const data = await res.json().catch(() => null);
        if (res.ok && typeof data?.value === "string" && data.value) return { authorization: `Bearer ${data.value}` };
        lastProblem = `status ${res.status}`;
      } catch (err) {
        lastProblem = String(err?.message ?? err);
      }
      await sleep(500 * (attempt + 1));
    }
    throw new Error(`GitHub did not issue an identity token (${lastProblem}). The job needs "permissions: id-token: write".`);
  }
  const selftest = process.env.PHYSIO_SELFTEST_TOKEN || (local ? MOCK_SELFTEST_TOKEN : "");
  if (!selftest) {
    throw new Error(
      "No admin credentials. Outside GitHub Actions, set PHYSIO_SELFTEST_TOKEN to the backend's self-test token. " +
        "Inside GitHub Actions the job needs \"permissions: id-token: write\" and must run on the main branch.",
    );
  }
  return { "x-selftest-token": selftest };
}

const describeFailure = (r) => (r.status === 0 ? `no answer (${r.failure}: ${r.text})` : `${r.status} ${JSON.stringify(r.body ?? r.text).slice(0, 300)}`);

/**
 * Create a test clinic with one practitioner through POST /admin/test-account.
 * @param {string} base
 * @returns {Promise<{ email: string, password: string, clinic_id: string }>}
 */
export async function createTestAccount(base) {
  const client = createClient({ base });
  const r = await client.post("/admin/test-account", {}, { headers: await adminAuthHeaders(base), token: null });
  if (r.status === 429) throw new AuthRateLimitError("POST /admin/test-account", r);
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`POST /admin/test-account must answer 200 with { email, password, clinic_id } for a valid admin token. Got ${describeFailure(r)}.`);
  }
  if (typeof r.body?.email !== "string" || typeof r.body?.password !== "string" || typeof r.body?.clinic_id !== "string") {
    throw new Error(`POST /admin/test-account must answer { email, password, clinic_id }. Got ${JSON.stringify(r.body).slice(0, 300)}.`);
  }
  return r.body;
}

/**
 * Sign in once. A 429 is reported as an auth rate limit, never as a generic failure.
 * @param {string} base
 * @param {string} email
 * @param {string} password
 * @returns {Promise<{ session: { access_token: string, refresh_token: string, expires_at: number }, practitioner: any }>}
 */
export async function login(base, email, password) {
  const r = await createClient({ base }).login(email, password);
  if (r.status === 429) throw new AuthRateLimitError("POST /auth/login", r);
  if (r.status !== 200 || !r.body?.session?.access_token) {
    throw new Error(`POST /auth/login must answer 200 with { session, practitioner } for a test account's email and password. Got ${describeFailure(r)}.`);
  }
  return r.body;
}

/**
 * A test clinic, signed in and ready to use: one sign-up and one sign-in.
 * @param {string} base
 * @param {{ fake?: boolean|"1"|"speech"|null, timeoutMs?: number, onResult?: (r: ApiResult) => void }} [options]
 */
export async function createSignedInAccount(base, { fake = true, timeoutMs, onResult } = {}) {
  const account = await createTestAccount(base);
  const { session, practitioner } = await login(base, account.email, account.password);
  return { account, session, practitioner, client: createClient({ base, token: session.access_token, fake, timeoutMs, onResult }) };
}

/**
 * Delete test clinics through POST /admin/test-cleanup. With the default of 0 minutes
 * every test clinic goes, including those of a test run that is still going elsewhere.
 * @param {string} base
 * @param {{ olderThanMinutes?: number }} [options]
 * @returns {Promise<{ deleted_clinics: number }>}
 */
export async function cleanup(base, { olderThanMinutes = 0 } = {}) {
  const client = createClient({ base, timeoutMs: 120_000 });
  const r = await client.post("/admin/test-cleanup", { older_than_minutes: olderThanMinutes }, { headers: await adminAuthHeaders(base), token: null });
  if (r.status !== 200 || typeof r.body?.deleted_clinics !== "number") {
    throw new Error(`POST /admin/test-cleanup must answer 200 with { deleted_clinics }. Got ${describeFailure(r)}.`);
  }
  return r.body;
}

// ---------------------------------------------------------------- command line

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (i === -1) return undefined;
    return args[i].includes("=") ? args[i].slice(args[i].indexOf("=") + 1) : args[i + 1];
  };
  if (args[0] !== "cleanup") {
    console.log("Usage: node tests/physio/lib.mjs cleanup [--base <url>] [--older-than <minutes>]");
    process.exit(args[0] ? 1 : 0);
  }
  const base = flag("base") ?? process.env.PHYSIO_API_BASE ?? MOCK_BASE;
  const olderThanMinutes = Number(flag("older-than") ?? process.env.PHYSIO_CLEANUP_MINUTES ?? 0) || 0;
  try {
    const { deleted_clinics } = await cleanup(base, { olderThanMinutes });
    console.log(`Test cleanup on ${base}: ${deleted_clinics} test ${deleted_clinics === 1 ? "clinic" : "clinics"} deleted.`);
  } catch (err) {
    console.error(`Test cleanup on ${base} failed: ${err.message}`);
    process.exit(1);
  }
}
