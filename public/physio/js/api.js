// Every call the physio app makes to its backend. Screens import `api` and `auth`
// from here and never call fetch themselves. Paths and shapes: docs/physio/SPEC.md.

export const API_BASE = window.__PHYSIO_API_BASE__ || "https://ikqkelvxelclsrsyngez.supabase.co/functions/v1/physio";

// The backend runs wherever the caller is unless told otherwise, and the database is in Sydney.
// Run next to the database: one long trip from the browser instead of one for every query.
const REGION = window.__PHYSIO_API_BASE__ ? "" : "ap-southeast-2";

export class ApiError extends Error {
  /**
   * @param {number} status HTTP status, or 0 when the request never reached the server
   * @param {string} code machine-readable reason, e.g. "consent_required"
   * @param {string} message a sentence the user can read
   */
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const KEY_SESSION = "physio.session";
const KEY_WHO = "physio.practitioner";
const listeners = new Set();

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch (_) {
    return null;
  }
}

function write(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {
    // Private browsing can refuse storage. The session then lasts until the tab closes.
  }
}

let memory = { session: read(KEY_SESSION), practitioner: read(KEY_WHO) };

let leftWhy = "";
let heldCode = null;
let heldStart = null;

/** Who is signed in. `auth.onChange(fn)` fires on sign-in, sign-out and profile changes. */
export const auth = {
  get session() {
    return memory.session;
  },
  get practitioner() {
    return memory.practitioner;
  },
  signedIn() {
    return Boolean(memory.session?.access_token);
  },
  save(session, practitioner) {
    if (session) memory.session = session;
    if (practitioner) memory.practitioner = practitioner;
    write(KEY_SESSION, memory.session);
    write(KEY_WHO, memory.practitioner);
    listeners.forEach((fn) => fn());
  },
  /** Signs out. `why` is shown once on the sign-in screen, for a sign-out the person did not choose. */
  clear(why = "") {
    memory = { session: null, practitioner: null };
    leftWhy = why;
    write(KEY_SESSION, null);
    write(KEY_WHO, null);
    listeners.forEach((fn) => fn());
  },
  takeWhy() {
    const why = leftWhy;
    leftWhy = "";
    return why;
  },
  /** A message for the sign-in screen, shown once. */
  say(why) {
    leftWhy = why;
  },
  /** The session of a sign-in that still needs the authenticator code (after Google). Taken once by the sign-in screen. */
  holdCode(session) {
    heldCode = session;
  },
  takeCode() {
    const held = heldCode;
    heldCode = null;
    return held;
  },
  /** A new Google address on its way to the "start" screen: { session, email, name, invites, clinic_name }. Kept for this tab only. */
  holdStart(newcomer) {
    heldStart = newcomer;
  },
  get start() {
    return heldStart;
  },
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

let refreshing = null;

async function refreshSession() {
  if (!memory.session?.refresh_token) throw new ApiError(401, "unauthorised", "Sign in again to continue.");
  if (!refreshing) {
    refreshing = send("POST", "/auth/refresh", { body: { refresh_token: memory.session.refresh_token }, open: true })
      .then((data) => auth.save(data.session, null))
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

// A request can get no answer at all: the connection is cut, or the hosting platform answers in the
// app's place while it restarts a worker. Reads, and writes that give the same result when done twice,
// are then sent again by themselves. Anything else is left to the person, who can see what happened.
const WAITS = [600, 1800];
const GATEWAY = new Set([502, 503, 504, 546]);

/** May this request be sent a second time without asking? `again` marks a POST that is safe to repeat. */
export function repeatable(method, path, opts = {}) {
  if (opts.raw) return false; // recordings have their own queue (outbox.js)
  if (method === "GET" || method === "PUT" || method === "DELETE") return true;
  if (method === "PATCH") return path !== "/me/password";
  return opts.again === true;
}

const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }, { once: true });
  });

async function send(method, path, opts = {}) {
  let unanswered = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendOnce(method, path, opts);
    } catch (err) {
      const lost = err instanceof ApiError && (err.status === 0 || err.code === "no_answer");
      // A delete that was carried out the first time finds nothing the second time: that is success.
      if (unanswered && method === "DELETE" && err instanceof ApiError && err.status === 404) return { ok: true };
      if (!lost || attempt >= WAITS.length || !repeatable(method, path, opts) || navigator.onLine === false) throw err;
      unanswered = true;
      await pause(WAITS[attempt], opts.signal);
    }
  }
}

async function sendOnce(method, path, { body, query, raw, open = false, signal, token } = {}) {
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  if (REGION) url.searchParams.set("forceFunctionRegion", REGION);
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  else if (!open && memory.session?.access_token) headers.authorization = "Bearer " + memory.session.access_token;
  if (window.__PHYSIO_FAKE_AI__) headers["x-fake-ai"] = "1";
  let payload;
  if (raw) {
    headers["content-type"] = raw.type;
    payload = raw.bytes;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, signal });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    throw new ApiError(0, "offline", "Could not reach the server. Check the internet connection and try again.");
  }
  let data = null;
  let unreadable = false;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
    unreadable = true;
  }
  // The answer began and was cut off before it finished: the same as no answer.
  if (res.ok && unreadable && res.status !== 204) throw new ApiError(0, "offline", "The server's answer did not arrive in full. Try again.");
  if (!res.ok) {
    // The app's own errors always carry a code. A bare 502, 503 or 504 came from the platform in front of it.
    if (!data?.error && GATEWAY.has(res.status)) throw new ApiError(res.status, "no_answer", "The server did not answer. Try again.");
    throw new ApiError(res.status, data?.error || "error", data?.message || "Something went wrong (" + res.status + "). Try again.");
  }
  return data;
}

/** Signed-in request. An expired token is refreshed once, then the request is repeated. */
async function call(method, path, opts = {}) {
  if (opts.open) return send(method, path, opts);
  const soon = Date.now() / 1000 + 30;
  if (memory.session?.expires_at && memory.session.expires_at < soon) {
    try {
      await refreshSession();
    } catch (_) {
      // Fall through: the request below reports the real problem.
    }
  }
  const sentWith = memory.session?.access_token;
  try {
    return await send(method, path, opts);
  } catch (err) {
    if (err instanceof ApiError && err.code === "two_step_needed") {
      // The clinic now requires two-step sign-in. Learn that, so the app can take the person to set it up.
      await send("GET", "/me").then((d) => auth.save(null, d.practitioner), () => {});
      throw err;
    }
    if (err instanceof ApiError && err.code === "suspended") {
      // The clinic owner turned this person's access off: nothing opens any more, so sign out and say why.
      auth.clear(err.message);
      throw err;
    }
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    if (err.code === "mfa_required") {
      // This session never gave the authenticator code. Only a fresh sign-in can.
      auth.clear();
      throw new ApiError(401, "unauthorised", "Sign in again and enter the code from your authenticator app.");
    }
    // Another request sent at the same moment may already have fetched a new token: use it, do not fetch a second.
    if (memory.session?.access_token && memory.session.access_token !== sentWith) return send(method, path, opts);
    try {
      await refreshSession();
    } catch (_) {
      auth.clear();
      throw new ApiError(401, "unauthorised", "You have been signed out. Sign in again to continue.");
    }
    return send(method, path, opts);
  }
}

const id = encodeURIComponent;

export const api = {
  health: () => send("GET", "/health", { open: true }),

  // Accounts
  async signup(details) {
    const data = await send("POST", "/auth/signup", { body: details, open: true });
    auth.save(data.session, data.practitioner);
    return data.practitioner;
  },
  async login(email, password) {
    const data = await send("POST", "/auth/login", { body: { email, password }, open: true });
    // Two-step sign-in: nothing is kept until the code is given.
    if (data.mfa_required) return { needsCode: true, pending: data.session };
    auth.save(data.session, data.practitioner);
    return data.practitioner;
  },
  async finishLogin(pending, code) {
    const data = await send("POST", "/auth/mfa/verify", { body: { code }, open: true, token: pending.access_token });
    auth.save(data.session, data.practitioner);
    return data.practitioner;
  },
  // Google sign-in. `providers` says whether it is switched on and where the browser goes to start it.
  providers: () => send("GET", "/auth/providers", { open: true }),
  async googleSignIn(details) {
    const data = await send("POST", "/auth/google", { body: details, open: true });
    // A Google address with no account yet: nothing is saved until they choose what to do (see googleFinish).
    if (data.new_person) return { newPerson: { session: data.session, email: data.email, name: data.name, invites: data.invites || [] } };
    if (data.mfa_required) return { needsCode: true, pending: data.session };
    auth.save(data.session, data.practitioner);
    return data.practitioner;
  },
  /** A new Google address joins a clinic that invited it ({ invite_id }) or starts its own ({ clinic_name, name }). */
  async googleFinish(session, details) {
    const data = await send("POST", "/auth/google/finish", { body: details, open: true, token: session.access_token });
    auth.save(session, data.practitioner);
    return data.practitioner;
  },
  async googleConnect(details) {
    const data = await call("POST", "/me/google", { body: details });
    auth.save(null, data.practitioner);
    return data.practitioner;
  },
  async googleDisconnect() {
    const data = await call("DELETE", "/me/google");
    auth.save(null, data.practitioner);
    return data.practitioner;
  },
  twoStepStart: () => call("POST", "/me/two-step"),
  async twoStepConfirm(factor_id, code) {
    const data = await call("POST", "/me/two-step/confirm", { body: { factor_id, code } });
    auth.save(data.session, data.practitioner);
    return data.practitioner;
  },
  async twoStepOff() {
    const data = await call("DELETE", "/me/two-step");
    auth.save(null, data.practitioner);
    return data.practitioner;
  },
  memberTwoStepOff: (memberId) => call("POST", "/clinic/members/" + id(memberId) + "/two-step-off"),
  logout() {
    auth.clear();
  },
  async me() {
    const data = await call("GET", "/me");
    auth.save(null, data.practitioner);
    return data.practitioner;
  },
  async updateMe(changes) {
    const data = await call("PATCH", "/me", { body: changes });
    auth.save(null, data.practitioner);
    return data.practitioner;
  },

  // Clinic
  clinic: () => call("GET", "/clinic"),
  renameClinic: (name) => call("PATCH", "/clinic", { body: { name } }),
  newJoinCode: () => call("POST", "/clinic/join-code"),

  // Note formats
  formats: () => call("GET", "/formats").then((d) => d.formats),
  createFormat: (format) => call("POST", "/formats", { body: format }).then((d) => d.format),
  updateFormat: (formatId, changes) => call("PATCH", "/formats/" + id(formatId), { body: changes }).then((d) => d.format),
  deleteFormat: (formatId) => call("DELETE", "/formats/" + id(formatId)),

  // Patients
  patients: (q) => call("GET", "/patients", { query: { q } }).then((d) => d.patients),
  createPatient: (details) => call("POST", "/patients", { body: details }).then((d) => d.patient),
  /** @returns PatientDetail: { patient, sessions, plan, published, published_at, documents, videos, progress } */
  patient: (patientId) => call("GET", "/patients/" + id(patientId)),
  updatePatient: (patientId, changes) => call("PATCH", "/patients/" + id(patientId), { body: changes }).then((d) => d.patient),
  deletePatient: (patientId) => call("DELETE", "/patients/" + id(patientId)),

  // Sessions
  sessionsOn: (date) => call("GET", "/sessions", { query: { date } }).then((d) => d.sessions),
  createSession: (details) => call("POST", "/sessions", { body: details }).then((d) => d.session),
  session: (sessionId, opts) => call("GET", "/sessions/" + id(sessionId), opts).then((d) => d.session),
  updateSession: (sessionId, changes) => call("PATCH", "/sessions/" + id(sessionId), { body: changes }).then((d) => d.session),
  deleteSession: (sessionId) => call("DELETE", "/sessions/" + id(sessionId)),
  /** Send one audio chunk. `wav` is a Uint8Array of 16 kHz mono WAV. Answers { seq, text, provider }. */
  transcribe: (sessionId, { seq, start, duration, wav }) =>
    call("POST", "/sessions/" + id(sessionId) + "/transcribe", {
      query: { seq, start: Math.round(start * 1000) / 1000, dur: Math.round(duration * 1000) / 1000 },
      raw: { type: "audio/wav", bytes: wav },
    }),
  assist: (sessionId) => call("POST", "/sessions/" + id(sessionId) + "/assist").then((d) => d.assistant),
  writeNote: (sessionId, formatId) =>
    call("POST", "/sessions/" + id(sessionId) + "/note", { body: formatId ? { format_id: formatId } : {} }).then((d) => d.session),
  signSession: (sessionId) => call("POST", "/sessions/" + id(sessionId) + "/sign").then((d) => d.session),

  // Plan and exercises. Each answers { plan, published, published_at }.
  generatePlan: (patientId) => call("POST", "/patients/" + id(patientId) + "/plan/generate"),
  savePlan: (patientId, plan) => call("PUT", "/patients/" + id(patientId) + "/plan", { body: { plan } }),
  publishPlan: (patientId, published) => call("POST", "/patients/" + id(patientId) + "/plan/publish", { body: { published }, again: true }),
  describeExercise: (patientId, name) =>
    call("POST", "/patients/" + id(patientId) + "/exercises/describe", { body: { name } }).then((d) => d.exercise),

  // Documents
  createDocument: (patientId, details) => call("POST", "/patients/" + id(patientId) + "/documents", { body: details }).then((d) => d.document),
  document: (documentId) => call("GET", "/documents/" + id(documentId)).then((d) => d.document),
  updateDocument: (documentId, changes) => call("PATCH", "/documents/" + id(documentId), { body: changes }).then((d) => d.document),
  deleteDocument: (documentId) => call("DELETE", "/documents/" + id(documentId)),

  // Patient link
  share: (patientId) => call("POST", "/patients/" + id(patientId) + "/share").then((d) => d.share_token),
  unshare: (patientId) => call("DELETE", "/patients/" + id(patientId) + "/share"),

  // Exercise videos: ask for an upload address, send the file, then confirm.
  async addVideo(patientId, { exercise_id, title, file }) {
    const made = await call("POST", "/patients/" + id(patientId) + "/videos", {
      body: { exercise_id, title: title || "", content_type: file.type, size_bytes: file.size },
    });
    await putFile(made.upload.url, file);
    return call("POST", "/videos/" + id(made.video.id) + "/ready", { again: true }).then((d) => d.video);
  },
  deleteVideo: (videoId) => call("DELETE", "/videos/" + id(videoId)),

  // Files on a patient's record: ask for an upload address, send the file, then confirm.
  async addFile(patientId, file) {
    const made = await call("POST", "/patients/" + id(patientId) + "/files", { body: { name: file.name, content_type: file.type, size_bytes: file.size } });
    await putFile(made.file.upload_url, file, "file");
    return call("POST", "/files/" + id(made.file.id) + "/ready", { again: true }).then((d) => d.files);
  },
  deleteFile: (fileId) => call("DELETE", "/files/" + id(fileId)),

  // Outcome measures: a pain score, or the patient's own activities scored 0 to 10.
  addOutcome: (patientId, record) => call("POST", "/patients/" + id(patientId) + "/outcomes", { body: record }).then((d) => d.outcomes),
  deleteOutcome: (outcomeId) => call("DELETE", "/outcomes/" + id(outcomeId)),
  exportPatient: (patientId) => call("GET", "/patients/" + id(patientId) + "/export"),

  // Passwords
  resetLink: (memberId) => call("POST", "/clinic/members/" + id(memberId) + "/reset"),
  resetPassword: (token, password) => send("POST", "/auth/reset", { body: { token, password }, open: true }),
  changePassword: (current_password, new_password) => call("PATCH", "/me/password", { body: { current_password, new_password } }),

  daySummary: (date) => call("POST", "/day-summary", { body: { date } }),

  // Practice patient, feedback, and the owner's whole-clinic download and closing
  samplePatient: () => call("POST", "/patients/sample"),
  sendFeedback: (text, page) => call("POST", "/feedback", { body: { text, page } }),
  /** Everything the clinic holds, as one object. `onProgress(done, total)` is called after each page. */
  async exportClinic(onProgress) {
    let out = null;
    for (let offset = 0; offset !== null; ) {
      const page = await call("GET", "/clinic/export", { query: { offset } });
      if (!out) out = { exported_at: page.exported_at, exported_by: page.exported_by, clinic: page.clinic, people: page.people, patients: [] };
      out.patients.push(...page.patients);
      onProgress?.(out.patients.length, page.total);
      offset = page.next_offset;
    }
    return out;
  },
  closeClinic: (confirm) => call("POST", "/clinic/close", { body: { confirm } }),

  // Organisation (owner): people, invites, settings, activity log
  saveSettings: (settings) => call("PATCH", "/clinic", { body: { settings } }).then((d) => d.clinic),
  updateMember: (memberId, changes) => call("PATCH", "/clinic/members/" + id(memberId), { body: changes }),
  handOver: (memberId, to) => call("POST", "/clinic/members/" + id(memberId) + "/handover", { body: { to }, again: true }),
  invites: () => call("GET", "/clinic/invites").then((d) => d.invites),
  createInvite: (email, role) => call("POST", "/clinic/invites", { body: { email, role } }),
  deleteInvite: (inviteId) => call("DELETE", "/clinic/invites/" + id(inviteId)),
  activity: (before) => call("GET", "/clinic/activity", { query: { before } }),

  // Schedule
  today: (from, to) => call("GET", "/today", { query: { from, to } }),
  visits: (from, to, practitioner) => call("GET", "/appointments", { query: { from, to, practitioner } }).then((d) => d.visits),
  createVisit: (details) => call("POST", "/appointments", { body: details }).then((d) => d.visit),
  updateVisit: (visitId, changes) => call("PATCH", "/appointments/" + id(visitId), { body: changes }).then((d) => d.visit),
  deleteVisit: (visitId) => call("DELETE", "/appointments/" + id(visitId)),

  // The patient's own page. No sign-in: the token in the link is the key.
  portal: {
    get: (token) => send("GET", "/portal/" + id(token), { open: true }),
    progress: (token, entry) => send("POST", "/portal/" + id(token) + "/progress", { body: entry, open: true }),
    scoreActivities: (token, scores) => send("POST", "/portal/" + id(token) + "/outcomes", { body: { scores }, open: true }),
    async addVideo(token, { exercise_id, title, file }) {
      const made = await send("POST", "/portal/" + id(token) + "/videos", {
        body: { exercise_id, title: title || "", content_type: file.type, size_bytes: file.size },
        open: true,
      });
      await putFile(made.upload.url, file);
      return send("POST", "/portal/" + id(token) + "/videos/" + id(made.video.id) + "/ready", { open: true });
    },
  },
};

export const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
export const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];

async function putFile(url, file, what = "video") {
  let res;
  try {
    res = await fetch(url, { method: "PUT", headers: { "content-type": file.type }, body: file });
  } catch (_) {
    throw new ApiError(0, "offline", "The " + what + " did not upload. Check the internet connection and try again.");
  }
  if (!res.ok) throw new ApiError(res.status, "upload_failed", "The " + what + " did not upload (" + res.status + "). Try again.");
}

/** The link a patient opens. */
export function portalUrl(token) {
  return location.origin + "/physio/portal/#" + token;
}
