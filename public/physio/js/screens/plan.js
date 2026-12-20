// Treatment plan: goals, phases, exit criteria, the home exercise programme with its
// videos, and the wording the patient reads. Save, publish, rewrite and print.
// Route #/patients/:id/plan. Shapes: docs/physio/SPEC.md (Plan, PatientDetail).
import { html, useEffect, useMemo, useRef, useState } from "/vendor/preact-htm.js";
import { api, auth, MAX_VIDEO_BYTES, VIDEO_TYPES } from "/physio/js/api.js";
import { EXERCISE_LIBRARY } from "/physio/js/exercise-library.js";
import { ageFrom, Arc, AutoText, Busy, Confirm, Dialog, errorMessage, Field, fmtDate, fmtDay, fmtTime, Marked, navigate, Notice, toast, today, useAsync } from "/physio/js/ui.js";

// ---------------------------------------------------------------- shapes and small helpers

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));
const str = (v) => (v == null ? "" : String(v));
const arr = (v) => (Array.isArray(v) ? v : []);
const list = (v) => arr(v).map(str);
const flagged = (v) => str(v).includes("[?]");
const flag = (v) => (flagged(v) ? " pl-flag" : "");
const STATUSES = [
  ["active", "Active"],
  ["met", "Met"],
  ["dropped", "Dropped"],
];

function count(v) {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function tidyExercise(raw, fallbackId) {
  const x = raw && typeof raw === "object" ? raw : {};
  return {
    ...x,
    id: str(x.id) || fallbackId,
    name: str(x.name),
    sets: count(x.sets),
    reps: str(x.reps),
    hold_seconds: count(x.hold_seconds) || null,
    frequency: str(x.frequency),
    instructions: list(x.instructions),
    cautions: str(x.cautions),
    video_id: x.video_id ?? null,
  };
}

/** A plan from the server with every part of the shape present, so the editor never meets a hole. */
function tidy(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const view = p.patient_view && typeof p.patient_view === "object" ? p.patient_view : {};
  return {
    ...p,
    diagnosis: str(p.diagnosis),
    goals: arr(p.goals).map((g, i) => ({
      ...g,
      id: str(g?.id) || "g" + (i + 1),
      text: str(g?.text),
      measure: str(g?.measure),
      target_weeks: count(g?.target_weeks),
      status: STATUSES.some(([key]) => key === g?.status) ? g.status : "active",
    })),
    phases: arr(p.phases).map((ph, i) => ({
      ...ph,
      id: str(ph?.id) || "p" + (i + 1),
      name: str(ph?.name),
      weeks: str(ph?.weeks),
      focus: str(ph?.focus),
      treatments: list(ph?.treatments),
      progress_when: list(ph?.progress_when),
    })),
    current_phase: str(p.current_phase),
    frequency: str(p.frequency),
    exit_criteria: list(p.exit_criteria),
    exercises: arr(p.exercises).map((e, i) => tidyExercise(e, "e" + (i + 1))),
    patient_view: {
      ...view,
      headline: str(view.headline),
      what_is_going_on: str(view.what_is_going_on),
      what_we_are_doing: list(view.what_we_are_doing),
      what_you_do: list(view.what_you_do),
      dos: list(view.dos),
      donts: list(view.donts),
      contact_us_if: list(view.contact_us_if),
    },
    needs_review: list(p.needs_review),
  };
}

const blankPlan = () => tidy({});

/** What goes to the server: trimmed text, no empty lines, no empty goals. */
function forSave(plan) {
  const p = clone(plan);
  const text = (v) => str(v).trim();
  const lines = (v) => list(v).map(text).filter(Boolean);
  p.diagnosis = text(p.diagnosis);
  p.frequency = text(p.frequency);
  p.goals = p.goals.map((g) => ({ ...g, text: text(g.text), measure: text(g.measure) })).filter((g) => g.text);
  p.phases = p.phases.map((ph, i) => ({
    ...ph,
    name: text(ph.name) || "Phase " + (i + 1),
    weeks: text(ph.weeks),
    focus: text(ph.focus),
    treatments: lines(ph.treatments),
    progress_when: lines(ph.progress_when),
  }));
  if (!p.phases.some((ph) => ph.id === p.current_phase)) p.current_phase = p.phases[0]?.id || "";
  p.exit_criteria = lines(p.exit_criteria);
  p.exercises = p.exercises.map((e) => ({
    ...e,
    name: text(e.name),
    reps: text(e.reps),
    frequency: text(e.frequency),
    instructions: lines(e.instructions),
    cautions: text(e.cautions),
  }));
  const view = p.patient_view;
  view.headline = text(view.headline);
  view.what_is_going_on = text(view.what_is_going_on);
  view.what_we_are_doing = lines(view.what_we_are_doing);
  view.what_you_do = lines(view.what_you_do);
  view.dos = lines(view.dos);
  view.donts = lines(view.donts);
  view.contact_us_if = lines(view.contact_us_if);
  p.needs_review = lines(p.needs_review);
  return p;
}

/** "e" + the next number no exercise (or video left behind by one) has used. */
function nextId(prefix, taken) {
  let top = 0;
  for (const id of taken) {
    const m = /^([a-z]+)(\d+)$/i.exec(str(id));
    if (m && m[1] === prefix) top = Math.max(top, Number(m[2]));
  }
  return prefix + (top + 1);
}

/** Resistance band for a phase by its place in the order. A sixth phase stays on black. */
const bandLevel = (index) => Math.min(5, index + 1);

function weeksWords(weeks) {
  const s = str(weeks).trim();
  let m;
  if ((m = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(s))) return "Weeks " + m[1] + " to " + m[2];
  if ((m = /^(\d+)\s*\+$/.exec(s))) return "Week " + m[1] + " onwards";
  if (/^\d+$/.test(s)) return "Week " + s;
  if (!s) return "";
  return /week/i.test(s) ? s : "Weeks " + s;
}

/** How long a phase runs, for the width of its band on the rail. */
function weeksLong(weeks) {
  const nums = str(weeks).match(/\d+/g);
  if (!nums) return 3;
  const from = Number(nums[0]);
  const to = Number(nums[nums.length - 1]);
  return Math.max(1, Math.min(6, to - from + 1));
}

const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const upperFirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

/** The dose in words: "3 sets of 10, twice a day". */
function dosage(ex) {
  const sets = Number(ex.sets) || 0;
  const reps = str(ex.reps).trim();
  const hold = Number(ex.hold_seconds) || 0;
  const parts = [];
  if (hold && !reps) {
    parts.push("hold for " + plural(hold, "second", "seconds"));
    if (sets) parts.push(plural(sets, "time", "times"));
  } else {
    if (sets && reps) parts.push(plural(sets, "set", "sets") + " of " + reps);
    else if (sets) parts.push(plural(sets, "set", "sets"));
    else if (reps) parts.push(/^\d+$/.test(reps) ? plural(Number(reps), "repetition", "repetitions") : reps);
    if (hold) parts.push("hold each for " + plural(hold, "second", "seconds"));
  }
  if (str(ex.frequency).trim()) parts.push(lowerFirst(str(ex.frequency).trim()));
  return upperFirst(parts.join(", "));
}

const stamp = (iso) => fmtDate(iso) + " at " + fmtTime(iso);
const firstName = (name) => str(name).trim().split(/\s+/)[0] || "";

function fileType(file) {
  if (file.type) return file.type;
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name || "") || [])[1]?.toLowerCase();
  return { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" }[ext] || "";
}

/** A sentence about why this file cannot be used, or "" when it can. */
function videoProblem(file) {
  if (!VIDEO_TYPES.includes(fileType(file))) {
    return "That file is not a video this app can use. Film with the phone's camera, or choose an MP4, MOV or WebM file.";
  }
  if (file.size > MAX_VIDEO_BYTES) {
    const mb = Math.ceil(file.size / (1024 * 1024));
    return "That video is " + mb + " MB and the limit is 40 MB. Film a shorter clip, about 30 seconds is plenty, and try again.";
  }
  return "";
}

// When the plan was last saved from this browser, to tell whether it is newer than what the patient sees.
const savedKey = (id) => "physio.plan-saved." + id;
function readSavedAt(id) {
  try {
    return Number(localStorage.getItem(savedKey(id))) || 0;
  } catch (_) {
    return 0;
  }
}
function writeSavedAt(id, at) {
  try {
    localStorage.setItem(savedKey(id), String(at));
  } catch (_) {
    // Storage refused: the comparison then only covers this visit to the screen.
  }
}

// Unsaved edits survive a slip of the back button: kept in memory only, per patient.
const drafts = new Map();
auth.onChange(() => {
  if (!auth.signedIn()) drafts.clear();
});

// The patient link lives on the patient screen, which has no address for that section.
// After going there, wait for the section to appear and bring it into view.
function seekPatientLink() {
  let tries = 0;
  const timer = setInterval(() => {
    const el = document.querySelector('section[aria-label="Patient link"]');
    if (el) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 72 });
    if (el || ++tries > 40) clearInterval(timer);
  }, 100);
}

const Cross = () =>
  html`<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" fill="none" stroke="currentColor" stroke-width="1.8" /></svg>`;

// ---------------------------------------------------------------- form parts

function Input({ label, hint, value, onInput, type = "text", mode, placeholder, min }) {
  return html`<${Field} label=${label} hint=${hint}>
    ${(fid) =>
      html`<input
        id=${fid}
        class=${"input" + flag(value)}
        type=${type}
        inputmode=${mode}
        min=${min}
        placeholder=${placeholder}
        value=${value ?? ""}
        onInput=${(e) => onInput(e.target.value)}
      />`}
  <//>`;
}

function Para({ label, hint, value, onInput, placeholder, className = "pl-line" }) {
  return html`<${Field} label=${label} hint=${hint}>
    ${(fid) => html`<${AutoText} id=${fid} className=${"textarea " + className + flag(value)} value=${value} placeholder=${placeholder} onInput=${onInput} />`}
  <//>`;
}

/** A list of short lines. Enter starts the next line. */
function Lines({ title, label, hint, items, onChange, add, placeholder, numbered = false }) {
  const box = useRef(null);
  const focusAt = useRef(-1);
  useEffect(() => {
    if (focusAt.current < 0) return;
    const el = box.current?.querySelectorAll("textarea")[focusAt.current];
    focusAt.current = -1;
    if (el) el.focus();
  });
  const insert = (i) => {
    focusAt.current = i;
    onChange([...items.slice(0, i), "", ...items.slice(i)]);
  };
  const onKey = (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.target.tagName !== "TEXTAREA") return;
    e.preventDefault();
    insert([...box.current.querySelectorAll("textarea")].indexOf(e.target) + 1);
  };
  const what = label.toLowerCase();
  return html`<div class="field pl-lines" role="group" aria-label=${title || label} ref=${box} onKeyDown=${onKey}>
    ${title ? html`<span class="label">${title}</span>` : null}
    ${hint ? html`<span class="hint">${hint}</span>` : null}
    ${items.length
      ? html`<${numbered ? "ol" : "ul"} class=${"pl-lines-list" + (numbered ? " numbered" : "")}>
          ${items.map(
            (line, i) => html`<li key=${i}>
              <${AutoText}
                className=${"textarea pl-line" + flag(line)}
                value=${line}
                label=${label + " " + (i + 1)}
                placeholder=${placeholder}
                onInput=${(v) => onChange(items.map((x, j) => (j === i ? v : x)))}
              />
              <button type="button" class="pl-x" aria-label=${"Remove " + what + " " + (i + 1)} onClick=${() => onChange(items.filter((_, j) => j !== i))}>
                <${Cross} />
              </button>
            </li>`,
          )}
        <//>`
      : null}
    <div><button type="button" class="btn plain pl-add-line" onClick=${() => insert(items.length)}>${add}</button></div>
  </div>`;
}

function Bullets({ items, numbered = false, empty }) {
  const lines = items.filter((x) => str(x).trim());
  if (!lines.length) return empty ? html`<p class="muted small">${empty}</p>` : null;
  return html`<${numbered ? "ol" : "ul"} class=${"pl-read-list" + (numbered ? " numbered" : "")}>
    ${lines.map((line, i) => html`<li key=${i}><${Marked} text=${line} /></li>`)}
  <//>`;
}

// ---------------------------------------------------------------- basics and "check these"

function Basics({ plan, edit }) {
  return html`<section class="sheet pl-section">
    <div class="sheet-head"><h2>Diagnosis and visits</h2></div>
    <div class="pl-basics">
      <${Para}
        label="Diagnosis"
        hint="Stays empty unless you stated a diagnosis in the session. The plan never guesses one."
        value=${plan.diagnosis}
        placeholder="None stated"
        onInput=${(v) => edit((p) => (p.diagnosis = v))}
      />
      <${Input}
        label="How often the patient attends"
        value=${plan.frequency}
        placeholder="Once a week for 6 weeks, then fortnightly"
        onInput=${(v) => edit((p) => (p.frequency = v))}
      />
    </div>
  </section>`;
}

function CheckThese({ plan, edit }) {
  const { needs_review, ...rest } = plan;
  const marks = JSON.stringify(rest).split("[?]").length - 1;
  if (!needs_review.length && !marks) return null;
  return html`<section class="sheet pl-section pl-check">
    <div class="sheet-head"><h2><span class="mark">Check these</span></h2></div>
    <p class="small">
      The plan was drafted from the notes. These are the points it was unsure of.
      ${marks ? " " + (marks === 1 ? "One place" : marks + " places") + " below still " + (marks === 1 ? "carries" : "carry") + " [?] and " + (marks === 1 ? "is" : "are") + " highlighted in yellow." : ""}
    </p>
    ${needs_review.length
      ? html`<ul class="pl-check-list">
          ${needs_review.map(
            (item, i) => html`<li key=${i}>
              <span class="mark">${item}</span>
              <button type="button" class="btn quiet" aria-label=${"Checked: " + item} onClick=${() => edit((p) => p.needs_review.splice(i, 1))}>Checked</button>
            </li>`,
          )}
        </ul>`
      : null}
  </section>`;
}

// ---------------------------------------------------------------- goals

function Goals({ plan, edit }) {
  const goals = plan.goals;
  const add = () => edit((p) => p.goals.push({ id: nextId("g", p.goals.map((g) => g.id)), text: "", measure: "", target_weeks: null, status: "active" }));
  return html`<section class="sheet pl-section">
    <div class="sheet-head"><h2>Goals</h2></div>
    ${goals.length === 0 ? html`<p class="muted">No goals yet. A goal says what the patient wants to get back to, and how you will both know it has been reached.</p>` : null}
    <ol class="pl-goals">
      ${goals.map(
        (g, i) => html`<li key=${g.id} class=${"pl-goal is-" + g.status}>
          <${Para} label=${"Goal " + (i + 1)} value=${g.text} placeholder="Walk to the shops and back without stopping" onInput=${(v) => edit((p) => (p.goals[i].text = v))} />
          <div class="pl-goal-row">
            <${Input} label="How it is measured" value=${g.measure} placeholder="Timed walk, pain score" onInput=${(v) => edit((p) => (p.goals[i].measure = v))} />
            <${Input}
              label="Target in weeks"
              type="number"
              mode="numeric"
              min="0"
              value=${g.target_weeks}
              onInput=${(v) => edit((p) => (p.goals[i].target_weeks = count(v)))}
            />
            <${Field} label="Status">
              ${(fid) =>
                html`<select id=${fid} class="select" value=${g.status} onChange=${(e) => edit((p) => (p.goals[i].status = e.target.value))}>
                  ${STATUSES.map(([key, word]) => html`<option value=${key}>${word}</option>`)}
                </select>`}
            <//>
            <button type="button" class="btn plain pl-goal-remove" aria-label=${"Remove goal " + (i + 1)} onClick=${() => edit((p) => p.goals.splice(i, 1))}>Remove</button>
          </div>
        </li>`,
      )}
    </ol>
    <div><button type="button" class="btn quiet" onClick=${add}>Add a goal</button></div>
  </section>`;
}

// ---------------------------------------------------------------- phases

/** The whole progression as one strip of bands. Each band is as long as its weeks; choosing one sets the current phase. */
function Rail({ phases, current, onPick }) {
  const at = phases.findIndex((p) => p.id === current);
  return html`<div class="pl-rail" role="radiogroup" aria-label="Current phase">
    ${phases.map((p, i) => {
      const state = at < 0 || i > at ? "ahead" : i === at ? "now" : "done";
      return html`<label key=${p.id} class=${"pl-seg is-" + state} data-level=${bandLevel(i)} style=${"flex-grow:" + weeksLong(p.weeks)}>
        <input
          type="radio"
          class="sr-only"
          name="pl-current-phase"
          checked=${i === at}
          aria-label=${"Phase " + (i + 1) + (p.name ? ", " + p.name : "")}
          onChange=${() => onPick(p.id)}
        />
        <span class="pl-seg-track"><span class="pl-seg-band"></span></span>
        <span class="pl-seg-n numeral">${i + 1}</span>
        <span class="pl-seg-w">${p.weeks ? "wk " + p.weeks : ""}</span>
      </label>`;
    })}
  </div>`;
}

function PhaseRead({ phase, index, state, onEdit }) {
  return html`<li class=${"pl-phase is-" + state} data-level=${bandLevel(index)}>
    <div class="pl-phase-head">
      <span class="pl-phase-n numeral" aria-hidden="true">${index + 1}</span>
      <div class="grow">
        <h3><span class="sr-only">Phase ${index + 1}: </span>${phase.name ? html`<${Marked} text=${phase.name} />` : "Unnamed phase"}</h3>
        <p class="pl-phase-sub muted small">
          <span>${weeksWords(phase.weeks) || "Weeks not set"}</span>
          ${state === "now" ? html`<span class="tag solid">Current phase</span>` : null}
        </p>
      </div>
      <button type="button" class="btn quiet" aria-label=${"Edit phase " + (index + 1)} onClick=${onEdit}>Edit</button>
    </div>
    <div class="pl-phase-body">
      ${phase.focus ? html`<p><${Marked} text=${phase.focus} /></p>` : null}
      <div class="pl-pair">
        <div>
          <h4>Treatment</h4>
          <${Bullets} items=${phase.treatments} empty="None listed" />
        </div>
        <div>
          <h4>Move on when</h4>
          <${Bullets} items=${phase.progress_when} empty="No criteria yet" />
        </div>
      </div>
    </div>
  </li>`;
}

function PhaseEdit({ phase, index, total, state, set, onDone, onMove, onRemove }) {
  return html`<li class=${"pl-phase is-" + state + " is-open"} data-level=${bandLevel(index)}>
    <div class="pl-phase-head">
      <span class="pl-phase-n numeral" aria-hidden="true">${index + 1}</span>
      <h3 class="grow">Phase ${index + 1}</h3>
      <button type="button" class="btn" onClick=${onDone}>Done</button>
    </div>
    <div class="pl-phase-body stack">
      <div class="pl-name-row">
        <${Input} label="Phase name" value=${phase.name} placeholder="Settle pain and swelling" onInput=${(v) => set((ph) => (ph.name = v))} />
        <${Input} label="Weeks" hint="For example 1-2" value=${phase.weeks} placeholder="1-2" onInput=${(v) => set((ph) => (ph.weeks = v))} />
      </div>
      <${Para} label="Focus" value=${phase.focus} placeholder="What this phase is for" onInput=${(v) => set((ph) => (ph.focus = v))} />
      <div class="pl-pair">
        <${Lines} title="Treatment" label="Treatment" add="Add a treatment" items=${phase.treatments} onChange=${(v) => set((ph) => (ph.treatments = v))} />
        <${Lines}
          title="Move on when"
          label="Criterion"
          add="Add a criterion"
          items=${phase.progress_when}
          onChange=${(v) => set((ph) => (ph.progress_when = v))}
        />
      </div>
      <div class="cluster pl-block-actions">
        <button type="button" class="btn quiet" disabled=${index === 0} onClick=${() => onMove(-1)}>Move up</button>
        <button type="button" class="btn quiet" disabled=${index === total - 1} onClick=${() => onMove(1)}>Move down</button>
        <button type="button" class="btn danger" onClick=${onRemove}>Remove phase</button>
      </div>
    </div>
  </li>`;
}

function Phases({ plan, edit, open, setOpen, askRemove }) {
  const phases = plan.phases;
  const at = phases.findIndex((p) => p.id === plan.current_phase);
  const now = phases[at];
  const add = () => {
    const id = nextId("p", phases.map((p) => p.id));
    edit((p) => {
      p.phases.push({ id, name: "", weeks: "", focus: "", treatments: [""], progress_when: [""] });
      if (!p.current_phase) p.current_phase = id;
    });
    setOpen((o) => ({ ...o, [id]: true }));
  };
  const move = (i, by) =>
    edit((p) => {
      const [item] = p.phases.splice(i, 1);
      p.phases.splice(i + by, 0, item);
    });
  return html`<section class="sheet pl-section">
    <div class="sheet-head"><h2>Phases</h2></div>
    ${phases.length
      ? html`<${Rail} phases=${phases} current=${plan.current_phase} onPick=${(id) => edit((p) => (p.current_phase = id))} />
          <p class="pl-rail-note">
            ${now
              ? html`<strong>Now in phase ${at + 1} of ${phases.length}</strong>${now.name ? ", " + lowerFirst(now.name) : ""}${now.weeks ? ", " + lowerFirst(weeksWords(now.weeks)) : ""}.
                  Choose a band to move the patient on.`
              : "Choose the band the patient is in now."}
          </p>`
      : html`<p class="muted">No phases yet. Phases take the patient from the first visit to discharge, lightest band to heaviest.</p>`}
    ${phases.length
      ? html`<ol class="pl-phases">
          ${phases.map((ph, i) => {
            const state = at < 0 || i > at ? "ahead" : i === at ? "now" : "done";
            return open[ph.id]
              ? html`<${PhaseEdit}
                  key=${ph.id}
                  phase=${ph}
                  index=${i}
                  total=${phases.length}
                  state=${state}
                  set=${(fn) => edit((p) => fn(p.phases[i]))}
                  onDone=${() => setOpen((o) => ({ ...o, [ph.id]: false }))}
                  onMove=${(by) => move(i, by)}
                  onRemove=${() => askRemove({ kind: "phase", index: i, name: ph.name || "Phase " + (i + 1) })}
                />`
              : html`<${PhaseRead} key=${ph.id} phase=${ph} index=${i} state=${state} onEdit=${() => setOpen((o) => ({ ...o, [ph.id]: true }))} />`;
          })}
        </ol>`
      : null}
    <div><button type="button" class="btn quiet" onClick=${add}>Add a phase</button></div>
  </section>`;
}

// ---------------------------------------------------------------- exercises and their videos

function Videos({ exercise, videos, state, onFilm, onDelete }) {
  const mine = videos.filter((v) => v.exercise_id === exercise.id);
  const pick = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (file) onFilm(file);
  };
  return html`<div class="pl-videos">
    ${mine.length
      ? html`<ul class="pl-video-list">
          ${mine.map(
            (v) => html`<li key=${v.id} class="pl-video">
              <video controls preload="metadata" playsinline src=${v.url} aria-label=${"Video of " + (exercise.name || "this exercise")}></video>
              <div class="pl-video-foot">
                <span class="small">${v.uploaded_by === "patient" ? "Filmed by the patient" : "Filmed by the clinic"}${v.created_at ? " on " + fmtDay(v.created_at) : ""}</span>
                <button type="button" class="btn plain" onClick=${() => onDelete(v)}>Delete video</button>
              </div>
            </li>`,
          )}
        </ul>`
      : null}
    ${state?.busy
      ? html`<${Busy}>${state.busy}<//>`
      : html`<label class="btn quiet pl-film">
          Film this exercise
          <input type="file" class="sr-only" accept="video/*" capture="environment" aria-label=${"Film " + (exercise.name || "this exercise")} onChange=${pick} />
        </label>`}
    ${state?.error ? html`<${Notice} kind="bad">${state.error}<//>` : null}
  </div>`;
}

function ExerciseRead({ exercise, index, onEdit, children }) {
  const dose = dosage(exercise);
  return html`<li class="pl-ex" id=${"pl-ex-" + exercise.id}>
    <div class="pl-ex-head">
      <span class="pl-ex-n numeral" aria-hidden="true">${index + 1}</span>
      <div class="grow">
        <h3>${exercise.name ? html`<${Marked} text=${exercise.name} />` : "Unnamed exercise"}</h3>
        <p class="pl-dose">${dose ? html`<${Marked} text=${dose} />` : html`<span class="muted">No dose set</span>`}</p>
      </div>
      <button type="button" class="btn quiet" aria-label=${"Edit " + (exercise.name || "exercise " + (index + 1))} onClick=${onEdit}>Edit</button>
    </div>
    <div class="pl-ex-body">
      <div class="pl-ex-text">
        <${Bullets} numbered items=${exercise.instructions} empty="No instructions yet" />
        ${exercise.cautions ? html`<p class="pl-caution"><strong>Take care.</strong> <${Marked} text=${exercise.cautions} /></p>` : null}
      </div>
      ${children}
    </div>
  </li>`;
}

function ExerciseEdit({ exercise, index, total, written, set, onDone, onMove, onRemove, children }) {
  return html`<li class="pl-ex is-open" id=${"pl-ex-" + exercise.id}>
    <div class="pl-ex-head">
      <span class="pl-ex-n numeral" aria-hidden="true">${index + 1}</span>
      <h3 class="grow">Exercise ${index + 1}</h3>
      <button type="button" class="btn" onClick=${onDone}>Done</button>
    </div>
    <div class="pl-ex-body">
      <div class="pl-ex-text stack">
        ${written ? html`<${Notice} kind="warn">Written from the name alone, not from this patient's notes. Check the dose, the steps and the cautions before you save.<//>` : null}
        <${Input} label="Exercise name" value=${exercise.name} placeholder="Sit to stand" onInput=${(v) => set((e) => (e.name = v))} />
        <div class="pl-dose-row">
          <${Input} label="Sets" type="number" mode="numeric" min="0" value=${exercise.sets} onInput=${(v) => set((e) => (e.sets = count(v)))} />
          <${Input} label="Reps" value=${exercise.reps} placeholder="10" onInput=${(v) => set((e) => (e.reps = v))} />
          <${Input}
            label="Hold in seconds"
            type="number"
            mode="numeric"
            min="0"
            value=${exercise.hold_seconds}
            onInput=${(v) => set((e) => (e.hold_seconds = count(v) || null))}
          />
          <${Input} label="How often" value=${exercise.frequency} placeholder="Twice a day" onInput=${(v) => set((e) => (e.frequency = v))} />
        </div>
        <p class="small muted" aria-live="polite">The patient reads: ${dosage(exercise) || "no dose yet"}</p>
        <${Lines}
          numbered
          title="Instructions"
          label="Step"
          add="Add a step"
          items=${exercise.instructions}
          onChange=${(v) => set((e) => (e.instructions = v))}
        />
        <${Para} label="Cautions" value=${exercise.cautions} placeholder="Stop if the knee gives way or the pain is sharp" onInput=${(v) => set((e) => (e.cautions = v))} />
      </div>
      ${children}
      <div class="cluster pl-block-actions">
        <button type="button" class="btn quiet" disabled=${index === 0} onClick=${() => onMove(-1)}>Move up</button>
        <button type="button" class="btn quiet" disabled=${index === total - 1} onClick=${() => onMove(1)}>Move down</button>
        <button type="button" class="btn danger" onClick=${onRemove}>Remove exercise</button>
      </div>
    </div>
  </li>`;
}

function AddExercise({ busy, error, onWrite, onBlank }) {
  const [name, setName] = useState("");
  const clean = name.trim();
  const write = async () => {
    if (await onWrite(clean)) setName("");
  };
  const blank = () => {
    onBlank(clean);
    setName("");
  };
  return html`<div class="pl-add">
    <${Field} label="Add an exercise" hint="Type its name. The instructions can be written for you to check, or you can fill them in yourself.">
      ${(fid) =>
        html`<input
          id=${fid}
          class="input"
          value=${name}
          placeholder="Sit to stand"
          disabled=${Boolean(busy)}
          onInput=${(e) => setName(e.target.value)}
          onKeyDown=${(e) => e.key === "Enter" && clean && !busy && write()}
        />`}
    <//>
    <${Field} label="Or pick a common exercise" hint="Names only. Check the instructions, and film your own video if the patient needs one.">
      ${(fid) =>
        html`<select id=${fid} class="select" value="" disabled=${Boolean(busy)} onChange=${(e) => e.target.value && setName(e.target.value)}>
          <option value="">Choose from the list</option>
          ${EXERCISE_LIBRARY.map(
            (group) => html`<optgroup key=${group.region} label=${group.region}>
              ${group.names.map((n) => html`<option key=${n} value=${n}>${n}</option>`)}
            </optgroup>`,
          )}
        </select>`}
    <//>
    ${busy
      ? html`<${Busy}>Writing the instructions for ${busy}<//>`
      : html`<div class="cluster">
          <button type="button" class="btn" disabled=${!clean} onClick=${write}>Write the instructions for me</button>
          <button type="button" class="btn quiet" onClick=${blank}>Fill in by hand</button>
        </div>`}
    ${error ? html`<${Notice} kind="bad">${error}<//>` : null}
  </div>`;
}

function Exercises({ plan, edit, open, setOpen, written, videos, videoState, onFilm, onDeleteVideo, askRemove, describing, describeError, onWrite, onBlank }) {
  const exercises = plan.exercises;
  const move = (i, by) =>
    edit((p) => {
      const [item] = p.exercises.splice(i, 1);
      p.exercises.splice(i + by, 0, item);
    });
  return html`<section class="sheet pl-section">
    <div class="sheet-head">
      <h2>Home exercise programme</h2>
      ${exercises.length ? html`<span class="muted small">${plural(exercises.length, "exercise", "exercises")}</span>` : null}
    </div>
    ${exercises.length === 0
      ? html`<p class="muted">No exercises yet. Add the first one below.</p>`
      : html`<p class="muted small">Film an exercise to show the patient how it is done. It opens the phone's own camera. Keep each video to about 30 seconds, 40 MB at most.</p>`}
    <ol class="pl-exercises">
      ${exercises.map((ex, i) => {
        const vids = html`<${Videos} exercise=${ex} videos=${videos} state=${videoState[ex.id]} onFilm=${(file) => onFilm(ex, file)} onDelete=${onDeleteVideo} />`;
        return open[ex.id]
          ? html`<${ExerciseEdit}
              key=${ex.id}
              exercise=${ex}
              index=${i}
              total=${exercises.length}
              written=${written[ex.id]}
              set=${(fn) => edit((p) => fn(p.exercises[i]))}
              onDone=${() => setOpen((o) => ({ ...o, [ex.id]: false }))}
              onMove=${(by) => move(i, by)}
              onRemove=${() => askRemove({ kind: "exercise", index: i, name: ex.name || "Exercise " + (i + 1), videos: videos.filter((v) => v.exercise_id === ex.id).length })}
            >
              ${vids}
            <//>`
          : html`<${ExerciseRead} key=${ex.id} exercise=${ex} index=${i} onEdit=${() => setOpen((o) => ({ ...o, [ex.id]: true }))}>${vids}<//>`;
      })}
    </ol>
    <${AddExercise} busy=${describing} error=${describeError} onWrite=${onWrite} onBlank=${onBlank} />
  </section>`;
}

// ---------------------------------------------------------------- what the patient reads

function PatientPreview({ plan, edit, patient }) {
  const view = plan.patient_view;
  const set = (fn) => edit((p) => fn(p.patient_view));
  return html`<section class="sheet pl-section">
    <div class="sheet-head"><h2>What the patient reads</h2></div>
    <div class="pl-preview-wrap">
      <div class="pl-preview" aria-label="Preview of the patient's page">
        <p class="pl-pv-hello">Hello ${firstName(patient.name) || "there"}</p>
        <div class="pl-pv-sheet stack">
          <${Para} className="pl-pv-headline" label="Headline" value=${view.headline} placeholder="One sentence that sums up the plan" onInput=${(v) => set((x) => (x.headline = v))} />
          <${Para}
            className="pl-pv-text"
            label="What is going on"
            value=${view.what_is_going_on}
            placeholder="In plain words, what is causing the problem"
            onInput=${(v) => set((x) => (x.what_is_going_on = v))}
          />
          <${Lines} title="What we are doing" label="Point" add="Add a point" items=${view.what_we_are_doing} onChange=${(v) => set((x) => (x.what_we_are_doing = v))} />
          <${Lines} title="What you do" label="Point" add="Add a point" items=${view.what_you_do} onChange=${(v) => set((x) => (x.what_you_do = v))} />
          <${Lines} title="Do" label="Advice" add="Add something to do" items=${view.dos} onChange=${(v) => set((x) => (x.dos = v))} />
          <${Lines} title="Don't" label="Advice" add="Add something to avoid" items=${view.donts} onChange=${(v) => set((x) => (x.donts = v))} />
        </div>
        <div class="pl-pv-sheet pl-pv-contact">
          <${Lines} title="Contact us if" label="Reason" add="Add a reason" items=${view.contact_us_if} onChange=${(v) => set((x) => (x.contact_us_if = v))} />
          <p class="small">The page always adds: in an emergency, call 000.</p>
        </div>
      </div>
      <div class="pl-preview-notes stack tight">
        <p>This is the wording on the patient's own page, in the same order. Their exercises, goals and phases are added from the sections above.</p>
        <p class="muted small">Write as you would speak to them: plain words, no abbreviations, nothing they have not already heard from you.</p>
        <p class="muted small">Clinical notes never appear on the patient's page.</p>
      </div>
    </div>
  </section>`;
}

// ---------------------------------------------------------------- status: saving, publishing, printing

function PhaseArc({ plan }) {
  const n = plan.phases.length;
  if (!n) return null;
  const at = plan.phases.findIndex((p) => p.id === plan.current_phase);
  const now = plan.phases[at];
  return html`<div class="pl-arc">
    <${Arc} value=${at + 1} max=${n} read=${at + 1 + " of " + n} label="phases" size=${132} />
    <p class="small">${now ? html`In <strong>${now.name || "phase " + (at + 1)}</strong>${now.weeks ? ", " + lowerFirst(weeksWords(now.weeks)) : ""}.` : "No current phase chosen yet."}</p>
  </div>`;
}

function Status({ id, plan, patient, pub, dirty, newer, busy, error, hasNotes, onSave, onPublish, onUnpublish, onPrint, onRewrite }) {
  const working = Boolean(busy);
  const state = !pub.published ? "off" : newer ? "stale" : "live";
  return html`<aside class="pl-side" aria-label="Plan status">
    <div class="sheet pl-status">
      <${PhaseArc} plan=${plan} />
      <div class="pl-pub" data-state=${state}>
        ${state === "live"
          ? html`<h2>The patient can see this plan</h2>
              <p class="small muted">Published ${stamp(pub.published_at)}. Later edits stay private until you publish again.</p>`
          : state === "stale"
            ? html`<h2>The patient sees an older version</h2>
                <p class="small"><span class="mark">Your changes since ${stamp(pub.published_at)} are not visible to the patient</span> until you publish again.</p>`
            : html`<h2>The patient cannot see a plan yet</h2>
                <p class="small muted">
                  ${pub.published_at ? "It was unpublished. It was last published " + stamp(pub.published_at) + "." : "Nothing reaches the patient until you publish."}
                </p>`}
        <div class="pl-status-actions">
          ${state !== "live"
            ? html`<button type="button" class="btn wide" disabled=${working} onClick=${onPublish}>
                ${busy === "publish" ? "Publishing" : state === "stale" ? "Publish changes" : "Publish plan"}
              </button>`
            : null}
          ${pub.published ? html`<button type="button" class="btn quiet wide" disabled=${working} onClick=${onUnpublish}>Unpublish plan</button>` : null}
        </div>
        <p class="small">
          ${!patient.share_token ? "This patient has no link yet. " : ""}
          <a href=${"#/patients/" + encodeURIComponent(id) + "?show=link"} onClick=${(e) => !e.defaultPrevented && seekPatientLink()}>
            ${!patient.share_token ? "Create the patient link" : "Patient link and sharing"}
          </a>
        </p>
      </div>
      <hr class="rule" />
      <div class="pl-save">
        <p class="pl-save-state" role="status">
          ${busy === "save" ? "Saving" : dirty ? html`<span class="pl-dot" aria-hidden="true"></span>Unsaved changes` : "All changes saved"}
        </p>
        <button type="button" class=${"btn wide" + (dirty ? "" : " quiet")} disabled=${working || !dirty} onClick=${onSave}>Save plan</button>
      </div>
      ${error ? html`<${Notice} kind="bad">${error}<//>` : null}
      <hr class="rule" />
      <div class="pl-status-actions">
        <button type="button" class="btn quiet wide" disabled=${working} onClick=${onPrint}>Print or save as PDF</button>
        <button type="button" class="btn quiet wide" disabled=${working || !hasNotes} onClick=${onRewrite}>Rewrite from the notes</button>
      </div>
      ${!hasNotes ? html`<p class="tiny muted">Rewriting needs at least one visit with a note.</p>` : null}
    </div>
  </aside>`;
}

// ---------------------------------------------------------------- print: clinical plan and patient handout

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function PrintSheet({ layout, plan, patient, pub }) {
  const who = auth.practitioner;
  const clinic = who?.clinic?.name || "";
  const view = plan.patient_view;
  const at = plan.phases.findIndex((p) => p.id === plan.current_phase);
  const age = ageFrom(patient.dob);
  const made = [clinic, who?.name, fmtDate(today())].filter(Boolean).join(", ");

  if (layout === "handout") {
    return html`<article class="pl-print pl-print-handout">
      <header class="pl-pr-head">
        <h1>Your physiotherapy plan</h1>
        <p>For ${firstName(patient.name)}${who?.name ? ", from " + who.name : ""}${clinic ? " at " + clinic : ""}. ${fmtDate(today())}.</p>
      </header>
      ${view.headline ? html`<p class="pl-pr-lead">${view.headline}</p>` : null}
      ${view.what_is_going_on ? html`<section><h2>What is going on</h2><p>${view.what_is_going_on}</p></section>` : null}
      ${view.what_we_are_doing.some(Boolean) ? html`<section><h2>What we are doing</h2><${Bullets} items=${view.what_we_are_doing} /></section>` : null}
      ${view.what_you_do.some(Boolean) ? html`<section><h2>What you do</h2><${Bullets} items=${view.what_you_do} /></section>` : null}
      ${plan.exercises.length
        ? html`<section>
            <h2>Your exercises</h2>
            ${plan.exercises.map(
              (ex, i) => html`<div class="pl-pr-ex" key=${ex.id}>
                <h3><span class="numeral">${i + 1}</span> ${ex.name}</h3>
                ${dosage(ex) ? html`<p class="pl-pr-dose">${dosage(ex)}</p>` : null}
                <${Bullets} numbered items=${ex.instructions} />
                ${ex.cautions ? html`<p><strong>Take care.</strong> ${ex.cautions}</p>` : null}
                <div class="pl-pr-ticks" aria-hidden="true">
                  <span>Tick each day you do it</span>
                  ${DAYS.map((d) => html`<span class="pl-pr-tick"><i></i>${d}</span>`)}
                </div>
              </div>`,
            )}
          </section>`
        : null}
      ${(view.dos || []).length || (view.donts || []).length
        ? html`<section class="pl-pr-advice">
            ${(view.dos || []).length ? html`<div><h2>Do</h2><${Bullets} items=${view.dos} /></div>` : null}
            ${(view.donts || []).length ? html`<div><h2>Don't</h2><${Bullets} items=${view.donts} /></div>` : null}
          </section>`
        : null}
      <section class="pl-pr-contact">
        <h2>Contact us if</h2>
        <${Bullets} items=${view.contact_us_if} />
        <p><strong>In an emergency, call 000.</strong></p>
      </section>
      <footer class="pl-pr-foot">
        This plan was prepared by your physiotherapist with help from AI and checked by them. It is not a substitute for contacting the clinic.
      </footer>
    </article>`;
  }

  return html`<article class="pl-print pl-print-clinical">
    <header class="pl-pr-head">
      <h1>Treatment plan</h1>
      <p>
        <strong>${patient.name}</strong>${patient.dob ? ", born " + fmtDate(patient.dob) + (age ? " (" + age + ")" : "") : ""}${patient.condition ? ". " + patient.condition : ""}
      </p>
      <p>${made}. ${pub.published ? "Published to the patient " + stamp(pub.published_at) + "." : "Not published to the patient."}</p>
    </header>
    <section class="pl-pr-pairs">
      <div><h2>Diagnosis</h2><p>${plan.diagnosis ? html`<${Marked} text=${plan.diagnosis} />` : "None stated"}</p></div>
      <div><h2>Visits</h2><p>${plan.frequency ? html`<${Marked} text=${plan.frequency} />` : "Not set"}</p></div>
    </section>
    ${plan.needs_review.length ? html`<section><h2>Still to check</h2><${Bullets} items=${plan.needs_review} /></section>` : null}
    ${plan.goals.length
      ? html`<section>
          <h2>Goals</h2>
          <table class="pl-pr-table">
            <thead><tr><th>Goal</th><th>Measured by</th><th>Target</th><th>Status</th></tr></thead>
            <tbody>
              ${plan.goals.map(
                (g) => html`<tr key=${g.id}>
                  <td><${Marked} text=${g.text} /></td>
                  <td><${Marked} text=${g.measure} /></td>
                  <td>${g.target_weeks != null ? plural(g.target_weeks, "week", "weeks") : ""}</td>
                  <td>${(STATUSES.find(([key]) => key === g.status) || [])[1]}</td>
                </tr>`,
              )}
            </tbody>
          </table>
        </section>`
      : null}
    ${plan.phases.length
      ? html`<section>
          <h2>Phases</h2>
          ${plan.phases.map(
            (ph, i) => html`<div class="pl-pr-phase" data-level=${bandLevel(i)} key=${ph.id}>
              <h3>
                <span class="numeral">${i + 1}</span> <${Marked} text=${ph.name} />${ph.weeks ? ", " + lowerFirst(weeksWords(ph.weeks)) : ""}${i === at ? html` <span class="pl-pr-now">current phase</span>` : null}
              </h3>
              ${ph.focus ? html`<p><${Marked} text=${ph.focus} /></p>` : null}
              <div class="pl-pr-pairs">
                <div><h4>Treatment</h4><${Bullets} items=${ph.treatments} empty="None listed" /></div>
                <div><h4>Move on when</h4><${Bullets} items=${ph.progress_when} empty="No criteria" /></div>
              </div>
            </div>`,
          )}
        </section>`
      : null}
    ${plan.exit_criteria.some(Boolean) ? html`<section><h2>Exit criteria</h2><${Bullets} items=${plan.exit_criteria} /></section>` : null}
    ${plan.exercises.length
      ? html`<section>
          <h2>Home exercise programme</h2>
          ${plan.exercises.map(
            (ex, i) => html`<div class="pl-pr-ex" key=${ex.id}>
              <h3><span class="numeral">${i + 1}</span> <${Marked} text=${ex.name} /></h3>
              ${dosage(ex) ? html`<p class="pl-pr-dose"><${Marked} text=${dosage(ex)} /></p>` : null}
              <${Bullets} numbered items=${ex.instructions} />
              ${ex.cautions ? html`<p><strong>Cautions.</strong> <${Marked} text=${ex.cautions} /></p>` : null}
            </div>`,
          )}
        </section>`
      : null}
    <section class="pl-pr-patient">
      <h2>What the patient reads</h2>
      ${view.headline ? html`<p><strong>${view.headline}</strong></p>` : null}
      ${view.what_is_going_on ? html`<p>${view.what_is_going_on}</p>` : null}
      <div class="pl-pr-pairs">
        <div><h4>What we are doing</h4><${Bullets} items=${view.what_we_are_doing} empty="Nothing written" /></div>
        <div><h4>What you do</h4><${Bullets} items=${view.what_you_do} empty="Nothing written" /></div>
      </div>
      ${(view.dos || []).length ? html`<h4>Do</h4><${Bullets} items=${view.dos} />` : null}
      ${(view.donts || []).length ? html`<h4>Don't</h4><${Bullets} items=${view.donts} />` : null}
      <h4>Contact us if</h4>
      <${Bullets} items=${view.contact_us_if} empty="Nothing written" />
    </section>
    <footer class="pl-pr-foot">Drafted with help from AI and checked by the treating physiotherapist. ${made}.</footer>
  </article>`;
}

// ---------------------------------------------------------------- before there is a plan

function useSeconds(running) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    setSeconds(0);
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return seconds;
}

function Writing() {
  const seconds = useSeconds(true);
  return html`<section class="sheet pl-writing" aria-live="polite">
    <h2>Writing the plan from the notes</h2>
    <${Busy}>This takes about 20 seconds. ${seconds >= 3 ? plural(seconds, "second", "seconds") + " so far." : ""}<//>
    <p class="muted small">You can read and change every part before the patient sees any of it.</p>
  </section>`;
}

function NoPlan({ id, patient, noted, error, onWrite, onBlank }) {
  const name = firstName(patient.name) || "this patient";
  return html`<section class="sheet pl-empty">
    <h2>${noted ? "No treatment plan yet" : "A plan starts with a visit"}</h2>
    ${noted
      ? html`<p>
            The plan is written from ${noted === 1 ? "the note of " + name + "'s visit" : "the notes of " + name + "'s " + noted + " visits"}: goals and how each is measured, phases from
            now to discharge, a home exercise programme, and a version in plain words for the patient.
          </p>
          <p class="muted">It takes about 20 seconds. Nothing reaches the patient until you have checked it and published it.</p>`
      : html`<p>There is no visit with a note for ${name} yet, so there is nothing to write the plan from. Record or dictate a session first, or start a blank plan and fill it in yourself.</p>`}
    ${error ? html`<${Notice} kind="bad">${error}<//>` : null}
    <div class="cluster pl-empty-actions">
      ${noted
        ? html`<button type="button" class="btn large" onClick=${onWrite}>Write the plan from the notes</button>`
        : html`<a class="btn large" href=${"#/sessions/new?patient=" + encodeURIComponent(id)}>Start session</a>`}
      <button type="button" class="btn quiet large" onClick=${onBlank}>Start a blank plan</button>
    </div>
  </section>`;
}

// ---------------------------------------------------------------- the screen

function Editor({ id, detail }) {
  const patient = detail.patient || {};
  const first = useMemo(() => {
    const server = detail.plan ? tidy(detail.plan) : null;
    const baseline = JSON.stringify(server);
    const kept = drafts.get(id);
    drafts.delete(id);
    if (kept && kept.baseline === baseline) return { plan: kept.plan, baseline, restored: true };
    return { plan: server, baseline, restored: false };
  }, []);

  const [plan, setPlan] = useState(first.plan);
  const [baseline, setBaseline] = useState(first.baseline);
  const [restored, setRestored] = useState(first.restored);
  const [pub, setPub] = useState({ published: Boolean(detail.published), published_at: detail.published_at || null });
  const [videos, setVideos] = useState(arr(detail.videos));
  const [savedAt, setSavedAt] = useState(() => (detail.plan_updated_at ? new Date(detail.plan_updated_at).getTime() : readSavedAt(id)));
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [ask, setAsk] = useState(null);
  const [open, setOpen] = useState({});
  const [written, setWritten] = useState({});
  const [describing, setDescribing] = useState("");
  const [describeError, setDescribeError] = useState("");
  const [videoState, setVideoState] = useState({});
  const [layout, setLayout] = useState("clinical");

  const dirty = useMemo(() => plan !== null && JSON.stringify(plan) !== baseline, [plan, baseline]);
  const savedIds = useMemo(() => new Set((JSON.parse(baseline)?.exercises || []).map((e) => e.id)), [baseline]);
  const noted = arr(detail.sessions).filter((s) => s.status === "drafted" || s.status === "signed").length;
  const publishedTime = pub.published_at ? new Date(pub.published_at).getTime() : 0;
  const newer = dirty || (publishedTime > 0 && savedAt > publishedTime);

  // Keep unsaved edits if the screen is left some other way than through the leave dialog.
  const live = useRef({});
  live.current = { plan, baseline, dirty };
  const discard = useRef(false);
  useEffect(
    () => () => {
      if (live.current.dirty && !discard.current) drafts.set(id, { plan: live.current.plan, baseline: live.current.baseline });
    },
    [],
  );

  useEffect(() => {
    if (!dirty) return;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    const onClick = (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target.closest ? e.target.closest("a[href]") : null;
      const href = link?.getAttribute("href") || "";
      if (!href.startsWith("#") || href === location.hash || link.target === "_blank") return;
      e.preventDefault();
      setAsk({ kind: "leave", to: href });
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);

  /** Open one of the dialogs. An error line left by an earlier action is cleared so it is not read as belonging to this one. */
  const openAsk = (what) => {
    setError("");
    setAsk(what);
  };

  const edit = (change) =>
    setPlan((current) => {
      const next = clone(current);
      change(next);
      return next;
    });

  const take = (answer) => {
    const server = answer?.plan ? tidy(answer.plan) : null;
    setPlan(server);
    setBaseline(JSON.stringify(server));
    setPub({ published: Boolean(answer?.published), published_at: answer?.published_at || null });
    if (answer?.plan_updated_at) setSavedAt(new Date(answer.plan_updated_at).getTime());
    setRestored(false);
  };

  const markSaved = () => {
    const at = Date.now();
    setSavedAt(at);
    writeSavedAt(id, at);
  };

  /** Run one server action with the busy word and the error line handled. Answers true when it worked. */
  const run = async (name, job) => {
    setBusy(name);
    setError("");
    try {
      await job();
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setBusy("");
    }
  };

  const sendPlan = async () => {
    const unnamed = plan.exercises.findIndex((e) => !e.name.trim());
    if (unnamed >= 0) {
      setOpen((o) => ({ ...o, [plan.exercises[unnamed].id]: true }));
      throw new Error("unnamed");
    }
    take(await api.savePlan(id, forSave(plan)));
    markSaved();
  };

  const guard = async (name, job) => {
    setBusy(name);
    setError("");
    try {
      await job();
      return true;
    } catch (err) {
      setError(err?.message === "unnamed" ? "Give every exercise a name before saving. The one without a name is open below." : errorMessage(err));
      return false;
    } finally {
      setBusy("");
    }
  };

  const save = async () => {
    if (await guard("save", sendPlan)) toast("Plan saved");
  };

  const write = (again = false) =>
    run("write", async () => {
      take(await api.generatePlan(id));
      markSaved();
      setOpen({});
      setWritten({});
      toast(again ? "Plan rewritten from the notes" : "Plan written from the notes");
    });

  const publish = async () => {
    const stale = pub.published;
    const ok = await guard("publish", async () => {
      if (dirty) await sendPlan();
      take(await api.publishPlan(id, true));
    });
    if (ok) toast(stale ? "Changes published" : "Plan published");
  };

  const unpublish = () =>
    run("unpublish", async () => {
      const answer = await api.publishPlan(id, false);
      // Keep any unsaved edits: unpublishing does not change the plan itself.
      setPub({ published: Boolean(answer?.published), published_at: answer?.published_at || null });
      setAsk(null);
      toast("Plan unpublished");
    });

  // Exercises
  const takenExerciseIds = () => [...plan.exercises.map((e) => e.id), ...videos.map((v) => v.exercise_id)];
  const addExercise = (exercise, { fromName = false } = {}) => {
    const fresh = nextId("e", takenExerciseIds());
    const made = tidyExercise({ ...exercise, id: fresh, video_id: null }, fresh);
    if (!made.instructions.length) made.instructions = [""];
    edit((p) => p.exercises.push(made));
    setOpen((o) => ({ ...o, [fresh]: true }));
    if (fromName) setWritten((w) => ({ ...w, [fresh]: true }));
    setTimeout(() => {
      const el = document.getElementById("pl-ex-" + fresh);
      if (!el) return;
      el.scrollIntoView({ block: "nearest" });
      if (!fromName) el.querySelector("input")?.focus();
    }, 60);
  };
  const writeExercise = async (name) => {
    setDescribing(name);
    setDescribeError("");
    try {
      const exercise = await api.describeExercise(id, name);
      addExercise({ ...exercise, name: str(exercise?.name).trim() || name }, { fromName: true });
      toast("Instructions written");
      return true;
    } catch (err) {
      setDescribeError(errorMessage(err));
      return false;
    } finally {
      setDescribing("");
    }
  };

  // Videos
  const setVideo = (exerciseId, value) => setVideoState((s) => ({ ...s, [exerciseId]: value }));
  const film = async (exercise, picked) => {
    const problem = videoProblem(picked);
    if (problem) return setVideo(exercise.id, { error: problem });
    const file = picked.type ? picked : new File([picked], picked.name, { type: fileType(picked) });
    try {
      // The server only takes a video for an exercise it knows, so a new exercise is saved first.
      if (!savedIds.has(exercise.id)) {
        setVideo(exercise.id, { busy: "Saving the plan first" });
        setError("");
        await sendPlan();
      }
      setVideo(exercise.id, { busy: "Uploading the video. Keep this page open." });
      const video = await api.addVideo(id, { exercise_id: exercise.id, title: exercise.name, file });
      if (video?.id && video.url) setVideos((all) => [...all, video]);
      else setVideos(arr((await api.patient(id)).videos));
      setVideo(exercise.id, null);
      toast("Video added");
    } catch (err) {
      setVideo(exercise.id, {
        error: err?.message === "unnamed" ? "Give every exercise a name first. The plan is saved before a video is added to a new exercise." : errorMessage(err),
      });
    }
  };
  const deleteVideo = () =>
    run("delete-video", async () => {
      const video = ask.video;
      await api.deleteVideo(video.id);
      setVideos((all) => all.filter((v) => v.id !== video.id));
      setAsk(null);
      toast("Video deleted");
    });

  const removeBlock = () => {
    const { kind, index } = ask;
    edit((p) => {
      if (kind === "phase") {
        const [gone] = p.phases.splice(index, 1);
        if (gone && gone.id === p.current_phase) p.current_phase = (p.phases[Math.min(index, p.phases.length - 1)] || {}).id || "";
      } else {
        p.exercises.splice(index, 1);
      }
    });
    setAsk(null);
    toast(kind === "phase" ? "Phase removed" : "Exercise removed");
  };

  const leave = (to) => {
    discard.current = true;
    setAsk(null);
    location.hash = to;
    if (to.includes("show=link")) seekPatientLink();
  };

  const print = () => {
    setAsk(null);
    // Let the chosen layout render before the print dialog opens.
    setTimeout(() => window.print(), 80);
  };

  const patientHref = "#/patients/" + encodeURIComponent(id);
  const age = ageFrom(patient.dob);
  const who = [patient.name, age].filter(Boolean).join(", ") + (patient.condition ? ". " + patient.condition : "");

  return html`<div class=${"page pl-page" + (dirty ? " is-dirty" : "")}>
    <div class="no-print">
      <a class="back" href=${patientHref}>${patient.name || "Patient"}</a>
      <div class="page-head">
        <div>
          <h1>Treatment plan</h1>
          <p class="muted">${who}</p>
        </div>
      </div>

      ${busy === "write"
        ? html`<${Writing} />`
        : plan === null
          ? html`<${NoPlan}
              id=${id}
              patient=${patient}
              noted=${noted}
              error=${error}
              onWrite=${() => write(false)}
              onBlank=${() => {
                setPlan(blankPlan());
                setError("");
              }}
            />`
          : html`<div class="pl-layout">
              <${Status}
                id=${id}
                plan=${plan}
                patient=${patient}
                pub=${pub}
                dirty=${dirty}
                newer=${newer}
                busy=${busy}
                error=${error}
                hasNotes=${noted > 0}
                onSave=${save}
                onPublish=${publish}
                onUnpublish=${() => openAsk({ kind: "unpublish" })}
                onPrint=${() => openAsk({ kind: "print" })}
                onRewrite=${() => openAsk({ kind: "rewrite" })}
              />
              <div class="pl-main">
                ${restored ? html`<${Notice} kind="warn">Your unsaved changes from before are still here. Save the plan to keep them.<//>` : null}
                <${CheckThese} plan=${plan} edit=${edit} />
                <${Basics} plan=${plan} edit=${edit} />
                <${Goals} plan=${plan} edit=${edit} />
                <${Phases} plan=${plan} edit=${edit} open=${open} setOpen=${setOpen} askRemove=${openAsk} />
                <section class="sheet pl-section">
                  <div class="sheet-head"><h2>Exit criteria</h2></div>
                  <${Lines}
                    label="Exit criterion"
                    hint="What must be true for the patient to be discharged."
                    add="Add an exit criterion"
                    items=${plan.exit_criteria}
                    onChange=${(v) => edit((p) => (p.exit_criteria = v))}
                  />
                </section>
                <${Exercises}
                  plan=${plan}
                  edit=${edit}
                  open=${open}
                  setOpen=${setOpen}
                  written=${written}
                  videos=${videos}
                  videoState=${videoState}
                  onFilm=${film}
                  onDeleteVideo=${(video) => openAsk({ kind: "video", video })}
                  askRemove=${openAsk}
                  describing=${describing}
                  describeError=${describeError}
                  onWrite=${writeExercise}
                  onBlank=${(name) => addExercise({ name })}
                />
                <${PatientPreview} plan=${plan} edit=${edit} patient=${patient} />
              </div>
            </div>`}

      ${plan !== null && busy !== "write" && (dirty || busy === "save")
        ? html`<div class="pl-savebar">
            <div class="pl-savebar-in">
              <span class="pl-save-state">${busy === "save" ? "Saving" : html`<span class="pl-dot" aria-hidden="true"></span>Unsaved changes`}</span>
              <button type="button" class="btn" disabled=${Boolean(busy)} onClick=${save}>Save plan</button>
            </div>
            ${error ? html`<p class="pl-savebar-error" role="alert">${error}</p>` : null}
          </div>`
        : null}
    </div>

    ${plan !== null ? html`<${PrintSheet} layout=${layout} plan=${plan} patient=${patient} pub=${pub} />` : null}

    <${Confirm}
      open=${ask?.kind === "rewrite"}
      title="Rewrite the plan from the notes?"
      confirmLabel=${"Rewrite plan"}
      busy=${busy === "write"}
      onCancel=${() => setAsk(null)}
      onConfirm=${() => {
        setAsk(null);
        write(true);
      }}
    >
      <p>This replaces the current plan, including ${dirty ? "your unsaved changes and " : ""}any edits you have made, with a new one written from the visit notes.</p>
      <p>Exercise videos are kept. The patient keeps seeing the published version until you publish again.</p>
    <//>

    <${Confirm} open=${ask?.kind === "unpublish"} title="Unpublish the plan?" confirmLabel="Unpublish plan" busy=${busy === "unpublish"} onCancel=${() => setAsk(null)} onConfirm=${unpublish}>
      <p>The patient's page will say the plan has not been shared yet. Their link keeps working, and nothing in the plan is deleted.</p>
      ${error && ask?.kind === "unpublish" ? html`<${Notice} kind="bad">${error}<//>` : null}
    <//>

    <${Confirm}
      open=${ask?.kind === "phase" || ask?.kind === "exercise"}
      title=${"Remove " + (ask?.name || "") + "?"}
      confirmLabel=${ask?.kind === "phase" ? "Remove phase" : "Remove exercise"}
      danger
      onCancel=${() => setAsk(null)}
      onConfirm=${removeBlock}
    >
      <p>${ask?.kind === "phase" ? "The phase and its treatment and criteria are taken out of the plan." : "The exercise and its instructions are taken out of the plan."} It is final once you save.</p>
      ${ask?.videos ? html`<p>Its ${ask.videos === 1 ? "video is" : ask.videos + " videos are"} not deleted. Delete ${ask.videos === 1 ? "it" : "them"} first if ${ask.videos === 1 ? "it is" : "they are"} no longer needed.</p>` : null}
    <//>

    <${Confirm} open=${ask?.kind === "video"} title="Delete this video?" confirmLabel="Delete video" danger busy=${busy === "delete-video"} onCancel=${() => setAsk(null)} onConfirm=${deleteVideo}>
      <p>The video is removed for you and for the patient. This cannot be undone.</p>
      ${error && ask?.kind === "video" ? html`<${Notice} kind="bad">${error}<//>` : null}
    <//>

    <${Dialog}
      open=${ask?.kind === "print"}
      title="Print the plan"
      onClose=${() => setAsk(null)}
      actions=${html`<button type="button" class="btn quiet" onClick=${() => setAsk(null)}>Cancel</button>
        <button type="button" class="btn" onClick=${print}>Print</button>`}
    >
      <div class="stack tight" role="radiogroup" aria-label="Layout">
        <label class="choice">
          <input type="radio" name="pl-layout" checked=${layout === "clinical"} onChange=${() => setLayout("clinical")} />
          <span><strong>Clinical plan</strong><br /><span class="muted small">Everything: diagnosis, goals, phases, exit criteria, exercises and the patient wording.</span></span>
        </label>
        <label class="choice">
          <input type="radio" name="pl-layout" checked=${layout === "handout"} onChange=${() => setLayout("handout")} />
          <span><strong>Patient handout</strong><br /><span class="muted small">What the patient reads, their exercises with instructions, and when to contact you.</span></span>
        </label>
      </div>
      <p class="small muted">Prints on A4. To save a PDF, choose "Save as PDF" as the printer.${dirty ? " Unsaved changes are included." : ""}</p>
    <//>

    <${Dialog}
      open=${ask?.kind === "leave"}
      title="Leave without saving?"
      onClose=${() => setAsk(null)}
      actions=${html`<button type="button" class="btn quiet" onClick=${() => setAsk(null)}>Stay here</button>
        <button type="button" class="btn danger" onClick=${() => leave(ask.to)}>Leave without saving</button>
        <button
          type="button"
          class="btn"
          disabled=${Boolean(busy)}
          onClick=${async () => {
            const to = ask.to;
            if (await guard("save", sendPlan)) {
              toast("Plan saved");
              leave(to);
            } else setAsk(null);
          }}
        >
          Save and leave
        </button>`}
    >
      <p>Your changes to the plan have not been saved.</p>
    <//>
  </div>`;
}

export default function Screen({ params }) {
  const id = params.id;
  const { data, error, loading, reload } = useAsync(() => api.patient(id), [id]);
  if (error) {
    return html`<div class="page narrow stack">
      <a class="back" href=${"#/patients/" + encodeURIComponent(id)}>Patient</a>
      <${Notice} kind="bad">${errorMessage(error)}<//>
      <div class="cluster">
        <button type="button" class="btn" onClick=${reload}>Try again</button>
        <button type="button" class="btn quiet" onClick=${() => navigate("/")}>Go to today</button>
      </div>
    </div>`;
  }
  // `loading` also covers moving from one patient's plan to another's, when the old answer is still held.
  if (loading || !data) return html`<div class="page"><${Busy}>Opening the plan<//></div>`;
  return html`<${Editor} key=${id} id=${id} detail=${data} />`;
}
