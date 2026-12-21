// Today: the practitioner's working day. Sessions, patients, and the end-of-day summary.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { Arc, Busy, errorMessage, Field, fmtDay, fmtTime, navigate, Notice, STATUS_WORDS, today, useAsync } from "/physio/js/ui.js";
import { PatientDialog, sessionHref } from "/physio/js/screens/patient.js";
import { clock, KIND_WORDS, VisitChip } from "/physio/js/screens/schedule.js";

const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");

function longDay(value) {
  const d = new Date(value + "T12:00:00");
  return d.toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" }).replace(",", "");
}

// ---------------------------------------------------------------- the day at a glance

function DayCard({ sessions, loading, failed }) {
  const total = sessions.length;
  const signed = sessions.filter((s) => s.status === "signed").length;
  const toCheck = sessions.filter((s) => s.needs_review_count > 0 && s.status !== "signed").length;
  const unknown = loading || failed;
  let words;
  if (loading) words = "Loading your day";
  else if (failed) words = "Your day did not load.";
  else if (!total) words = "Nothing to sign yet.";
  else if (signed === total) words = "All signed.";
  else words = total - signed + " still to sign.";

  return html`<section class="sheet cl-day" aria-label="Today at a glance">
    <${Arc}
      value=${signed}
      max=${total || 1}
      read=${unknown ? "" : signed}
      label=${unknown ? "" : total ? "of " + total + " signed today" : "signed today"}
      size=${132}
    />
    <div class="stack tight">
      <p class="cl-day-words">${words}</p>
      ${toCheck ? html`<p class="small"><span class="mark">${plural(toCheck, "note")}</span> ${toCheck === 1 ? "has" : "have"} something to check.</p>` : null}
    </div>
    <a class="btn large wide" href="#/sessions/new">Start session</a>
  </section>`;
}

// ---------------------------------------------------------------- today's sessions

/** "9:10 am", set so the figures line up down the list. */
function Clock({ at }) {
  const [figures, half = ""] = fmtTime(at).split(/\s+/);
  return html`<span class="cl-time"><span class="numeral">${figures}</span><span class="tiny muted">${half}</span></span>`;
}

function Sessions({ state }) {
  const { data, error, loading, reload } = state;
  const sessions = data || [];
  return html`<section class="sheet flush" aria-label="Sessions today">
    <div class="cl-flush-head">
      <h2>Sessions today</h2>
      ${sessions.length ? html`<span class="small muted">${plural(sessions.length, "session")}</span>` : null}
    </div>
    ${error
      ? html`<div class="cl-flush-body stack">
          <${Notice} kind="bad">Today's sessions did not load. ${errorMessage(error)}<//>
          <div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div>
        </div>`
      : loading && !data
        ? html`<div class="cl-flush-body"><${Busy}>Loading today's sessions<//></div>`
        : sessions.length
          ? html`<ul class="rows cl-rows">
              ${sessions.map(
                (s) => html`<li key=${s.id}>
                  <a class="row cl-session" href=${sessionHref(s)}>
                    <${Clock} at=${s.created_at} />
                    <div class="row-main">
                      <div class="row-title">${s.patient?.name || "Patient"}</div>
                      <div class="row-sub">${s.format_name || (s.mode === "dictation" ? "Dictation" : "Session")}</div>
                    </div>
                    <span class="cl-tags">
                      <span class=${"tag" + (s.status === "signed" ? " solid" : "")}>${STATUS_WORDS[s.status] || s.status}</span>
                      ${s.needs_review_count > 0 ? html`<span class="tag check">Check</span>` : null}
                    </span>
                  </a>
                </li>`,
              )}
            </ul>`
          : html`<div class="cl-flush-empty">
              <h3>No sessions yet today</h3>
              <p class="muted">Start a session when your first patient is in the room. Recording needs their consent. Dictating afterwards does not.</p>
            </div>`}
  </section>`;
}

// ---------------------------------------------------------------- patients

export function Patients({ day }) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const { data, error, loading, reload } = useAsync(() => api.patients(q), [q]);

  useEffect(() => {
    const timer = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  const patients = data || [];
  const searching = Boolean(q);

  return html`<section class="sheet flush" aria-label="Patients">
    <div class="cl-flush-head">
      <h2>Patients</h2>
      <button type="button" class="btn quiet" onClick=${() => setAdding(true)}>Add patient</button>
    </div>
    <div class="cl-flush-body cl-search">
      <${Field} label="Find a patient">
        ${(id) =>
          html`<input
            id=${id}
            class="input"
            type="search"
            name="q"
            autocomplete="off"
            spellcheck="false"
            enterkeyhint="search"
            placeholder="Type a name"
            value=${typed}
            onInput=${(e) => setTyped(e.target.value)}
          />`}
      <//>
      <p class="sr-only" role="status">
        ${loading && data ? "Searching" : searching && data ? (patients.length ? plural(patients.length, "patient") + " found" : "") : ""}
      </p>
    </div>
    ${error
      ? html`<div class="cl-flush-body stack">
          <${Notice} kind="bad">The patient list did not load. ${errorMessage(error)}<//>
          <div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div>
        </div>`
      : !data
        ? html`<div class="cl-flush-body"><${Busy}>Loading patients<//></div>`
        : patients.length
          ? html`<ul class="rows cl-rows">
              ${patients.map(
                (p) => html`<li key=${p.id}>
                  <a class="row" href=${"#/patients/" + encodeURIComponent(p.id)}>
                    <div class="row-main">
                      <div class="row-title">${p.name}</div>
                      <div class="row-sub">${p.condition || "No main problem recorded"}</div>
                    </div>
                    <div class="cl-meta">
                      <span>${!p.last_session_date ? "Not seen yet" : p.last_session_date === day ? "Today" : fmtDay(p.last_session_date)}</span>
                      ${p.sessions_count ? html`<span class="muted">${plural(p.sessions_count, "visit")}</span>` : null}
                    </div>
                  </a>
                </li>`,
              )}
            </ul>`
          : searching
            ? html`<div class="cl-flush-empty">
                <h3>No patient called “${q}”</h3>
                <p class="muted">Check the spelling, or add them as a new patient.</p>
                <div><button type="button" class="btn quiet" onClick=${() => setAdding(true)}>Add “${q}” as a patient</button></div>
              </div>`
            : html`<div class="cl-flush-empty">
                <h3>No patients yet</h3>
                <p class="muted">Add your first patient. Their notes, plan and exercise programme are kept together from the first visit.</p>
                <div><button type="button" class="btn" onClick=${() => setAdding(true)}>Add patient</button></div>
              </div>`}
    <${PatientDialog}
      open=${adding}
      startName=${patients.length ? "" : q}
      onClose=${() => setAdding(false)}
      onSaved=${(patient) => {
        setAdding(false);
        navigate("/patients/" + encodeURIComponent(patient.id));
      }}
    />
  </section>`;
}

// ---------------------------------------------------------------- end-of-day summary

// Kept only while the page is open, so coming back from a note does not cost another model call.
const written = new Map();

function DaySummary({ day, sessionsToday }) {
  const cacheKey = (auth.practitioner?.id || "") + ":" + day;
  const [result, setResult] = useState(() => written.get(cacheKey) || null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function write() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const answer = await api.daySummary(day);
      written.set(cacheKey, answer);
      setResult(answer);
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const summary = result?.summary;
  const lines = summary?.sessions || [];
  const outstanding = (summary?.outstanding || []).filter(Boolean);
  const nothingYet = sessionsToday === 0;

  return html`<section class="sheet stack" aria-label="End of day">
    <div class="sheet-head cl-head-flat"><h2>End of day</h2></div>
    ${summary
      ? html`<div class="cl-summary" aria-live="polite">
          <p class="cl-summary-headline">${summary.headline}</p>
          ${lines.length
            ? html`<ul class="cl-summary-lines">
                ${lines.map((line, i) => html`<li key=${i}><strong>${line.patient_name}</strong><span>${line.one_line}</span></li>`)}
              </ul>`
            : null}
          <div>
            <h3>${outstanding.length ? "Still to do" : "Nothing outstanding"}</h3>
            ${outstanding.length
              ? html`<ul class="cl-ticks">
                  ${outstanding.map((item, i) => html`<li key=${i}>${item}</li>`)}
                </ul>`
              : html`<p class="small muted">The summary found nothing left to follow up from today.</p>`}
          </div>
        </div>`
      : html`<p class="small muted">
          ${nothingYet
            ? "Once you have run a session today, this writes a short account of the day and lists what is still outstanding."
            : "A short account of today's sessions and a list of what is still outstanding: notes to sign, letters to send, things to follow up."}
        </p>`}
    ${failure ? html`<${Notice} kind="bad">The summary was not written. ${failure}<//>` : null}
    ${busy
      ? html`<${Busy}>Writing the summary. This takes a few seconds.<//>`
      : html`<div>
          <button type="button" class="btn quiet" onClick=${write} disabled=${nothingYet}>${summary ? "Write it again" : "Write summary"}</button>
        </div>`}
  </section>`;
}

// ---------------------------------------------------------------- the day's visits

/** The start and end of today in the user's own time zone, as moments. */
function dayBounds() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.toISOString(), end.toISOString()];
}

function Tiles({ counts }) {
  if (!counts) return null;
  return html`<div class="og-tiles" aria-label="Today in numbers">
    <div class="og-tile"><span class="og-label">Visits today</span><b>${counts.visits}</b></div>
    <div class=${"og-tile" + (counts.notes_to_sign ? " attention" : "")}><span class="og-label">Notes to sign</span><b>${counts.notes_to_sign}</b></div>
    <div class="og-tile"><span class="og-label">Plans not yet shared</span><b>${counts.plans_to_share}</b></div>
  </div>`;
}

function Visits({ state, desk }) {
  const { data, error, loading, reload } = state;
  const visits = data?.visits || [];
  const nextId = data?.next?.visit_id;
  return html`<section class="sheet flush" aria-label="Today's visits">
    <div class="cl-flush-head">
      <h2>Today's visits</h2>
      <a class="og-tap" href="#/schedule">See the week</a>
    </div>
    ${error
      ? html`<div class="og-pad stack"><${Notice} kind="bad">Today's visits did not load. ${errorMessage(error)}<//>
          <div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div></div>`
      : loading && !data
        ? html`<div class="og-pad"><${Busy}>Loading the visits<//></div>`
        : !visits.length
          ? html`<p class="og-pad muted">No visits are booked for today. <a class="og-tap" href="#/schedule">Add a visit</a></p>`
          : html`<ul class="og-visits">
              ${visits.map((v) => {
                const next = v.id === nextId;
                return html`<li key=${v.id} class=${next ? "next" : ""}>
                  <span class="og-when">${clock(v.starts_at)}</span>
                  <span class="og-who">
                    ${desk ? html`<strong>${v.patient.name}</strong>` : html`<a href=${"#/patients/" + v.patient.id}><strong>${v.patient.name}</strong></a>`}
                    <br /><span class="small muted">${KIND_WORDS[v.kind] || v.kind}${desk ? " · " + v.practitioner.name : ""}${v.note ? " · " + v.note : ""}</span>
                  </span>
                  <${VisitChip} state=${v.state} next=${next} />
                  <span class="og-do">
                    ${desk
                      ? null
                      : v.session_id
                        ? html`<a href=${"#/sessions/" + v.session_id}>${v.state === "signed" ? "Open note" : "Check and sign"}</a>`
                        : v.state === "booked"
                          ? html`<a class=${next ? "btn" : ""} href=${"#/sessions/new?patient=" + v.patient.id + "&visit=" + v.id}>Start</a>`
                          : null}
                  </span>
                </li>`;
              })}
            </ul>`}
  </section>`;
}

function NextVisit({ next }) {
  if (!next) return null;
  const p = next.patient;
  return html`<section class="sheet stack" aria-label="Before your next visit">
    <div class="sheet-head cl-head-flat"><h2>Before your next visit</h2></div>
    <p>
      <strong>${p.name}</strong> · ${clock(next.starts_at)} · ${KIND_WORDS[next.kind] || next.kind}
      ${p.condition || p.age ? html`<br /><span class="small muted">${[p.age ? p.age + " years" : "", p.condition].filter(Boolean).join(" · ")}</span>` : null}
    </p>
    ${next.note ? html`<p class="small">${next.note}</p>` : null}
    ${next.personal?.length
      ? html`<div class="og-box"><span class="og-label">Personal notes</span>
          <ul>${next.personal.map((line, i) => html`<li key=${i}>${line}</li>`)}</ul></div>`
      : null}
    ${next.precautions?.length
      ? html`<div><span class="og-label">Precautions</span>
          <ul class="og-plain">${next.precautions.map((line, i) => html`<li key=${i}>${line}</li>`)}</ul></div>`
      : null}
    ${next.last_visit?.summary ? html`<div><span class="og-label">Last visit, ${fmtDay(next.last_visit.date)}</span><p class="small">${next.last_visit.summary}</p></div>` : null}
    ${!next.last_visit ? html`<p class="small muted">No earlier sessions with this patient.</p>` : null}
    <a class="og-tap" href=${"#/patients/" + p.id}>Open the record</a>
  </section>`;
}

function NeedsYou({ items, total }) {
  if (!items?.length) return null;
  return html`<section class="sheet flush" aria-label="Needs you">
    <div class="cl-flush-head">
      <h2>Notes to sign</h2>
      <span class="small muted">${total}</span>
    </div>
    <ul class="rows cl-rows">
      ${items.map(
        (s) => html`<li key=${s.session_id}>
          <a class="row" href=${"#/sessions/" + s.session_id}>
            <div class="row-main">
              <div class="row-title">${s.patient_name}</div>
              <div class="row-sub">${fmtDay(s.session_date)} · ${STATUS_WORDS[s.status] || s.status}</div>
            </div>
          </a>
        </li>`,
      )}
    </ul>
  </section>`;
}

// ---------------------------------------------------------------- the screen

/** Shown on Today until the person hides it: the four steps of a visit, and a practice patient to try them on. */
function Guide({ me }) {
  const key = "physio.guide." + (me.id || "");
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === "hidden";
    } catch (_) {
      return false;
    }
  });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (hidden) return null;

  function hide() {
    try {
      localStorage.setItem(key, "hidden");
    } catch (_) {
      // Private browsing: it stays hidden until the page is reloaded.
    }
    setHidden(true);
  }
  async function practise() {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      const made = await api.samplePatient();
      navigate(made.session_id ? "/sessions/" + made.session_id : "/patients/" + made.patient.id);
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<section class="sheet stack cl-guide" aria-label="Getting started">
    <div class="sheet-head cl-head-flat"><h2>Getting started</h2></div>
    <ol class="cl-steps">
      <li><strong>Add a patient.</strong> Or open the practice patient to look around first.</li>
      <li><strong>Start a session.</strong> Ask the patient if you may record, then record the visit, or dictate after it.</li>
      <li><strong>Check and sign the note.</strong> Read the draft, correct it, then sign. A signed note cannot be changed.</li>
      <li><strong>Build the plan and share it.</strong> The patient opens the plan and exercises from a link on their phone.</li>
    </ol>
    <p class="muted small">The practice patient is invented. Nothing in it is real, and you can delete it at any time.</p>
    ${problem ? html`<${Notice} kind="bad">${problem}<//>` : null}
    <div class="og-actions">
      <button type="button" class="btn" disabled=${busy} onClick=${practise}>${busy ? "Opening" : "Open the practice patient"}</button>
      <button type="button" class="btn quiet" onClick=${hide}>Hide this</button>
    </div>
  </section>`;
}

export default function Screen() {
  const day = today();
  const me = auth.practitioner || {};
  const desk = me.role === "front_desk";
  const plan = useAsync(() => api.today(...dayBounds()), [day]);
  const sessions = useAsync(() => (desk ? Promise.resolve([]) : api.sessionsOn(day)), [day, desk]);
  const list = sessions.data || [];
  const first = (me.name || "").trim().split(/\s+/)[0];

  const head = html`<header class="og-head">
    <div class="stack tight">
      <h1 class="cl-date-title">${longDay(day)}</h1>
      ${first ? html`<p class="muted">${desk ? "Everyone's visits today." : "Your day, " + first + "."}</p>` : null}
    </div>
    <div class="og-actions">
      <a class="btn quiet" href="#/schedule">Add a visit</a>
      ${desk ? null : html`<a class="btn" href="#/sessions/new">Start a session</a>`}
    </div>
  </header>`;

  // The front desk gets the visits and nothing clinical.
  if (desk) return html`<div class="page">${head}<${Visits} state=${plan} desk=${true} /></div>`;

  return html`<div class="page">
    ${head}
    <${Guide} me=${me} />
    <${Tiles} counts=${plan.data?.counts} />
    <div class="cl-today">
      <div class="cl-today-main">
        <${Visits} state=${plan} desk=${false} />
        <div class="cl-order-sessions"><${Sessions} state=${sessions} /></div>
        <div class="cl-order-patients"><${Patients} day=${day} /></div>
      </div>
      <div class="cl-today-side">
        <${NextVisit} next=${plan.data?.next} />
        <${NeedsYou} items=${plan.data?.to_sign} total=${plan.data?.counts?.notes_to_sign} />
        <div class="cl-order-day"><${DayCard} sessions=${list} loading=${sessions.loading && !sessions.data} failed=${Boolean(sessions.error)} /></div>
        <div class="cl-order-summary"><${DaySummary} day=${day} sessionsToday=${sessions.data ? list.length : null} /></div>
      </div>
    </div>
  </div>`;
}
