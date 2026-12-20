// Schedule: the week's visits, for one therapist or (owner and front desk) for everyone,
// and a form to add a visit.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { Busy, Dialog, errorMessage, Field, Notice, toast, today, useAsync } from "/physio/js/ui.js";

export const STATE_WORDS = { booked: "Booked", to_sign: "Note to sign", signed: "Signed", cancelled: "Cancelled", no_show: "Did not come" };
export const KIND_WORDS = { first: "First visit", follow_up: "Follow-up", review: "Review" };

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

/** "9:10 am" in the user's own time zone. */
export function clock(at) {
  return new Date(at).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
}

/** Midnight at the start of the Monday of the week that holds `date`, in the user's own time zone. */
function mondayOf(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

export function VisitChip({ state, next = false }) {
  return html`<span class=${"og-chip " + (next ? "next" : state)}>${next ? "Up next" : STATE_WORDS[state] || state}</span>`;
}

// ---------------------------------------------------------------- one visit

function VisitDialog({ visit, desk, mine, onClose, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  if (!visit) return null;

  async function change(work, done) {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await work();
      toast(done);
      onChanged();
      onClose();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const when = new Date(visit.starts_at).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
  const live = visit.status === "booked";
  return html`<${Dialog}
    open=${true}
    title=${visit.patient.name}
    onClose=${onClose}
    actions=${html`<button type="button" class="btn quiet" onClick=${onClose}>Close</button>`}
  >
    <p>${when}, ${clock(visit.starts_at)} · ${visit.minutes} minutes · ${KIND_WORDS[visit.kind] || visit.kind}</p>
    <p class="small muted">With ${visit.practitioner.name}. <${VisitChip} state=${visit.state} /></p>
    ${visit.note ? html`<p class="og-box">${visit.note}</p>` : null}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <div class="og-actions">
      ${!desk && mine && visit.state === "booked"
        ? html`<a class="btn" href=${"#/sessions/new?patient=" + visit.patient.id + "&visit=" + visit.id}>Start session</a>`
        : null}
      ${!desk && visit.session_id ? html`<a class="btn" href=${"#/sessions/" + visit.session_id}>${visit.state === "signed" ? "Open note" : "Check and sign"}</a>` : null}
      ${!desk ? html`<a class="btn quiet" href=${"#/patients/" + visit.patient.id}>Open record</a>` : null}
      ${live
        ? html`<button type="button" class="btn quiet" disabled=${busy} onClick=${() => change(() => api.updateVisit(visit.id, { status: "no_show" }), "Marked as did not come")}>
              Did not come
            </button>
            <button type="button" class="btn quiet" disabled=${busy} onClick=${() => change(() => api.updateVisit(visit.id, { status: "cancelled" }), "Visit cancelled")}>
              Cancel visit
            </button>`
        : html`<button type="button" class="btn quiet" disabled=${busy} onClick=${() => change(() => api.updateVisit(visit.id, { status: "booked" }), "Visit booked again")}>
            Book again
          </button>`}
      ${!visit.session_id
        ? html`<button type="button" class="btn danger" disabled=${busy} onClick=${() => change(() => api.deleteVisit(visit.id), "Visit removed")}>Remove</button>`
        : null}
    </div>
  <//>`;
}

// ---------------------------------------------------------------- add a visit

function PatientPicker({ patient, onPick, therapists, canChooseTherapist, therapistId }) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const { data, loading } = useAsync(() => (q ? api.patients(q) : Promise.resolve([])), [q]);

  useEffect(() => {
    const timer = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  if (patient) {
    return html`<div class="og-set">
      <span><span class="og-label">Patient</span><br /><strong>${patient.name}</strong></span>
      <button type="button" class="btn quiet" onClick=${() => onPick(null)}>Change</button>
    </div>`;
  }

  async function addNew() {
    if (busy || !typed.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      const details = { name: typed.trim() };
      if (canChooseTherapist && therapistId) details.practitioner_id = therapistId;
      onPick(await api.createPatient(details));
      setTyped("");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const found = data || [];
  return html`<div class="stack tight">
    <${Field} label="Patient" hint="Type a name to find the patient, or add a new one.">
      ${(id) => html`<input id=${id} class="input" autocomplete="off" value=${typed} onInput=${(e) => setTyped(e.target.value)} />`}
    <//>
    ${q && loading ? html`<p class="small muted">Looking</p>` : null}
    ${found.length
      ? html`<ul class="og-picks">
          ${found.slice(0, 8).map((p) => html`<li key=${p.id}><button type="button" onClick=${() => onPick(p)}>${p.name}</button></li>`)}
        </ul>`
      : null}
    ${q && !loading && typed.trim()
      ? html`<div>
          <button type="button" class="btn quiet" disabled=${busy || (canChooseTherapist && !therapists.length)} onClick=${addNew}>
            Add “${typed.trim()}” as a new patient
          </button>
        </div>`
      : null}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
  </div>`;
}

function AddVisit({ me, therapists, startDay, onAdded }) {
  const desk = me.role === "front_desk";
  const choose = me.role !== "member"; // the owner and the front desk book for anyone
  const [patient, setPatient] = useState(null);
  const [therapistId, setTherapistId] = useState(desk ? "" : me.id);
  const [date, setDate] = useState(startDay);
  const [time, setTime] = useState("09:00");
  const [minutes, setMinutes] = useState(30);
  const [kind, setKind] = useState("follow_up");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (choose && !therapistId && therapists.length === 1) setTherapistId(therapists[0].id);
  }, [therapists.length]);

  function pick(p) {
    setPatient(p);
    // The front desk books with the patient's own therapist unless told otherwise.
    if (p?.practitioner_id && choose && therapists.some((t) => t.id === p.practitioner_id)) setTherapistId(p.practitioner_id);
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (!patient) return setFailure("Choose the patient this visit is for.");
    if (choose && !therapistId) return setFailure("Choose the therapist for this visit.");
    const at = new Date(date + "T" + time);
    if (!date || !time || Number.isNaN(at.getTime())) return setFailure("Enter the date and the time of the visit.");
    setBusy(true);
    setFailure("");
    try {
      const details = { patient_id: patient.id, starts_at: at.toISOString(), minutes: Number(minutes), kind, note: note.trim() || null };
      if (choose) details.practitioner_id = therapistId;
      await api.createVisit(details);
      toast("Visit booked for " + patient.name);
      setPatient(null);
      setNote("");
      onAdded(at);
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return undefined;
  }

  return html`<form class="sheet stack" onSubmit=${submit} novalidate aria-label="Add a visit">
    <div class="sheet-head"><h2>Add a visit</h2></div>
    <${PatientPicker} patient=${patient} onPick=${pick} therapists=${therapists} canChooseTherapist=${choose} therapistId=${therapistId} />
    ${choose
      ? html`<${Field} label="Therapist">
          ${(id) => html`<select id=${id} class="select" value=${therapistId} onChange=${(e) => setTherapistId(e.target.value)}>
            ${desk ? html`<option value="">Choose a therapist</option>` : null}
            ${therapists.map((t) => html`<option key=${t.id} value=${t.id}>${t.name}${t.id === me.id ? " (me)" : ""}</option>`)}
          </select>`}
        <//>`
      : null}
    <div class="og-pair">
      <${Field} label="Date">${(id) => html`<input id=${id} class="input" type="date" value=${date} onInput=${(e) => setDate(e.target.value)} />`}<//>
      <${Field} label="Time">${(id) => html`<input id=${id} class="input" type="time" step="300" value=${time} onInput=${(e) => setTime(e.target.value)} />`}<//>
    </div>
    <div class="og-pair">
      <${Field} label="Length">
        ${(id) => html`<select id=${id} class="select" value=${minutes} onChange=${(e) => setMinutes(e.target.value)}>
          ${[15, 20, 30, 45, 60, 90].map((m) => html`<option key=${m} value=${m}>${m} minutes</option>`)}
        </select>`}
      <//>
      <${Field} label="Type">
        ${(id) => html`<select id=${id} class="select" value=${kind} onChange=${(e) => setKind(e.target.value)}>
          ${Object.entries(KIND_WORDS).map(([value, words]) => html`<option key=${value} value=${value}>${words}</option>`)}
        </select>`}
      <//>
    </div>
    <${Field} label="Note for the therapist" hint="Optional. Not part of the clinical record.">
      ${(id) => html`<input id=${id} class="input" maxlength="300" value=${note} onInput=${(e) => setNote(e.target.value)} />`}
    <//>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <button type="submit" class="btn wide" disabled=${busy}>${busy ? "Booking" : "Save the visit"}</button>
    <p class="small muted">Recording consent is asked at the visit itself, not here.</p>
  </form>`;
}

// ---------------------------------------------------------------- the screen

export default function Screen() {
  const me = auth.practitioner || {};
  const desk = me.role === "front_desk";
  const choose = me.role !== "member";
  const [monday, setMonday] = useState(() => mondayOf(new Date()));
  const [who, setWho] = useState(desk ? "all" : me.id);
  const [open, setOpen] = useState(null);
  const clinic = useAsync(() => api.clinic(), []);
  const week = useAsync(() => api.visits(monday.toISOString(), addDays(monday, 7).toISOString(), choose ? who : undefined), [monday.getTime(), who]);

  const therapists = (clinic.data?.members || []).filter((m) => m.role !== "front_desk" && !m.suspended);
  const visits = week.data || [];
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const todayKey = today();
  const thisWeek = mondayOf(new Date()).getTime() === monday.getTime();
  const title = monday.toLocaleDateString("en-AU", { day: "numeric", month: "long" });
  const booked = visits.filter((v) => v.status === "booked").length;

  return html`<div class="page">
    <header class="og-head">
      <div class="stack tight">
        <h1>Schedule</h1>
        <p class="muted">Week of ${title} · ${booked} ${booked === 1 ? "visit" : "visits"}</p>
      </div>
      <div class="og-actions">
        ${choose
          ? html`<${Field} label="Whose diary">
              ${(id) => html`<select id=${id} class="select" value=${who} onChange=${(e) => setWho(e.target.value)}>
                <option value="all">Everyone</option>
                ${therapists.map((t) => html`<option key=${t.id} value=${t.id}>${t.name}${t.id === me.id ? " (me)" : ""}</option>`)}
              </select>`}
            <//>`
          : null}
        <button type="button" class="btn quiet" onClick=${() => setMonday(addDays(monday, -7))}>Last week</button>
        ${thisWeek ? null : html`<button type="button" class="btn quiet" onClick=${() => setMonday(mondayOf(new Date()))}>This week</button>`}
        <button type="button" class="btn quiet" onClick=${() => setMonday(addDays(monday, 7))}>Next week</button>
      </div>
    </header>

    <div class="og-cols">
      <section class="sheet stack og-main" aria-label="This week">
        <div class="og-legend" aria-hidden="true">
          ${["signed", "to_sign", "booked", "cancelled"].map((s) => html`<${VisitChip} key=${s} state=${s} />`)}
        </div>
        ${week.error
          ? html`<${Notice} kind="bad">The schedule did not load. ${errorMessage(week.error)}<//>
              <div><button type="button" class="btn quiet" onClick=${week.reload}>Try again</button></div>`
          : week.loading && !week.data
            ? html`<${Busy}>Opening the week<//>`
            : html`<div class="og-week">
                ${days.map((day) => {
                  const key = ymd(day);
                  const list = visits.filter((v) => ymd(new Date(v.starts_at)) === key);
                  return html`<div key=${key} class=${"og-day" + (key === todayKey ? " today" : "")}>
                    <h3>${key === todayKey ? "Today, " + day.getDate() : day.toLocaleDateString("en-AU", { weekday: "short", day: "numeric" })}</h3>
                    ${list.length
                      ? list.map(
                          (v) => html`<button key=${v.id} type="button" class=${"og-slot " + v.state} onClick=${() => setOpen(v)}>
                            <b>${clock(v.starts_at)}</b>
                            ${v.patient.name}
                            <span>${KIND_WORDS[v.kind] || v.kind}${who === "all" ? " · " + v.practitioner.name : ""}</span>
                          </button>`,
                        )
                      : html`<div class="og-none">No visits</div>`}
                  </div>`;
                })}
              </div>`}
        <p class="small muted">
          ${me.role === "member"
            ? "You see your own diary. The clinic owner and the front desk can see everyone's."
            : "A therapist sees only their own diary. You can switch to anyone's."}
        </p>
      </section>

      <div class="og-side">
        <${AddVisit}
          me=${me}
          therapists=${therapists}
          startDay=${thisWeek ? todayKey : ymd(monday)}
          onAdded=${(at) => {
            if (mondayOf(at).getTime() === monday.getTime()) week.reload();
            else setMonday(mondayOf(at));
          }}
        />
      </div>
    </div>

    <${VisitDialog} visit=${open} desk=${desk} mine=${open?.practitioner?.id === me.id} onClose=${() => setOpen(null)} onChanged=${week.reload} />
  </div>`;
}
