// Start a session: who it is for, how it is captured, and which note format to write.
// A live session cannot start until the practitioner confirms the patient's consent.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, ApiError } from "/physio/js/api.js";
import { Busy, errorMessage, fmtDay, navigate, Notice, today, useAsync } from "/physio/js/ui.js";

const LIST_LIMIT = 6;

function visitsLine(count, last) {
  const n = Number(count) || 0;
  if (!n) return "No visits yet";
  return (n === 1 ? "1 visit" : n + " visits") + (last ? ", last on " + fmtDay(last) : "");
}

function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "this patient";
}

/** Find a patient by name, or add a new one on the spot. */
function PatientPicker({ onPick }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState({ list: [], loading: true, error: null });
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const run = useRef(0);
  const name = q.trim();

  useEffect(() => {
    const mine = ++run.current;
    setFound((s) => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(
      () => {
        api.patients(name).then(
          (list) => mine === run.current && setFound({ list: list || [], loading: false, error: null }),
          (error) => mine === run.current && setFound({ list: [], loading: false, error }),
        );
      },
      name ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
      run.current++;
    };
  }, [name]);

  function pickRow(p) {
    onPick({ id: p.id, name: p.name, condition: p.condition || "", visits: Number(p.sessions_count) || 0, last: p.last_session_date || null });
  }

  async function add() {
    if (name.length < 2 || adding) return;
    setAdding(true);
    setAddError("");
    try {
      const patient = await api.createPatient({ name });
      onPick({ id: patient.id, name: patient.name, condition: patient.condition || "", visits: 0, last: null, isNew: true });
    } catch (err) {
      setAddError(errorMessage(err));
      setAdding(false);
    }
  }

  const shown = found.list.slice(0, LIST_LIMIT);
  const more = found.list.length - shown.length;

  return html`<div class="stack">
    <div class="field">
      <label for="se-patient-q">Patient's name</label>
      <input
        id="se-patient-q"
        class="input"
        type="text"
        enterkeyhint="search"
        autocomplete="off"
        autocapitalize="words"
        spellcheck=${false}
        placeholder="Find a patient or type a new name"
        value=${q}
        onInput=${(e) => setQ(e.target.value)}
        onKeyDown=${(e) => {
          if (e.key === "Enter" && shown.length === 1) pickRow(shown[0]);
        }}
      />
    </div>
    ${found.error ? html`<${Notice} kind="bad">${errorMessage(found.error)}<//>` : null}
    <div class="se-pick" aria-busy=${found.loading ? "true" : "false"}>
      ${shown.length
        ? html`<ul class="rows">
            ${shown.map(
              (p) => html`<li key=${p.id}>
                <button type="button" class="row se-pick-row" onClick=${() => pickRow(p)}>
                  <span class="row-main">
                    <span class="row-title">${p.name}</span>
                    <span class="row-sub">${p.condition ? p.condition + ". " : ""}${visitsLine(p.sessions_count, p.last_session_date)}</span>
                  </span>
                </button>
              </li>`,
            )}
          </ul>`
        : null}
      ${!shown.length && !found.loading && !found.error
        ? html`<p class="se-pick-note muted small">${name ? "No patient with that name yet." : "No patients yet. Type a name to add the first one."}</p>`
        : null}
      ${!shown.length && found.loading ? html`<p class="se-pick-note muted small">Looking for patients</p>` : null}
      ${more > 0 ? html`<p class="se-pick-note muted small">${more} more. Keep typing to narrow the list.</p>` : null}
      ${name.length >= 2
        ? html`<button type="button" class="row se-pick-row se-pick-add" onClick=${add} disabled=${adding}>
            <svg class="se-plus" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12" /></svg>
            <span class="row-main">
              <span class="row-title">${adding ? "Adding " + name : "Add " + name + " as a new patient"}</span>
              <span class="row-sub">You can fill in their details later</span>
            </span>
          </button>`
        : null}
    </div>
    ${addError ? html`<${Notice} kind="bad">${addError}<//>` : null}
  </div>`;
}

export default function Screen({ query }) {
  if (location.hash.split("?")[0] !== "#/sessions/new") return null;
  return html`<${NewSession} query=${query} />`;
}

function NewSession({ query }) {
  const wanted = query?.patient || "";
  const [patient, setPatient] = useState(null);
  const [patientError, setPatientError] = useState(null);
  const [loadingPatient, setLoadingPatient] = useState(Boolean(wanted));
  const [mode, setMode] = useState("live");
  const [formatId, setFormatId] = useState("");
  const [formatChosen, setFormatChosen] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [agreedAt, setAgreedAt] = useState(null);
  const [method, setMethod] = useState("verbal");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(null);
  const formats = useAsync(() => api.formats(), []);

  // A patient handed over in the link (from the patient's page).
  useEffect(() => {
    if (!wanted) {
      setLoadingPatient(false);
      return;
    }
    let live = true;
    setLoadingPatient(true);
    setPatientError(null);
    api.patient(wanted).then(
      (detail) => {
        if (!live) return;
        const sessions = detail.sessions || [];
        setPatient({
          id: detail.patient.id,
          name: detail.patient.name,
          condition: detail.patient.condition || "",
          visits: sessions.length,
          last: sessions[0]?.session_date || null,
        });
        setLoadingPatient(false);
      },
      (err) => {
        if (!live) return;
        setPatientError(err);
        setLoadingPatient(false);
      },
    );
    return () => {
      live = false;
    };
  }, [wanted]);

  // Suggest the format: a first visit is an initial assessment, later visits are follow-ups.
  const list = formats.data || [];
  useEffect(() => {
    if (!list.length || formatChosen) return;
    const want = patient && patient.visits > 0 ? "followup" : "initial";
    const pick = list.find((f) => f.id === want) || list[0];
    setFormatId(pick.id);
  }, [formats.data, patient?.id, patient?.visits, formatChosen]);

  // Consent is given for one patient; choosing someone else clears it.
  function choosePatient(next) {
    setPatient(next);
    setAgreed(false);
    setAgreedAt(null);
    setError(null);
  }

  const format = list.find((f) => f.id === formatId) || null;
  const missing = !patient
    ? "Choose a patient to start."
    : !format
      ? "Choose a note format to start."
      : mode === "live" && !agreed
        ? "Confirm the patient's consent to start."
        : "";

  async function start() {
    if (missing || starting) return;
    setStarting(true);
    setError(null);
    const details = { patient_id: patient.id, mode, format_id: format.id, session_date: today() };
    // Started from a visit in the schedule: the session is tied to it.
    if (query?.visit) details.appointment_id = query.visit;
    if (mode === "live") details.consent = { given: true, method, at: agreedAt || new Date().toISOString() };
    try {
      const session = await api.createSession(details);
      navigate("/sessions/" + session.id + "/record");
    } catch (err) {
      setError(err);
      setStarting(false);
    }
  }

  const who = patient ? firstName(patient.name) : "the patient";
  const suggested =
    patient && format && !formatChosen && (format.id === "initial" || format.id === "followup")
      ? patient.visits > 0
        ? "Suggested because " + who + " has been seen before."
        : "Suggested because this is " + who + "'s first visit."
      : "";

  return html`<div class="page">
    <a class="back" href=${wanted ? "#/patients/" + encodeURIComponent(wanted) : "#/"}>${wanted ? "Back to the patient" : "Today"}</a>
    <div class="page-head"><h1>Start a session</h1></div>

    <div class="se-new">
      <div class="sheet se-new-main">
        <section class="se-step" aria-labelledby="se-h-patient">
          <h2 id="se-h-patient">Patient</h2>
          ${loadingPatient
            ? html`<${Busy}>Finding the patient<//>`
            : patient
              ? html`<div class="se-chosen">
                  <div class="grow">
                    <div class="se-chosen-name">${patient.name}</div>
                    <div class="muted small">
                      ${patient.condition ? patient.condition + ". " : ""}${patient.isNew ? "New patient, added just now" : visitsLine(patient.visits, patient.last)}
                    </div>
                  </div>
                  <button type="button" class="btn quiet" aria-label="Change patient" onClick=${() => choosePatient(null)}>Change</button>
                </div>`
              : html`${patientError ? html`<${Notice} kind="bad">${errorMessage(patientError)} Choose the patient here instead.<//>` : null}
                  <${PatientPicker} onPick=${choosePatient} />`}
        </section>

        <div class="se-step">
          <fieldset class="se-set">
            <legend>How you will capture it</legend>
            <div class="se-choices">
              <label class="choice">
                <input type="radio" name="se-mode" checked=${mode === "live"} onChange=${() => setMode("live")} />
                <span>
                  <span class="se-choice-title">Record the session</span>
                  <span class="muted small">Listens while you and ${who} talk. Needs ${patient ? "their" : "the patient's"} consent.</span>
                </span>
              </label>
              <label class="choice">
                <input type="radio" name="se-mode" checked=${mode === "dictation"} onChange=${() => setMode("dictation")} />
                <span>
                  <span class="se-choice-title">Dictate afterwards</span>
                  <span class="muted small">Only you speak, once the session is over.</span>
                </span>
              </label>
            </div>
          </fieldset>
        </div>

        <div class="se-step">
          <fieldset class="se-set">
            <legend>Note format</legend>
            ${formats.loading
              ? html`<${Busy}>Loading the note formats<//>`
              : formats.error
                ? html`<${Notice} kind="bad">
                    ${errorMessage(formats.error)}${" "}
                    <button type="button" class="btn plain" onClick=${formats.reload}>Try again</button>
                  <//>`
                : html`<div class="se-chips">
                      ${list.map(
                        (f) => html`<label class="se-chip" key=${f.id}>
                          <input
                            type="radio"
                            name="se-format"
                            checked=${formatId === f.id}
                            onChange=${() => {
                              setFormatId(f.id);
                              setFormatChosen(true);
                            }}
                          />
                          <span>${f.name}</span>
                        </label>`,
                      )}
                    </div>
                    ${format
                      ? html`<p class="muted small se-format-note">
                          ${suggested ? suggested + " " : ""}${format.builtin ? "" : "Your clinic's own format. "}Sections:
                          ${" " + (format.sections || []).map((x) => x.heading).join(", ")}.
                        </p>`
                      : null}`}
          </fieldset>
        </div>
      </div>

      <div class="sheet se-new-side">
        ${mode === "live"
          ? html`<fieldset class="se-set stack">
              <legend>Consent</legend>
              <label class="choice se-consent">
                <input
                  type="checkbox"
                  checked=${agreed}
                  onChange=${(e) => {
                    setAgreed(e.target.checked);
                    setAgreedAt(e.target.checked ? new Date().toISOString() : null);
                  }}
                />
                <span>The patient has agreed to this session being recorded and written up by AI.</span>
              </label>
              <div class="stack tight">
                <span class="se-label" id="se-how-agreed">How they agreed</span>
                <div class="se-chips" role="radiogroup" aria-labelledby="se-how-agreed">
                  <label class="se-chip">
                    <input type="radio" name="se-method" checked=${method === "verbal"} onChange=${() => setMethod("verbal")} />
                    <span>Said aloud</span>
                  </label>
                  <label class="se-chip">
                    <input type="radio" name="se-method" checked=${method === "written"} onChange=${() => setMethod("written")} />
                    <span>In writing</span>
                  </label>
                </div>
              </div>
              <p class="muted small">The audio is turned into text. We do not store it: only the text and the note are kept here.</p>
            </fieldset>`
          : html`<div class="stack tight">
              <h2>Consent</h2>
              <p class="muted">Dictation needs no consent step, because only your voice is recorded and the patient is not in it.</p>
            </div>`}

        ${error
          ? html`<${Notice} kind="bad">
              ${error instanceof ApiError && error.code === "consent_required"
                ? error.message || "A recorded session needs the patient's consent first. Confirm it above, then start again."
                : error instanceof ApiError && error.code === "daily_limit"
                  ? error.message || "Today's limit has been reached. It resets tomorrow."
                  : errorMessage(error)}
            <//>`
          : null}

        <div class="stack tight">
          <button type="button" class="btn large wide" onClick=${start} disabled=${Boolean(missing) || starting}>
            ${starting ? "Starting the session" : "Start session"}
          </button>
          <p class="muted small" role="status">
            ${missing ||
            (mode === "live"
              ? "Next you will see the recorder. Nothing is recorded until you press Start recording."
              : "Next you will see the recorder, ready for your dictation.")}
          </p>
        </div>
      </div>
    </div>
  </div>`;
}
