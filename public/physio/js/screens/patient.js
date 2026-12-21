// One patient: what we know, visits, documents, the patient link and exercise progress.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, portalUrl } from "/physio/js/api.js";
import {
  ageFrom,
  Arc,
  AutoText,
  Busy,
  Confirm,
  copyText,
  Dialog,
  errorMessage,
  Field,
  fmtDate,
  fmtDay,
  navigate,
  Notice,
  STATUS_WORDS,
  toast,
  today,
  useAsync,
} from "/physio/js/ui.js";

// ---------------------------------------------------------------- small helpers

const SEXES = [
  ["", "Not recorded"],
  ["female", "Female"],
  ["male", "Male"],
  ["other", "Other"],
];

function sexLabel(sex) {
  if (!sex) return "";
  const known = SEXES.find(([value]) => value === String(sex).toLowerCase());
  return known ? known[1] : String(sex);
}

/** Where a session opens: the recorder while it is still running, the note after that. */
export function sessionHref(session) {
  const live = session.status === "open" || session.status === "recording";
  return "#/sessions/" + encodeURIComponent(session.id) + (live ? "/record" : "");
}

const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "the patient";
const list = (value) => (Array.isArray(value) ? value.map((v) => String(v ?? "").trim()).filter(Boolean) : []);

function isoDay(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

/** The last `n` days, oldest first, ending today, as YYYY-MM-DD. */
function lastDays(n) {
  const days = [];
  const now = new Date();
  for (let back = n - 1; back >= 0; back--) days.push(isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12)));
  return days;
}

const dayParts = (value) => {
  const d = new Date(String(value).slice(0, 10) + "T12:00:00");
  if (Number.isNaN(d.getTime())) return { day: "", month: "", letter: "" };
  return {
    day: String(d.getDate()),
    month: d.toLocaleDateString("en-AU", { month: "short" }) + " " + d.getFullYear(),
    letter: d.toLocaleDateString("en-AU", { weekday: "narrow" }),
  };
};

// ---------------------------------------------------------------- add or edit a patient

const FIELDS = ["name", "dob", "sex", "phone", "email", "condition"];

/**
 * Add a patient (no `patient`) or edit one. Calls `onSaved(patient)` with the server's answer.
 * `startName` fills the name when adding, for example from a search that found nobody.
 */
export function PatientDialog({ open, patient = null, startName = "", onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  // The form is mounted only while the dialog is open, so it starts fresh every time.
  return html`<${Dialog} open=${open} title=${patient ? "Edit details" : "Add patient"} onClose=${busy ? null : onClose}>
    <${PatientForm} patient=${patient} startName=${startName} busy=${busy} setBusy=${setBusy} onClose=${onClose} onSaved=${onSaved} />
  <//>`;
}

function PatientForm({ patient, startName, busy, setBusy, onClose, onSaved }) {
  const editing = Boolean(patient);
  const [form, setForm] = useState(() => {
    const start = {};
    for (const key of FIELDS) start[key] = patient?.[key] ?? "";
    if (!editing) start.name = startName;
    return start;
  });
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState("");

  const set = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    if (errors[key]) setErrors((found) => ({ ...found, [key]: "" }));
  };
  // A value recorded some other way keeps its own option, so saving never changes it by accident.
  const sexes = !patient?.sex || SEXES.some(([value]) => value === patient.sex) ? SEXES : [...SEXES, [patient.sex, String(patient.sex)]];

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const found = {};
    if (!form.name.trim()) found.name = "Enter the patient's name.";
    if (form.email.trim() && !/^\S+@\S+\.\S+$/.test(form.email.trim())) found.email = "This does not look like an email address. Check it, or leave it empty.";
    if (form.dob && form.dob > today()) found.dob = "The date of birth is in the future. Check the year.";
    setErrors(found);
    setFailure("");
    if (Object.keys(found).length) return;

    const details = {};
    for (const key of FIELDS) {
      const value = String(form[key] ?? "").trim();
      if (editing) {
        // Send only what changed. An emptied field is sent as null, the way the record stores it.
        if (value !== String(patient[key] ?? "")) details[key] = value || null;
      } else if (value) {
        details[key] = value;
      }
    }
    if (editing && !Object.keys(details).length) return onClose();

    setBusy(true);
    try {
      const saved = editing ? await api.updatePatient(patient.id, details) : await api.createPatient(details);
      setBusy(false);
      toast(editing ? "Details saved" : "Patient added");
      onSaved(saved);
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<form class="stack cl-form" onSubmit=${submit} novalidate>
    ${editing ? null : html`<p class="small muted">Only the name is needed. The rest can wait until you know it.</p>`}
    <${Field} label="Name" error=${errors.name}>
      ${(id) => html`<input id=${id} class="input" name="name" autocomplete="off" value=${form.name} onInput=${set("name")} />`}
    <//>
    <${Field} label="Main problem" hint="A few words, such as right knee pain after ACL repair.">
      ${(id) => html`<input id=${id} class="input" name="condition" autocomplete="off" value=${form.condition} onInput=${set("condition")} />`}
    <//>
    <div class="cl-pair">
      <${Field} label="Date of birth" error=${errors.dob}>
        ${(id) => html`<input id=${id} class="input" type="date" name="dob" max=${today()} value=${form.dob} onInput=${set("dob")} />`}
      <//>
      <${Field} label="Sex">
        ${(id) =>
          html`<select id=${id} class="select" name="sex" value=${form.sex} onChange=${set("sex")}>
            ${sexes.map(([value, label]) => html`<option key=${value} value=${value} selected=${form.sex === value}>${label}</option>`)}
          </select>`}
      <//>
    </div>
    <div class="cl-pair">
      <${Field} label="Phone">
        ${(id) => html`<input id=${id} class="input" type="tel" name="phone" autocomplete="off" value=${form.phone} onInput=${set("phone")} />`}
      <//>
      <${Field} label="Email" error=${errors.email}>
        ${(id) =>
          html`<input
            id=${id}
            class="input"
            type="email"
            name="email"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            value=${form.email}
            onInput=${set("email")}
          />`}
      <//>
    </div>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <div class="dialog-actions">
      <button type="button" class="btn quiet" onClick=${onClose} disabled=${busy}>Cancel</button>
      <button type="submit" class="btn" disabled=${busy}>${busy ? "Saving" : editing ? "Save details" : "Add patient"}</button>
    </div>
  </form>`;
}

// ---------------------------------------------------------------- what we know

const MEMORY_LISTS = [
  ["goals", "Goals", "What the patient wants to get back to. One per line."],
  ["history", "History", "Injuries, surgery, conditions and medicines the patient reported. One per line."],
  ["social", "Work, home and sport", "What their week asks of their body. One per line."],
];

function tidyMemory(memory) {
  const m = memory && typeof memory === "object" ? memory : {};
  return {
    summary: String(m.summary ?? "").trim(),
    history: list(m.history),
    social: list(m.social),
    goals: list(m.goals),
    precautions: list(m.precautions),
    progress: (Array.isArray(m.progress) ? m.progress : [])
      .map((p) => ({ date: String(p?.date ?? "").slice(0, 10), note: String(p?.note ?? "").trim() }))
      .filter((p) => p.note),
  };
}

const lines = (text) =>
  String(text)
    .split("\n")
    .map((l) => l.replace(/^\s*[-*•]\s*/, "").trim())
    .filter(Boolean);

let progressUid = 0;

function Know({ patient, onSaved }) {
  const memory = tidyMemory(patient.memory);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  function edit() {
    setFailure("");
    setDraft({
      summary: memory.summary,
      precautions: memory.precautions.join("\n"),
      goals: memory.goals.join("\n"),
      history: memory.history.join("\n"),
      social: memory.social.join("\n"),
      progress: memory.progress.map((p) => ({ ...p, uid: ++progressUid })),
    });
  }

  const set = (key) => (value) => setDraft((d) => ({ ...d, [key]: value }));
  const setProgress = (uid, changes) => setDraft((d) => ({ ...d, progress: d.progress.map((p) => (p.uid === uid ? { ...p, ...changes } : p)) }));

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    const next = {
      summary: draft.summary.trim(),
      history: lines(draft.history),
      social: lines(draft.social),
      goals: lines(draft.goals),
      precautions: lines(draft.precautions),
      progress: draft.progress.map((p) => ({ date: p.date || today(), note: p.note.trim() })).filter((p) => p.note),
    };
    setBusy(true);
    setFailure("");
    try {
      const saved = await api.updatePatient(patient.id, { memory: next });
      onSaved({ ...saved, memory: saved?.memory ?? next });
      setDraft(null);
      toast("Changes saved");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (draft) {
    return html`<section class="sheet cl-know" aria-label="What we know">
      <div class="sheet-head"><h2>What we know</h2></div>
      <form class="stack" onSubmit=${save}>
        <div class="cl-precautions">
          <${Field} label="Precautions" hint="Anything that changes how you treat: surgery dates, red flags, load limits, allergies. One per line.">
            ${(id) => html`<${AutoText} id=${id} rows=${2} value=${draft.precautions} onInput=${set("precautions")} />`}
          <//>
        </div>
        <${Field} label="Summary" hint="Who this patient is and why they come, in two or three sentences.">
          ${(id) => html`<${AutoText} id=${id} rows=${3} value=${draft.summary} onInput=${set("summary")} />`}
        <//>
        ${MEMORY_LISTS.map(
          ([key, label, hint]) => html`<${Field} key=${key} label=${label} hint=${hint}>
            ${(id) => html`<${AutoText} id=${id} rows=${2} value=${draft[key]} onInput=${set(key)} />`}
          <//>`,
        )}
        <fieldset class="cl-fieldset">
          <legend>Recent progress</legend>
          <div class="stack tight">
            ${draft.progress.map(
              (p, i) => html`<div class="cl-progress-edit" key=${p.uid}>
                <input
                  class="input"
                  type="date"
                  aria-label=${"Date of progress note " + (i + 1)}
                  value=${p.date}
                  max=${today()}
                  onInput=${(e) => setProgress(p.uid, { date: e.target.value })}
                />
                <${AutoText} label=${"Progress note " + (i + 1)} value=${p.note} onInput=${(value) => setProgress(p.uid, { note: value })} />
                <button type="button" class="btn plain" onClick=${() => setDraft((d) => ({ ...d, progress: d.progress.filter((x) => x.uid !== p.uid) }))}>
                  Remove<span class="sr-only"> progress note ${i + 1}</span>
                </button>
              </div>`,
            )}
            <div>
              <button
                type="button"
                class="btn quiet"
                onClick=${() => setDraft((d) => ({ ...d, progress: [{ uid: ++progressUid, date: today(), note: "" }, ...d.progress] }))}
              >
                Add a progress note
              </button>
            </div>
          </div>
        </fieldset>
        ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
        <div class="cluster">
          <button type="submit" class="btn" disabled=${busy}>${busy ? "Saving" : "Save changes"}</button>
          <button type="button" class="btn quiet" disabled=${busy} onClick=${() => setDraft(null)}>Cancel</button>
        </div>
      </form>
    </section>`;
  }

  const hasMore = memory.summary || memory.goals.length || memory.history.length || memory.social.length || memory.progress.length;
  const progress = [...memory.progress].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  return html`<section class="sheet cl-know" aria-label="What we know">
    <div class="sheet-head">
      <h2>What we know</h2>
      <button type="button" class="btn quiet" onClick=${edit}>Edit</button>
    </div>
    <div class=${"cl-precautions" + (memory.precautions.length ? "" : " cl-precautions-none")}>
      <h3>Precautions</h3>
      ${memory.precautions.length
        ? html`<ul class="cl-ticks">
            ${memory.precautions.map((line, i) => html`<li key=${i}>${line}</li>`)}
          </ul>`
        : html`<p class="small muted">None recorded. Add anything that changes how you treat this patient.</p>`}
    </div>
    ${hasMore
      ? html`${memory.summary ? html`<p class="cl-know-summary">${memory.summary}</p>` : null}
          ${MEMORY_LISTS.map(([key, label]) =>
            memory[key].length
              ? html`<div class="cl-know-block" key=${key}>
                  <h3>${label}</h3>
                  <ul class="cl-ticks">
                    ${memory[key].map((line, i) => html`<li key=${i}>${line}</li>`)}
                  </ul>
                </div>`
              : null,
          )}
          ${progress.length
            ? html`<div class="cl-know-block">
                <h3>Recent progress</h3>
                <ul class="cl-know-progress">
                  ${progress.map((p, i) => html`<li key=${i}><span class="tiny muted">${fmtDay(p.date)}</span><span>${p.note}</span></li>`)}
                </ul>
              </div>`
            : null}`
      : html`<div class="cl-quiet-empty">
          <h3>Nothing else recorded yet</h3>
          <p class="small muted">History, goals and progress fill in each time you sign a note. You can also write them yourself.</p>
          <div><button type="button" class="btn quiet" onClick=${edit}>Write what you know</button></div>
        </div>`}
  </section>`;
}

// ---------------------------------------------------------------- visits

function Visits({ patient, sessions }) {
  const startHref = "#/sessions/new?patient=" + encodeURIComponent(patient.id);
  return html`<section class="sheet flush" aria-label="Visits">
    <div class="cl-flush-head">
      <h2>Visits</h2>
      ${sessions.length ? html`<span class="small muted">${plural(sessions.length, "visit")}</span>` : null}
    </div>
    ${sessions.length
      ? html`<ul class="rows cl-rows">
          ${sessions.map((s) => {
            const when = dayParts(s.session_date || s.created_at);
            return html`<li key=${s.id}>
              <a class="cl-visit" href=${sessionHref(s)}>
                <div class="cl-date" aria-label=${fmtDate(s.session_date || s.created_at)}>
                  <span class="cl-date-day" aria-hidden="true">${when.day}</span>
                  <span class="cl-date-month" aria-hidden="true">${when.month}</span>
                </div>
                <div class="cl-visit-main">
                  <div class="cl-visit-top">
                    <span class="cl-visit-format">${s.format_name || "Session"}</span>
                    <span class="cl-tags">
                      <span class=${"tag" + (s.status === "signed" ? " solid" : "")}>${STATUS_WORDS[s.status] || s.status}</span>
                      ${s.needs_review_count > 0 ? html`<span class="tag check">${s.needs_review_count} to check</span>` : null}
                    </span>
                  </div>
                  ${s.visit_summary
                    ? html`<p class="cl-visit-summary">${s.visit_summary}</p>`
                    : html`<p class="cl-visit-summary muted">
                        ${s.status === "open" || s.status === "recording"
                          ? "Not finished. Open it to keep recording."
                          : s.status === "recorded"
                            ? "Recorded. Open it to write the note."
                            : s.status === "drafted"
                              ? "The note is a draft. Open it to check and sign."
                              : "No visit summary."}
                      </p>`}
                </div>
              </a>
            </li>`;
          })}
        </ul>`
      : html`<div class="cl-flush-empty">
          <h3>No visits yet</h3>
          <p class="muted">Start the first session to record it live or dictate the note afterwards.</p>
          <div><a class="btn quiet" href=${startHref}>Start session</a></div>
        </div>`}
  </section>`;
}

// ---------------------------------------------------------------- documents

const DOC_TYPES = [
  ["referral_letter", "Referral letter"],
  ["imaging_request", "Imaging request"],
  ["gp_letter", "Letter to the GP"],
  ["surgeon_letter", "Letter to the surgeon"],
  ["progress_letter", "Progress update"],
  ["work_capacity_letter", "Work capacity letter"],
  ["insurer_report", "Report to an insurer"],
  ["custom", "Something else"],
];
const docLabel = (type) => DOC_TYPES.find(([value]) => value === type)?.[1] || "Document";

function WriteDocument({ open, patient, onClose }) {
  const [busy, setBusy] = useState(false);
  return html`<${Dialog} open=${open} title="Write a document" onClose=${busy ? null : onClose}>
    <${DocumentForm} patient=${patient} busy=${busy} setBusy=${setBusy} onClose=${onClose} />
  <//>`;
}

function DocumentForm({ patient, busy, setBusy, onClose }) {
  const [type, setType] = useState("referral_letter");
  const [instructions, setInstructions] = useState("");
  const [failure, setFailure] = useState("");
  const [missing, setMissing] = useState("");
  const custom = type === "custom";

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const text = instructions.trim();
    if (custom && !text) return setMissing("Say what the document should be, and who it is for.");
    setMissing("");
    setFailure("");
    setBusy(true);
    try {
      const details = { type };
      if (text) details.instructions = text;
      const doc = await api.createDocument(patient.id, details);
      setBusy(false);
      toast("Document written");
      navigate("/documents/" + encodeURIComponent(doc.id));
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<form class="stack cl-form" onSubmit=${submit} novalidate>
    <p class="small muted">Drafted from ${firstName(patient.name)}'s record. You check and edit it before it goes anywhere.</p>
    <fieldset class="cl-fieldset" disabled=${busy}>
      <legend>What to write</legend>
      <div class="stack tight">
        ${DOC_TYPES.map(
          ([value, label]) => html`<label class="choice cl-choice" key=${value}>
            <input type="radio" name="doc-type" value=${value} checked=${type === value} onChange=${() => setType(value)} />
            <span>${label}</span>
          </label>`,
        )}
      </div>
    </fieldset>
    <${Field}
      label=${custom ? "What should it say?" : "Anything to include"}
      hint=${custom ? "For example: a return-to-work letter for the employer, light duties for two weeks." : "Not required. Who it is for, or a point it must make."}
      error=${missing}
    >
      ${(id) => html`<${AutoText} id=${id} rows=${2} readOnly=${busy} value=${instructions} onInput=${setInstructions} />`}
    <//>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    ${busy ? html`<${Busy}>Writing the document. This takes a few seconds.<//>` : null}
    <div class="dialog-actions">
      <button type="button" class="btn quiet" onClick=${onClose} disabled=${busy}>Cancel</button>
      <button type="submit" class="btn" disabled=${busy}>${busy ? "Writing" : "Write document"}</button>
    </div>
  </form>`;
}

function Documents({ patient, documents }) {
  const [writing, setWriting] = useState(false);
  return html`<section class="sheet flush" aria-label="Documents">
    <div class="cl-flush-head">
      <h2>Documents</h2>
      ${documents.length ? html`<button type="button" class="btn quiet" onClick=${() => setWriting(true)}>Write a document</button>` : null}
    </div>
    ${documents.length
      ? html`<ul class="rows cl-rows">
          ${documents.map(
            (d) => html`<li key=${d.id}>
              <a class="row" href=${"#/documents/" + encodeURIComponent(d.id)}>
                <div class="row-main">
                  <div class="row-title">${d.title || docLabel(d.type)}</div>
                  <div class="row-sub">${docLabel(d.type)}, ${fmtDate(d.created_at)}</div>
                </div>
              </a>
            </li>`,
          )}
        </ul>`
      : html`<div class="cl-flush-empty">
          <h3>No documents yet</h3>
          <p class="muted">Draft a referral, an imaging request or a letter to the GP or surgeon from this patient's record.</p>
          <div><button type="button" class="btn quiet" onClick=${() => setWriting(true)}>Write a document</button></div>
        </div>`}
    <${WriteDocument} open=${writing} patient=${patient} onClose=${() => setWriting(false)} />
  </section>`;
}

// ---------------------------------------------------------------- the plan at a glance

const SHORT_TERM_WEEKS = 4;

/** "1-2" reads as "Weeks 1 to 2", "6+" as "Week 6 onwards". */
function weeksWords(weeks) {
  const s = String(weeks ?? "").trim();
  let m;
  if ((m = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(s))) return "Weeks " + m[1] + " to " + m[2];
  if ((m = /^(\d+)\s*\+$/.exec(s))) return "Week " + m[1] + " onwards";
  if (/^\d+$/.test(s)) return "Week " + s;
  if (!s) return "";
  return /week/i.test(s) ? s : "Weeks " + s;
}

/** Where the patient is in their recovery: phases, goals for the next few weeks and beyond, and the advice given. */
function PlanSummary({ patient, plan, published }) {
  const base = "#/patients/" + encodeURIComponent(patient.id) + "/plan";
  const phases = (plan?.phases || []).filter((ph) => ph.name);
  const goals = (plan?.goals || []).filter((g) => g.text && g.status !== "dropped");
  const view = plan?.patient_view || {};
  const dos = (view.dos || []).filter(Boolean);
  const donts = (view.donts || []).filter(Boolean);
  const empty = !plan || (!phases.length && !goals.length && !plan.diagnosis && !(plan.exercises || []).length);
  if (empty) {
    return html`<section class="sheet stack" aria-label="Recovery plan">
      <div class="og-set"><h2>Recovery plan</h2><a class="btn quiet" href=${base}>Write the plan</a></div>
      <p class="muted">No plan yet. After a session, the plan, goals and home exercises can be drafted from the notes for you to check.</p>
    </section>`;
  }
  const at = phases.findIndex((ph) => ph.id === plan.current_phase);
  const soon = goals.filter((g) => g.target_weeks !== null && g.target_weeks !== undefined && g.target_weeks <= SHORT_TERM_WEEKS);
  const later = goals.filter((g) => !soon.includes(g));
  const list = (items) => html`<ul class="og-plain">${items.map((g, i) => html`<li key=${i}>${g.text}${g.status === "met" ? html` <span class="og-chip signed">Met</span>` : null}</li>`)}</ul>`;
  return html`<section class="sheet stack" aria-label="Recovery plan">
    <div class="og-set">
      <h2>Recovery plan</h2>
      <span class="og-actions">
        <span class=${"og-chip " + (published ? "signed" : "to_sign")}>${published ? "Shared with the patient" : "Not shared yet"}</span>
        <a class="btn quiet" href=${base}>Open plan</a>
      </span>
    </div>
    ${plan.diagnosis ? html`<p><span class="og-label">Diagnosis, as recorded</span><br />${plan.diagnosis}</p>` : null}
    ${phases.length
      ? html`<ol class="og-phases" aria-label="Phases">
          ${phases.map(
            (ph, i) => html`<li key=${ph.id || i} class=${at < 0 ? "" : i < at ? "done" : i === at ? "now" : ""} aria-current=${i === at ? "step" : null}>
              <strong>${ph.name}</strong>
              <span class="small muted">${[weeksWords(ph.weeks), i === at ? "now" : at >= 0 && i < at ? "done" : ""].filter(Boolean).join(" · ")}</span>
            </li>`,
          )}
        </ol>`
      : null}
    ${goals.length
      ? html`<div class="og-cols">
          ${soon.length ? html`<div class="og-box og-main"><span class="og-label">Short-term goals, next ${SHORT_TERM_WEEKS} weeks</span>${list(soon)}</div>` : null}
          ${later.length ? html`<div class="og-box og-main"><span class="og-label">${soon.length ? "Long-term goals" : "Goals"}</span>${list(later)}</div>` : null}
        </div>`
      : null}
    ${dos.length || donts.length
      ? html`<div class="og-cols">
          ${dos.length ? html`<div class="og-main"><span class="og-label">Do</span><ul class="og-plain">${dos.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
          ${donts.length ? html`<div class="og-main"><span class="og-label">Don't</span><ul class="og-plain">${donts.map((x, i) => html`<li key=${i}>${x}</li>`)}</ul></div>` : null}
        </div>`
      : null}
  </section>`;
}

// ---------------------------------------------------------------- outcome measures

const MEASURE_WORDS = {
  pain: { name: "Pain", scale: "0 is no pain, 10 is the worst imaginable. Lower is better.", better: "down" },
  activities: { name: "Activities that matter", scale: "Each activity from 0, cannot do it, to 10, as before the problem. Higher is better.", better: "up" },
};
const ZERO_TO_TEN = Array.from({ length: 11 }, (_, n) => n);

/** A small line of the scores over time. Decorative: the numbers are in the text beside it. */
function Trend({ scores }) {
  if (scores.length < 2) return null;
  const w = 120;
  const h = 36;
  const x = (i) => 4 + (i * (w - 8)) / (scores.length - 1);
  const y = (v) => h - 4 - (v / 10) * (h - 8);
  const points = scores.map((v, i) => x(i).toFixed(1) + "," + y(v).toFixed(1)).join(" ");
  return html`<svg class="og-trend" viewBox=${"0 0 " + w + " " + h} width=${w} height=${h} aria-hidden="true">
    <polyline points=${points} fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
    <circle cx=${x(scores.length - 1)} cy=${y(scores[scores.length - 1])} r="3.5" fill="currentColor" />
  </svg>`;
}

function OutcomeForm({ open, patient, outcomes, onSaved, onClose }) {
  const lastActivities = [...outcomes].reverse().find((o) => o.measure === "activities")?.items || [];
  const [measure, setMeasure] = useState("activities");
  const [pain, setPain] = useState("");
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (!open) return;
    setFailure("");
    setPain("");
    // The same activities as last time, to be scored again; or three empty lines the first time.
    setRows(lastActivities.length ? lastActivities.map((item) => ({ label: item.label, score: "" })) : [1, 2, 3].map(() => ({ label: "", score: "" })));
  }, [open]);

  const setRow = (i, change) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...change } : r)));

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    let record;
    if (measure === "pain") {
      if (pain === "") return setFailure("Choose the pain score.");
      record = { measure, score: Number(pain) };
    } else {
      const used = rows.filter((r) => r.label.trim() || r.score !== "");
      if (!used.length) return setFailure("Add at least one activity and its score.");
      if (used.some((r) => !r.label.trim() || r.score === "")) return setFailure("Give each activity a few words and a score.");
      record = { measure, items: used.map((r) => ({ label: r.label.trim(), score: Number(r.score) })) };
    }
    setBusy(true);
    setFailure("");
    try {
      onSaved(await api.addOutcome(patient.id, record));
      toast("Measure recorded");
      onClose();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return undefined;
  }

  return html`<${Dialog} open=${open} title="Record a measure" onClose=${busy ? null : onClose}>
    <form class="stack" onSubmit=${save} novalidate>
      <${Field} label="Measure" hint=${MEASURE_WORDS[measure].scale}>
        ${(id) => html`<select id=${id} class="select" value=${measure} onChange=${(e) => setMeasure(e.target.value)}>
          <option value="activities">Activities that matter</option>
          <option value="pain">Pain</option>
        </select>`}
      <//>
      ${measure === "pain"
        ? html`<${Field} label="Pain score today">
            ${(id) => html`<select id=${id} class="select" value=${pain} onChange=${(e) => setPain(e.target.value)}>
              <option value="">Choose</option>
              ${ZERO_TO_TEN.map((n) => html`<option key=${n} value=${String(n)}>${n}</option>`)}
            </select>`}
          <//>`
        : html`<div class="stack tight">
            <p class="small muted">Ask the patient for up to five things they find hard because of this problem, in their own words. They can score the same list on their page.</p>
            ${rows.map(
              (row, i) => html`<div key=${i} class="og-score-row">
                <input class="input" aria-label=${"Activity " + (i + 1)} placeholder=${i === 0 ? "For example, walking the dog for 30 minutes" : ""} maxlength="120" value=${row.label} onInput=${(e) => setRow(i, { label: e.target.value })} />
                <select class="select" aria-label=${"Score for activity " + (i + 1)} value=${row.score} onChange=${(e) => setRow(i, { score: e.target.value })}>
                  <option value="">Score</option>
                  ${ZERO_TO_TEN.map((n) => html`<option key=${n} value=${String(n)}>${n}</option>`)}
                </select>
              </div>`,
            )}
            ${rows.length < 5 ? html`<div><button type="button" class="btn quiet" onClick=${() => setRows((all) => [...all, { label: "", score: "" }])}>Add an activity</button></div>` : null}
          </div>`}
      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
      <div class="og-actions">
        <button type="button" class="btn quiet" onClick=${onClose} disabled=${busy}>Cancel</button>
        <button type="submit" class="btn" disabled=${busy}>${busy ? "Saving" : "Save measure"}</button>
      </div>
    </form>
  <//>`;
}

/** Numbers that show whether the patient is getting better, recorded in clinic or by the patient on their page. */
function Outcomes({ patient, outcomes, onOutcomes }) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function remove() {
    if (busy || !removing) return;
    setBusy(true);
    setFailure("");
    try {
      await api.deleteOutcome(removing.id);
      onOutcomes(outcomes.filter((o) => o.id !== removing.id));
      setRemoving(null);
      toast("Record deleted");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const groups = Object.keys(MEASURE_WORDS).map((measure) => ({ measure, rows: outcomes.filter((o) => o.measure === measure) })).filter((g) => g.rows.length);
  return html`<section class="sheet flush" aria-label="Outcome measures">
    <div class="cl-flush-head">
      <h2>Outcome measures</h2>
      <button type="button" class="btn quiet" onClick=${() => setAdding(true)}>Record a measure</button>
    </div>
    ${failure ? html`<div class="og-pad"><${Notice} kind="bad">${failure}<//></div>` : null}
    ${groups.length
      ? groups.map(({ measure, rows }) => {
          const words = MEASURE_WORDS[measure];
          const first = rows[0];
          const latest = rows[rows.length - 1];
          const change = Math.round((latest.score - first.score) * 10) / 10;
          const better = change === 0 ? null : words.better === "up" ? change > 0 : change < 0;
          return html`<div key=${measure} class="og-pad stack tight og-measure">
            <div class="og-set">
              <span>
                <strong>${words.name}</strong><br />
                <span class="og-score">${latest.score}</span> <span class="small muted">out of 10, ${fmtDate(latest.recorded_on)}</span>
              </span>
              <${Trend} scores=${rows.map((r) => r.score)} />
            </div>
            ${rows.length > 1
              ? html`<p class="small">
                  <span class=${"og-chip " + (better === null ? "booked" : better ? "signed" : "to_sign")}>${better === null ? "No change" : better ? "Better" : "Worse"}</span>
                  ${" "}From ${first.score} on ${fmtDate(first.recorded_on)} to ${latest.score}${change ? ", " + (change > 0 ? "up " : "down ") + Math.abs(change) : ""}.
                </p>`
              : html`<p class="small muted">First record. Record it again at a later visit to see the change.</p>`}
            ${measure === "activities"
              ? html`<ul class="og-plain small">${latest.items.map((item, i) => html`<li key=${i}>${item.label}: <strong>${item.score}</strong></li>`)}</ul>`
              : null}
            <details class="og-history">
              <summary>All ${rows.length === 1 ? "1 record" : rows.length + " records"}</summary>
              <ul class="og-log">
                ${[...rows].reverse().map(
                  (o) => html`<li key=${o.id}>
                    <span>${fmtDate(o.recorded_on)}: <strong>${o.score}</strong> <span class="small muted">${o.source === "patient" ? "scored by the patient" : "recorded in clinic"}</span></span>
                    <button type="button" class="btn plain" aria-label=${"Delete the " + words.name.toLowerCase() + " record of " + fmtDate(o.recorded_on)} onClick=${() => setRemoving(o)}>Delete</button>
                  </li>`,
                )}
              </ul>
            </details>
          </div>`;
        })
      : html`<p class="og-pad muted">Nothing recorded yet. A pain score, or a few activities the patient finds hard, scored now and again later, shows whether treatment is working.</p>`}
    <${OutcomeForm} open=${adding} patient=${patient} outcomes=${outcomes} onSaved=${onOutcomes} onClose=${() => setAdding(false)} />
    <${Confirm}
      open=${Boolean(removing)}
      title="Delete this record?"
      confirmLabel=${busy ? "Deleting" : "Delete record"}
      danger=${true}
      busy=${busy}
      onConfirm=${remove}
      onCancel=${() => setRemoving(null)}
    >
      The score of ${removing ? fmtDate(removing.recorded_on) : ""} is removed for good.
    <//>
  </section>`;
}

// ---------------------------------------------------------------- files

const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
const MAX_FILE_BYTES = 15 * 1024 * 1024;

function fileSize(bytes) {
  if (!(bytes > 0)) return "";
  return bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

/** Referrals, imaging reports and forms kept with the record. */
function Files({ patient, files, onFiles }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [removing, setRemoving] = useState(null);
  const picker = useRef(null);

  async function add(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || busy) return;
    if (!FILE_TYPES.includes(file.type)) return setFailure("Files must be PDF, Word (.docx), JPEG, PNG or WebP.");
    if (file.size > MAX_FILE_BYTES) return setFailure("That file is larger than 15 MB.");
    setBusy(true);
    setFailure("");
    try {
      onFiles(await api.addFile(patient.id, file));
      toast("File added");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return undefined;
  }

  async function remove() {
    if (busy || !removing) return;
    setBusy(true);
    setFailure("");
    try {
      await api.deleteFile(removing.id);
      onFiles(files.filter((f) => f.id !== removing.id));
      setRemoving(null);
      toast("File deleted");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<section class="sheet flush" aria-label="Files">
    <div class="cl-flush-head">
      <h2>Files</h2>
      <button type="button" class="btn quiet" disabled=${busy} onClick=${() => picker.current?.click()}>${busy ? "Adding" : "Add a file"}</button>
      <input ref=${picker} type="file" hidden accept=${FILE_TYPES.join(",")} onChange=${add} aria-label="Choose a file to add" />
    </div>
    ${failure ? html`<div class="og-pad"><${Notice} kind="bad">${failure}<//></div>` : null}
    ${files.length
      ? html`<ul class="og-log">
          ${files.map(
            (f) => html`<li key=${f.id}>
              <span>
                ${f.url ? html`<a class="og-tap" href=${f.url} target="_blank" rel="noopener noreferrer">${f.name}</a>` : f.name}
                <br /><span class="small muted">${[fileSize(f.size_bytes), fmtDate(f.created_at)].filter(Boolean).join(", ")}</span>
              </span>
              <button type="button" class="btn plain" onClick=${() => setRemoving(f)}>Delete</button>
            </li>`,
          )}
        </ul>`
      : html`<p class="og-pad muted">No files yet. Add a referral, an imaging report or a form: PDF, Word or a photo, up to 15 MB.</p>`}
    <${Confirm}
      open=${Boolean(removing)}
      title=${"Delete " + (removing?.name || "this file") + "?"}
      confirmLabel=${busy ? "Deleting" : "Delete file"}
      danger=${true}
      busy=${busy}
      onConfirm=${remove}
      onCancel=${() => setRemoving(null)}
    >
      The file is removed from this record for good.
    <//>
  </section>`;
}

// ---------------------------------------------------------------- patient link

function ShareLink({ patient, published, onToken }) {
  const token = patient.share_token;
  const [busy, setBusy] = useState("");
  const [asking, setAsking] = useState("");
  const [failure, setFailure] = useState("");
  const box = useRef(null);
  const who = firstName(patient.name);
  const planHref = "#/patients/" + encodeURIComponent(patient.id) + "/plan";

  async function create(word) {
    setBusy("create");
    setFailure("");
    try {
      onToken(await api.share(patient.id));
      toast(word);
      setAsking("");
    } catch (err) {
      setFailure(errorMessage(err));
      setAsking("");
    } finally {
      setBusy("");
    }
  }

  async function switchOff() {
    setBusy("off");
    setFailure("");
    try {
      await api.unshare(patient.id);
      onToken(null);
      toast("Link switched off");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy("");
      setAsking("");
    }
  }

  async function copy() {
    const ok = await copyText(portalUrl(token));
    if (ok) return toast("Link copied");
    box.current?.focus();
    box.current?.select();
    toast("Copying is blocked here. The link is selected, so copy it by hand.");
  }

  return html`<section class="sheet stack" aria-label="Patient link">
    <div class="sheet-head cl-head-flat">
      <h2 id="cl-link-heading" tabindex="-1">Patient link</h2>
      <span class=${"tag" + (token ? " solid" : "")}>${token ? "On" : "Off"}</span>
    </div>
    <p class="small muted">
      ${who} opens this link, with no password, to read the plan in plain language, follow the exercises, tick them off and report pain.
    </p>
    ${!published
      ? html`<${Notice} kind="warn">
          The plan is not published, so ${who} will see an empty page${token ? "" : " if you send the link now"}.
          <a class="cl-notice-link" href=${planHref}>Open the plan to publish it</a>
        <//>`
      : null}
    ${token
      ? html`<${Field} label=${"Link for " + who}>
            ${(id) => html`<input id=${id} ref=${box} class="input cl-link" readonly value=${portalUrl(token)} onFocus=${(e) => e.target.select()} />`}
          <//>
          <div class="cluster">
            <button type="button" class="btn" onClick=${copy}>Copy link</button>
            <button type="button" class="btn quiet" onClick=${() => setAsking("replace")}>Replace with a new link</button>
            <button type="button" class="btn plain" onClick=${() => setAsking("off")}>Switch off</button>
          </div>`
      : html`<div>
          <button type="button" class="btn" disabled=${busy === "create"} onClick=${() => create("Link created")}>
            ${busy === "create" ? "Creating the link" : "Create link"}
          </button>
        </div>`}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}

    <${Confirm}
      open=${asking === "replace"}
      title="Replace the link?"
      confirmLabel=${busy === "create" ? "Replacing" : "Replace link"}
      busy=${busy === "create"}
      onConfirm=${() => create("Link replaced")}
      onCancel=${() => setAsking("")}
    >
      <p>The link ${who} has now stops working straight away. You will need to send them the new one.</p>
    <//>
    <${Confirm}
      open=${asking === "off"}
      title="Switch off the link?"
      confirmLabel=${busy === "off" ? "Switching off" : "Switch off link"}
      danger
      busy=${busy === "off"}
      onConfirm=${switchOff}
      onCancel=${() => setAsking("")}
    >
      <p>${who} can no longer open their plan or exercises. Nothing is deleted, and you can create a new link later.</p>
    <//>
  </section>`;
}

// ---------------------------------------------------------------- exercise progress

const WINDOW = 14;
const HIGH_PAIN = 7;

function ExerciseProgress({ patient, plan, progress, published }) {
  const days = lastDays(WINDOW);
  const inWindow = new Set(days);
  const entries = (progress || []).filter((p) => inWindow.has(String(p.day).slice(0, 10)));
  const exercises = (plan?.exercises || []).map((e) => ({ id: e.id, name: e.name || "Exercise" }));
  const known = new Set(exercises.map((e) => e.id));
  if (entries.some((p) => !known.has(p.exercise_id))) exercises.push({ id: null, name: "Exercises no longer in the plan" });

  const who = firstName(patient.name);
  const planHref = "#/patients/" + encodeURIComponent(patient.id) + "/plan";
  const head = html`<div class="sheet-head cl-head-flat"><h2>Exercise progress</h2><span class="small muted">Last ${WINDOW} days</span></div>`;

  if (!exercises.length) {
    return html`<section class="sheet stack" aria-label="Exercise progress">
      ${head}
      <div class="cl-quiet-empty">
        <h3>No exercises in the plan yet</h3>
        <p class="small muted">Add the home exercise programme to the plan. Once it is published, ${who} ticks exercises off and it shows here.</p>
        <div><a class="btn quiet" href=${planHref}>Open plan</a></div>
      </div>
    </section>`;
  }

  if (!entries.length) {
    return html`<section class="sheet stack" aria-label="Exercise progress">
      ${head}
      <div class="cl-quiet-empty">
        <h3>Nothing reported yet</h3>
        <p class="small muted">
          ${!published
            ? "Publish the plan and send " + who + " the patient link. Each exercise they tick off, and any pain they report, shows here."
            : !patient.share_token
              ? "Create the patient link and send it to " + who + ". Each exercise they tick off, and any pain they report, shows here."
              : "When " + who + " ticks off an exercise or reports pain through the patient link, it shows here."}
        </p>
      </div>
    </section>`;
  }

  const doneDays = new Set(entries.filter((p) => p.done).map((p) => String(p.day).slice(0, 10))).size;
  const withPain = entries.filter((p) => p.pain !== null && p.pain !== undefined).sort((a, b) => (a.day < b.day ? 1 : -1));
  const latestPain = withPain[0];
  const nameOf = (id) => (known.has(id) ? exercises.find((e) => e.id === id).name : "An exercise no longer in the plan");
  const comments = entries
    .filter((p) => String(p.comment || "").trim())
    .sort((a, b) => (a.day < b.day ? 1 : -1))
    .slice(0, 4);

  return html`<section class="sheet stack" aria-label="Exercise progress">
    ${head}
    <div class="cl-adherence">
      <${Arc} value=${doneDays} max=${WINDOW} read=${doneDays} label=${"of " + WINDOW + " days with an exercise done"} size=${132} />
      <div class="stack tight">
        ${latestPain
          ? html`<p>
              <span class="cl-figure numeral">${latestPain.pain}</span> <span class="small">out of 10</span><br />
              <span class="small muted">Latest pain reported, on ${fmtDay(latestPain.day)}</span>
            </p>`
          : html`<p class="small muted">No pain score reported in this time.</p>`}
      </div>
    </div>

    <div class="cl-grid-wrap">
      <div class="cl-grid cl-grid-days" aria-hidden="true">
        ${days.map((day, i) => html`<span key=${day} class=${i === days.length - 1 ? "cl-today-mark" : ""}>${dayParts(day).letter}</span>`)}
      </div>
      ${exercises.map((exercise) => {
        const mine = entries.filter((p) => (exercise.id === null ? !known.has(p.exercise_id) : p.exercise_id === exercise.id));
        const byDay = new Map();
        for (const p of mine) {
          const key = String(p.day).slice(0, 10);
          const prev = byDay.get(key);
          byDay.set(key, {
            done: Boolean(p.done) || Boolean(prev?.done),
            pain: Math.max(p.pain ?? -1, prev?.pain ?? -1),
          });
        }
        const count = [...byDay.values()].filter((v) => v.done).length;
        const pains = [...byDay.values()].map((v) => v.pain).filter((v) => v >= 0);
        const said =
          exercise.name +
          ": done on " +
          count +
          " of the last " +
          WINDOW +
          " days" +
          (pains.length ? ", pain between " + Math.min(...pains) + " and " + Math.max(...pains) + " out of 10" : ", no pain reported") +
          ".";
        return html`<div class="cl-exercise" key=${exercise.id ?? "gone"}>
          <div class="cl-exercise-head">
            <h3>${exercise.name}</h3>
            <span class="small muted">${count} of ${WINDOW} days</span>
          </div>
          <div class="cl-grid" role="img" aria-label=${said}>
            ${days.map((day) => {
              const cell = byDay.get(day);
              const pain = cell && cell.pain >= 0 ? cell.pain : null;
              const state = cell?.done ? "done" : pain !== null ? "pain" : "none";
              return html`<span key=${day} class="cl-cell" data-state=${state} data-high=${pain !== null && pain >= HIGH_PAIN ? "yes" : null}>
                ${pain !== null ? pain : ""}
              </span>`;
            })}
          </div>
        </div>`;
      })}
      <ul class="tiny muted cl-legend">
        <li><span class="cl-cell" data-state="done"></span>Done</li>
        <li><span class="cl-cell" data-state="done">3</span>Done, with pain out of 10</li>
        <li><span class="cl-cell" data-state="pain">3</span>Pain reported, not done</li>
        <li><span class="cl-cell" data-state="done" data-high="yes">8</span>Pain of ${HIGH_PAIN} or more</li>
      </ul>
    </div>

    ${comments.length
      ? html`<div class="cl-know-block">
          <h3>What ${who} wrote</h3>
          <ul class="cl-know-progress">
            ${comments.map((p, i) => html`<li key=${i}><span class="tiny muted">${fmtDay(p.day)}, ${nameOf(p.exercise_id)}</span><span>${p.comment}</span></li>`)}
          </ul>
        </div>`
      : null}
  </section>`;
}

// ---------------------------------------------------------------- the screen

export default function Screen({ params, query = {} }) {
  const id = params.id;
  const { data, error, reload, setData } = useAsync(() => api.patient(id).then((detail) => ({ ...detail, loadedFor: id })), [id]);
  const [dialog, setDialog] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  // Another screen can link straight to the patient link: #/patients/<id>?show=link
  const ready = Boolean(data && data.loadedFor === id);
  useEffect(() => {
    if (!ready || query.show !== "link") return;
    const frame = requestAnimationFrame(() => {
      const section = document.querySelector('section[aria-label="Patient link"]');
      if (!section) return;
      const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
      section.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "start" });
      document.getElementById("cl-link-heading")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, id, query.show]);

  useEffect(() => {
    setDialog("");
    setFailure("");
  }, [id]);

  if (error) {
    return html`<div class="page narrow stack">
      <div><a class="back" href="#/">Today</a></div>
      <${Notice} kind="bad">
        ${errorMessage(error)}
        ${error.status === 404 ? " The patient may have been deleted. Go back to Today and search for them." : ""}
      <//>
      ${error.status === 404 ? null : html`<div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div>`}
    </div>`;
  }
  if (!data || data.loadedFor !== id) {
    return html`<div class="page">
      <a class="back" href="#/">Today</a>
      <${Busy}>Opening the patient record<//>
    </div>`;
  }

  const { patient } = data;
  const sessions = data.sessions || [];
  const documents = data.documents || [];
  const videos = data.videos || [];
  const toSign = sessions.filter((s) => s.status === "recorded" || s.status === "drafted").length;
  const setPatient = (changes) => setData((d) => ({ ...d, patient: { ...d.patient, ...changes } }));
  const age = ageFrom(patient.dob);
  const about = [age ? age + " years old" : "", sexLabel(patient.sex).toLowerCase()].filter(Boolean).join(", ");
  const base = "#/patients/" + encodeURIComponent(patient.id);

  /** The whole record as one file: for a patient who asks for their record, or to move to other software. */
  async function downloadRecord() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const record = await api.exportPatient(patient.id);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: "application/json" }));
      link.download = (patient.name || "patient").replace(/[^A-Za-z0-9 _-]+/g, "").trim().replace(/\s+/g, "-") + "-record.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      toast("Record downloaded");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function setArchived(archived) {
    setBusy(true);
    setFailure("");
    try {
      const saved = await api.updatePatient(patient.id, { archived });
      setPatient({ ...saved, archived });
      toast(archived ? "Patient archived" : "Patient restored");
      setDialog("");
    } catch (err) {
      setFailure(errorMessage(err));
      setDialog("");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setFailure("");
    try {
      await api.deletePatient(patient.id);
      toast("Patient deleted");
      navigate("/", { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
      setDialog("");
      setBusy(false);
    }
  }

  return html`<div class="page">
    <a class="back" href="#/">Today</a>

    <header class="cl-patient-head">
      <div class="stack tight">
        <h1 class="cl-name">${patient.name}</h1>
        ${patient.condition ? html`<p class="cl-condition">${patient.condition}</p>` : null}
        ${about ? html`<p class="small muted">${about}</p>` : null}
        ${patient.sample ? html`<p><span class="og-chip">Practice patient: invented details</span></p>` : null}
        ${toSign
          ? html`<p><span class="og-chip to_sign">${toSign === 1 ? "1 note to sign" : toSign + " notes to sign"}</span></p>`
          : null}
        ${patient.phone || patient.email
          ? html`<p class="small muted cl-contact">
              ${patient.phone ? html`<a href=${"tel:" + String(patient.phone).replace(/[^\d+]/g, "")}>${patient.phone}</a>` : null}
              ${patient.email ? html`<a href=${"mailto:" + patient.email}>${patient.email}</a>` : null}
            </p>`
          : null}
      </div>
      <div class="cl-actions no-print">
        <a class="btn large cl-actions-main" href=${"#/sessions/new?patient=" + encodeURIComponent(patient.id)}>Start session</a>
        <a class="btn quiet" href=${base + "/plan"}>Open plan</a>
        <button type="button" class="btn quiet" onClick=${() => setDialog("edit")}>Edit details</button>
        <details class="cl-more">
          <summary>More</summary>
          <div class="cl-more-body">
            ${patient.archived
              ? html`<button type="button" class="btn quiet" disabled=${busy} onClick=${() => setArchived(false)}>Restore</button>`
              : html`<button type="button" class="btn quiet" onClick=${() => setDialog("archive")}>Archive</button>`}
            <button type="button" class="btn quiet" disabled=${busy} onClick=${downloadRecord}>Download record</button>
            <button type="button" class="btn danger" onClick=${() => setDialog("delete")}>Delete patient</button>
          </div>
        </details>
      </div>
    </header>

    ${patient.archived
      ? html`<div class="cl-banner">
          <${Notice} kind="warn">
            This patient is archived and hidden from the patient list. Their record is kept.
            <button type="button" class="btn plain" disabled=${busy} onClick=${() => setArchived(false)}>Restore</button>
          <//>
        </div>`
      : null}
    ${failure ? html`<div class="cl-banner"><${Notice} kind="bad">${failure}<//></div>` : null}

    <div class="split cl-patient">
      <div class="cl-patient-wide">
        <div class="cl-order-visits"><${PlanSummary} patient=${patient} plan=${data.plan} published=${Boolean(data.published)} /></div>
        <div class="cl-order-visits"><${Visits} patient=${patient} sessions=${sessions} /></div>
        <div class="cl-order-documents"><${Documents} patient=${patient} documents=${documents} /></div>
        <div class="cl-order-documents"><${Outcomes} patient=${patient} outcomes=${data.outcomes || []} onOutcomes=${(outcomes) => setData((d) => ({ ...d, outcomes }))} /></div>
        <div class="cl-order-documents"><${Files} patient=${patient} files=${data.files || []} onFiles=${(files) => setData((d) => ({ ...d, files }))} /></div>
      </div>
      <div class="cl-patient-narrow">
        <div class="cl-order-know"><${Know} patient=${patient} onSaved=${setPatient} /></div>
        <div class="cl-order-link">
          <${ShareLink} patient=${patient} published=${Boolean(data.published)} onToken=${(token) => setPatient({ share_token: token })} />
        </div>
        <div class="cl-order-progress">
          <${ExerciseProgress} patient=${patient} plan=${data.plan} progress=${data.progress} published=${Boolean(data.published)} />
        </div>
      </div>
    </div>

    <${PatientDialog}
      open=${dialog === "edit"}
      patient=${patient}
      onClose=${() => setDialog("")}
      onSaved=${(saved) => {
        setPatient(saved);
        setDialog("");
      }}
    />
    <${Confirm}
      open=${dialog === "archive"}
      title=${"Archive " + patient.name + "?"}
      confirmLabel=${busy ? "Archiving" : "Archive patient"}
      busy=${busy}
      onConfirm=${() => setArchived(true)}
      onCancel=${() => setDialog("")}
    >
      <p>They no longer appear in the patient list. Nothing is deleted: visits, notes, the plan and documents are all kept.</p>
      <p class="muted small">To restore them later you need this screen, so bookmark it if you may want them back.</p>
    <//>
    <${Confirm}
      open=${dialog === "delete"}
      title=${"Delete " + patient.name + "?"}
      confirmLabel=${busy ? "Deleting" : "Delete patient"}
      danger
      busy=${busy}
      onConfirm=${remove}
      onCancel=${() => setDialog("")}
    >
      <p>This removes the patient and everything kept for them:</p>
      <ul class="cl-ticks">
        <li>${sessions.length ? plural(sessions.length, "visit") + " and " + (sessions.length === 1 ? "its note" : "their notes") : "their details and what we know"}</li>
        <li>the treatment plan and home exercise programme</li>
        ${documents.length ? html`<li>${plural(documents.length, "document")}</li>` : null}
        ${videos.length ? html`<li>${plural(videos.length, "exercise video")}</li>` : null}
        <li>the patient link, which stops working</li>
      </ul>
      <p><strong>It cannot be undone.</strong> To keep the record but hide the patient, archive them instead.</p>
    <//>
  </div>`;
}
