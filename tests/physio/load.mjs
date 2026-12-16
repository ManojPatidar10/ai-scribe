#!/usr/bin/env node
// Load test for the physio backend. Plain Node 22, no dependencies.
//
//   cd tests && npm run test:physio-load                             # against the mock, started here
//   node physio/load.mjs --base https://<project>.supabase.co/functions/v1/physio --vus 25 --duration 60
//
// Each virtual practitioner loops through a realistic working session with
// `x-fake-ai: 1` (no paid calls): today's sessions, patient search, new patient, open
// the patient, a live session with consent, about six 20-second audio chunks a few
// hundred milliseconds apart, the assistant once, the note, an edit, signing, the plan
// (generate, save, publish), a share link, the patient's page and a progress tick.
//
// Sign-ins are rationed. The backend signs users in from one IP address and Supabase
// Auth allows about 30 sign-ups plus sign-ins per five minutes from it, so setup makes
// at most 5 test accounts, signs each in once, and the virtual practitioners share
// those tokens (25 practitioners = 5 accounts x 5). Nobody signs in inside the loop;
// a token is refreshed only if the run outlasts it.
//
// Options (flag, or environment variable):
//   --base URL            PHYSIO_API_BASE       backend; unset starts the mock
//   --vus N               PHYSIO_LOAD_VUS       virtual practitioners (25)
//   --duration S          PHYSIO_LOAD_DURATION  seconds of load after setup (60)
//   --ramp-up S           PHYSIO_LOAD_RAMP_UP   seconds over which practitioners start (10, or a sixth of the duration)
//   --think-ms MS         PHYSIO_LOAD_THINK_MS  pause between a practitioner's steps (400)
//   --accounts N          PHYSIO_LOAD_ACCOUNTS  test accounts to share, at most 5 (5)
//   --concurrency N       PHYSIO_LOAD_CONCURRENCY  most requests in flight at once (32)
//   --chunks N            PHYSIO_LOAD_CHUNKS    audio chunks per session (6)
//   --chunk-seconds S     PHYSIO_LOAD_CHUNK_SECONDS  length of each chunk (20)
//   --chunk-gap-ms MS     PHYSIO_LOAD_CHUNK_GAP_MS   pause between chunks (300)
//   --max-error-rate F    PHYSIO_LOAD_MAX_ERROR_RATE  fail above this share of errors (0.01)
//   --max-p95-ms MS       PHYSIO_LOAD_MAX_P95_MS     fail when a non-model route's p95 is above this (2000)
//   --out FILE            PHYSIO_LOAD_OUT       results file (load-results.json)
//   --no-cleanup                                keep the test clinics afterwards
// Admin credentials as in lib.mjs: GitHub's identity token in Actions, else PHYSIO_SELFTEST_TOKEN.

import { writeFile, appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  AuthRateLimitError, cleanup, createClient, createTestAccount, isLocalBase, latencyStats, login, MOCK_SELFTEST_TOKEN, randomTag, sleep, stopwatch, today, toneWav,
} from "./lib.mjs";

// ---------------------------------------------------------------- options

const argv = process.argv.slice(2);
function option(flag, env, fallback) {
  const i = argv.findIndex((a) => a === `--${flag}` || a.startsWith(`--${flag}=`));
  if (i !== -1) return argv[i].includes("=") ? argv[i].slice(argv[i].indexOf("=") + 1) : argv[i + 1];
  return process.env[env] ?? fallback;
}
const num = (v, name, { min = 0, max = Infinity } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.error(`--${name} must be a number from ${min} to ${max}; got ${v}`);
    process.exit(2);
  }
  return n;
};
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("node tests/physio/load.mjs [--base URL] [--vus 25] [--duration 60] [--ramp-up S] [--think-ms 400] [--accounts 5] [--concurrency 32] [--max-error-rate 0.01] [--max-p95-ms 2000] [--out load-results.json] [--no-cleanup]\nSee tests/physio/README.md.");
  process.exit(0);
}

const opts = {
  base: (option("base", "PHYSIO_API_BASE", "") || "").replace(/\/+$/, ""),
  vus: num(option("vus", "PHYSIO_LOAD_VUS", 25), "vus", { min: 1, max: 500 }),
  duration: num(option("duration", "PHYSIO_LOAD_DURATION", 60), "duration", { min: 1, max: 3600 }),
  rampUp: null,
  thinkMs: num(option("think-ms", "PHYSIO_LOAD_THINK_MS", 400), "think-ms", { max: 60_000 }),
  accounts: num(option("accounts", "PHYSIO_LOAD_ACCOUNTS", 5), "accounts", { min: 1, max: 5 }),
  concurrency: num(option("concurrency", "PHYSIO_LOAD_CONCURRENCY", 32), "concurrency", { min: 1, max: 500 }),
  chunks: num(option("chunks", "PHYSIO_LOAD_CHUNKS", 6), "chunks", { min: 1, max: 60 }),
  chunkSeconds: num(option("chunk-seconds", "PHYSIO_LOAD_CHUNK_SECONDS", 20), "chunk-seconds", { min: 1, max: 30 }),
  chunkGapMs: num(option("chunk-gap-ms", "PHYSIO_LOAD_CHUNK_GAP_MS", 300), "chunk-gap-ms", { max: 60_000 }),
  maxErrorRate: num(option("max-error-rate", "PHYSIO_LOAD_MAX_ERROR_RATE", 0.01), "max-error-rate", { max: 1 }),
  maxP95: num(option("max-p95-ms", "PHYSIO_LOAD_MAX_P95_MS", 2000), "max-p95-ms", { min: 1 }),
  out: option("out", "PHYSIO_LOAD_OUT", "load-results.json"),
  cleanup: !argv.includes("--no-cleanup") && process.env.PHYSIO_LOAD_CLEANUP !== "0",
};
opts.rampUp = num(option("ramp-up", "PHYSIO_LOAD_RAMP_UP", Math.min(10, Math.round(opts.duration / 6))), "ramp-up", { max: opts.duration });
opts.accounts = Math.min(opts.accounts, opts.vus);

/** Routes that call the speech service or the writing model on a real clinic. Their latency is reported but not held to the p95 threshold. */
const MODEL_ROUTES = new Set([
  "POST /sessions/:id/transcribe", "POST /sessions/:id/assist", "POST /sessions/:id/note", "POST /sessions/:id/sign",
  "POST /patients/:id/plan/generate", "POST /patients/:id/exercises/describe", "POST /patients/:id/documents", "POST /day-summary",
]);

// ---------------------------------------------------------------- recording

const stats = new Map(); // route -> { latencies: [], count, errors: { status: n } }
let totalRequests = 0;
let totalErrors = 0;
let loadStarted = 0;
let loadEnded = 0;
let iterations = 0;
let failedIterations = 0;
const problems = new Map(); // "route status code" -> count, for the report

function routeOf(method, path) {
  const clean = path.split("?")[0].replace(/\/portal\/[^/]+/, "/portal/:token").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id");
  return `${method} ${clean}`;
}
function record(r) {
  if (!loadStarted || loadEnded) return; // setup and cleanup are not part of the measurement
  const key = routeOf(r.method, r.path);
  let s = stats.get(key);
  if (!s) stats.set(key, (s = { latencies: [], count: 0, errors: {} }));
  s.count++;
  totalRequests++;
  s.latencies.push(r.ms);
  if (!r.ok) {
    const status = r.status || `no answer (${r.failure})`;
    s.errors[status] = (s.errors[status] ?? 0) + 1;
    totalErrors++;
    const label = `${key} -> ${status} ${r.body?.error ?? ""}`.trim();
    problems.set(label, (problems.get(label) ?? 0) + 1);
  }
}

// ---------------------------------------------------------------- a fair client: capped concurrency, honours retry-after

let inFlight = 0;
const waiting = [];
async function slot() {
  if (inFlight < opts.concurrency) {
    inFlight++;
    return;
  }
  await new Promise((r) => waiting.push(r));
  inFlight++;
}
function release() {
  inFlight--;
  waiting.shift()?.();
}

let stopping = false;
const stopController = new AbortController();

/** Wraps a lib client so every call waits for a free slot and backs off as the server asks. */
function fairClient(base, account) {
  const inner = createClient({ base, token: account.token, fake: true, timeoutMs: 60_000, onResult: record });
  async function request(method, path, o = {}) {
    for (let attempt = 0; ; attempt++) {
      await ensureFresh(account);
      await slot();
      let r;
      try {
        r = await inner.request(method, path, { ...o, token: o.token === undefined ? account.token : o.token, signal: stopController.signal });
      } finally {
        release();
      }
      const retryable = r.status === 429 || r.status === 503;
      if (!retryable || attempt >= 2 || stopping) return r;
      const wait = Number(r.headers?.get("retry-after"));
      await sleep(Math.min(30_000, Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1000 * 2 ** attempt));
    }
  }
  return { request, get: (p, o) => request("GET", p, o), post: (p, json, o) => request("POST", p, { json, ...o }), put: (p, json, o) => request("PUT", p, { json, ...o }), patch: (p, json, o) => request("PATCH", p, { json, ...o }) };
}

/** Refresh an account's token once, shared by every practitioner on it, if the run outlasts the token. */
async function ensureFresh(account) {
  if (account.expires_at - 120 > Date.now() / 1000) return;
  account.refreshing ??= (async () => {
    const r = await createClient({ base: account.base }).refresh(account.refresh_token);
    if (r.status === 429) throw new AuthRateLimitError("POST /auth/refresh", r);
    if (r.status !== 200) throw new Error(`POST /auth/refresh failed with ${r.status}; the run outlasted the access token.`);
    Object.assign(account, { token: r.body.session.access_token, refresh_token: r.body.session.refresh_token, expires_at: r.body.session.expires_at });
  })().finally(() => {
    account.refreshing = null;
  });
  await account.refreshing;
}

// ---------------------------------------------------------------- the working session

const CHUNK = toneWav(opts.chunkSeconds);

class StepFailed extends Error {}
function need(r, what) {
  if (!r.ok) throw new StepFailed(`${what}: ${r.status || r.failure} ${r.body?.error ?? ""}`);
  return r.body;
}

async function workingSession(api, vu, n) {
  const think = () => (opts.thinkMs ? sleep(opts.thinkMs * (0.5 + Math.random())) : null);
  need(await api.get("/sessions", { query: { date: today() } }), "list today's sessions");
  await think();
  need(await api.get("/patients", { query: { q: "load" } }), "search patients");
  await think();
  const patient = need(await api.post("/patients", { name: `Load Patient ${vu}-${n} ${randomTag(4)}`, condition: "Knee pain (load test)" }), "create patient").patient;
  need(await api.get(`/patients/${patient.id}`), "open patient");
  await think();
  const session = need(await api.post("/sessions", { patient_id: patient.id, mode: "live", format_id: "followup", consent: { given: true, method: "verbal" } }), "start live session").session;
  for (let seq = 0; seq < opts.chunks && !stopping; seq++) {
    need(await api.request("POST", `/sessions/${session.id}/transcribe`, { query: { seq, start: seq * opts.chunkSeconds, dur: opts.chunkSeconds }, raw: CHUNK, contentType: "audio/wav" }), `audio chunk ${seq}`);
    if (seq === Math.floor(opts.chunks / 2)) need(await api.post(`/sessions/${session.id}/assist`), "live assistant");
    await sleep(opts.chunkGapMs);
  }
  if (stopping) return;
  const drafted = need(await api.post(`/sessions/${session.id}/note`, {}), "write note").session;
  await think();
  const note = structuredClone(drafted.note);
  if (note.sections[0]) note.sections[0].lines = [...note.sections[0].lines, "Edited during the load test."];
  need(await api.patch(`/sessions/${session.id}`, { note }), "save edited note");
  await think();
  need(await api.post(`/sessions/${session.id}/sign`), "sign note");
  await think();
  const plan = need(await api.post(`/patients/${patient.id}/plan/generate`), "generate plan").plan;
  plan.patient_view.headline = `${plan.patient_view.headline} (checked)`;
  need(await api.put(`/patients/${patient.id}/plan`, { plan }), "save plan");
  need(await api.post(`/patients/${patient.id}/plan/publish`, { published: true }), "publish plan");
  await think();
  const token = need(await api.post(`/patients/${patient.id}/share`), "create share link").share_token;
  const portal = need(await api.get(`/portal/${token}`, { token: null }), "open patient page");
  const exercise = portal.exercises?.[0]?.id;
  if (exercise) need(await api.post(`/portal/${token}/progress`, { exercise_id: exercise, day: today(), done: true, pain: 2 }, { token: null }), "post progress");
}

async function virtualPractitioner(vu, api, startDelayMs, endAt) {
  await sleep(startDelayMs);
  for (let n = 0; !stopping && Date.now() < endAt; n++) {
    try {
      await workingSession(api, vu, n);
      iterations++;
    } catch (err) {
      if (stopping && (err?.name === "AbortError" || err instanceof StepFailed)) return;
      failedIterations++;
      if (!(err instanceof StepFailed)) throw err;
      await sleep(1000); // a failed step: a short pause, then a fresh working session
    }
  }
}

// ---------------------------------------------------------------- report

function fmt(n) {
  return n === null || n === undefined || Number.isNaN(n) ? "-" : String(Math.round(n));
}

function buildReport(status) {
  const seconds = loadStarted ? ((loadEnded || Date.now()) - loadStarted) / 1000 : 0;
  const routes = [...stats.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([route, s]) => {
    const l = latencyStats(s.latencies);
    const errors = Object.values(s.errors).reduce((a, b) => a + b, 0);
    return { route, model_route: MODEL_ROUTES.has(route), count: s.count, errors, errors_by_status: s.errors, p50_ms: l.p50, p95_ms: l.p95, p99_ms: l.p99, max_ms: l.max, mean_ms: l.mean };
  });
  const errorRate = totalRequests ? totalErrors / totalRequests : 0;
  const slow = routes.filter((r) => !r.model_route && r.p95_ms !== null && r.p95_ms > opts.maxP95);
  const breaches = [];
  if (errorRate > opts.maxErrorRate) breaches.push(`error rate ${(errorRate * 100).toFixed(2)}% is over ${(opts.maxErrorRate * 100).toFixed(2)}%`);
  for (const r of slow) breaches.push(`${r.route} p95 ${Math.round(r.p95_ms)} ms is over ${opts.maxP95} ms`);
  if (!totalRequests) breaches.push("no requests were measured");
  return {
    status,
    base: opts.base,
    started_at: loadStarted ? new Date(loadStarted).toISOString() : null,
    options: { vus: opts.vus, duration_s: opts.duration, ramp_up_s: opts.rampUp, think_ms: opts.thinkMs, accounts: opts.accounts, concurrency: opts.concurrency, chunks: opts.chunks, chunk_seconds: opts.chunkSeconds, chunk_gap_ms: opts.chunkGapMs },
    thresholds: { max_error_rate: opts.maxErrorRate, max_p95_ms_non_model: opts.maxP95 },
    totals: { requests: totalRequests, errors: totalErrors, error_rate: Math.round(errorRate * 10000) / 10000, seconds: Math.round(seconds * 10) / 10, throughput_rps: seconds ? Math.round((totalRequests / seconds) * 10) / 10 : 0, working_sessions: iterations, failed_working_sessions: failedIterations },
    routes,
    problems: Object.fromEntries([...problems.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)),
    breaches,
    passed: status === "finished" && breaches.length === 0,
  };
}

function printTable(report) {
  const head = ["route", "count", "errors", "p50", "p95", "p99", "max"];
  const rows = report.routes.map((r) => [r.route + (r.model_route ? " *" : ""), r.count, r.errors ? `${r.errors} (${Object.entries(r.errors_by_status).map(([s, n]) => `${s}x${n}`).join(" ")})` : "0", fmt(r.p50_ms), fmt(r.p95_ms), fmt(r.p99_ms), fmt(r.max_ms)].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  console.log("");
  console.log(line(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  rows.forEach((r) => console.log(line(r)));
  const t = report.totals;
  console.log("");
  console.log(`Latencies in ms. * = calls speech or the writing model on a real clinic (not held to the p95 threshold).`);
  console.log(`${t.requests} requests in ${t.seconds} s (${t.throughput_rps}/s), ${t.errors} errors (${(t.error_rate * 100).toFixed(2)}%), ${t.working_sessions} working sessions completed, ${t.failed_working_sessions} broken off.`);
  if (Object.keys(report.problems).length) {
    console.log("Most frequent errors:");
    for (const [k, v] of Object.entries(report.problems).slice(0, 8)) console.log(`  ${v} x ${k}`);
  }
  console.log(report.passed ? "PASSED: within the thresholds." : `FAILED: ${report.breaches.join("; ") || report.status}`);
}

function markdown(report) {
  const t = report.totals;
  const lines = [
    "## Physio load test",
    "",
    `${report.passed ? "Passed" : "**Failed**"}: ${report.options.vus} virtual practitioners on ${report.options.accounts} shared test accounts for ${report.options.duration_s} s against \`${report.base}\`.`,
    "",
    `${t.requests} requests, ${t.throughput_rps} per second, ${t.errors} errors (${(t.error_rate * 100).toFixed(2)}%), ${t.working_sessions} working sessions completed.`,
    "",
    "| Route | Count | Errors | p50 ms | p95 ms | p99 ms | Max ms |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...report.routes.map((r) => `| \`${r.route}\`${r.model_route ? " (model)" : ""} | ${r.count} | ${r.errors ? `${r.errors} (${Object.entries(r.errors_by_status).map(([s, n]) => `${s}: ${n}`).join(", ")})` : 0} | ${fmt(r.p50_ms)} | ${fmt(r.p95_ms)} | ${fmt(r.p99_ms)} | ${fmt(r.max_ms)} |`),
    "",
    `Thresholds: error rate at most ${(report.thresholds.max_error_rate * 100).toFixed(2)}%, p95 of non-model routes at most ${report.thresholds.max_p95_ms_non_model} ms.`,
  ];
  if (report.breaches.length) lines.push("", ...report.breaches.map((b) => `- ${b}`));
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- main

let mock = null;
let setupDone = false;
let finishing = null;

async function finish(status, exitCode) {
  if (finishing) return finishing;
  finishing = (async () => {
    stopping = true;
    stopController.abort();
    loadEnded ||= Date.now();
    const report = buildReport(status);
    try {
      if (opts.cleanup) {
        const { deleted_clinics } = await cleanup(opts.base, { olderThanMinutes: 0 });
        console.log(`Test cleanup: ${deleted_clinics} test clinics deleted.`);
        report.cleanup = { deleted_clinics };
      }
    } catch (err) {
      console.error(`Test cleanup failed: ${err.message}`);
      report.cleanup = { error: err.message };
    }
    if (loadStarted) printTable(report);
    try {
      await writeFile(resolve(opts.out), JSON.stringify(report, null, 2));
      console.log(`Results written to ${resolve(opts.out)}`);
    } catch (err) {
      console.error(`Could not write ${opts.out}: ${err.message}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY && loadStarted) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown(report)).catch(() => {});
    if (mock) await mock.close();
    process.exit(exitCode ?? (report.passed ? 0 : 1));
  })();
  return finishing;
}

process.on("SIGINT", () => {
  console.log("\nStopping: cleaning up the test clinics first (press Ctrl-C again to quit at once).");
  process.once("SIGINT", () => process.exit(130));
  finish("interrupted", 130);
});
process.on("SIGTERM", () => finish("terminated", 143));

try {
  if (!opts.base) {
    const { startMock } = await import("./mock-backend.mjs");
    mock = await startMock({ port: 0, staticDir: false, failDelayMs: 20, authLimit: { max: 30, windowSeconds: 300 } });
    opts.base = mock.apiBase;
    process.env.PHYSIO_SELFTEST_TOKEN ||= MOCK_SELFTEST_TOKEN;
    console.log(`No --base given: started the mock at ${opts.base}`);
  }
  console.log(`Load test: ${opts.vus} virtual practitioners on ${opts.accounts} shared test accounts, ${opts.duration} s (ramp-up ${opts.rampUp} s), against ${opts.base}${isLocalBase(opts.base) ? " (local)" : ""}`);

  // Setup: at most 5 accounts, each signed in exactly once.
  const lap = stopwatch();
  const accounts = [];
  for (let i = 0; i < opts.accounts; i++) {
    const made = await createTestAccount(opts.base);
    const { session } = await login(opts.base, made.email, made.password);
    accounts.push({ base: opts.base, token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at, refreshing: null });
  }
  setupDone = true;
  console.log(`Setup: ${accounts.length} test accounts made and signed in (${accounts.length * 2} auth calls) in ${Math.round(lap())} ms.`);

  loadStarted = Date.now();
  const endAt = loadStarted + opts.duration * 1000;
  const runners = [];
  for (let vu = 0; vu < opts.vus; vu++) {
    const account = accounts[vu % accounts.length];
    const delay = opts.vus > 1 ? Math.round((opts.rampUp * 1000 * vu) / (opts.vus - 1)) : 0;
    runners.push(virtualPractitioner(vu, fairClient(opts.base, account), delay, endAt));
  }
  const ticker = setInterval(() => {
    const s = Math.round((Date.now() - loadStarted) / 1000);
    console.log(`  ${s} s: ${totalRequests} requests, ${totalErrors} errors, ${iterations} working sessions, ${inFlight} in flight`);
  }, 10_000);
  await Promise.all(runners);
  clearInterval(ticker);
  loadEnded = Date.now();
  await finish("finished");
} catch (err) {
  console.error(err instanceof AuthRateLimitError ? err.message : `The load test stopped with an error: ${err?.stack ?? err}`);
  await finish(err instanceof AuthRateLimitError ? "auth rate limit" : "error", 1);
}
