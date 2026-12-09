import { html, useEffect, useRef, useState } from "../../vendor/preact-htm.js";
import { api, session } from "../api.js";
import { formatDuration } from "../lib/audio.js";
import { getLanguage, languageLabel, LANGUAGES } from "../lib/languages.js";
import { formatFull, formatLength, linesToList, noteToText, summaryToSpeech, summaryToText } from "../lib/format.js";
import { Back, Busy, Confirm, copyText, navigate, Notice, playAudioParts, scriptProps, Stamp, toast, Write } from "../ui.js";

const NOTE_FIELDS = [
  ["chief_complaint", "Chief complaint", "Not mentioned"],
  ["history_of_present_illness", "History of present illness", "Not mentioned"],
  ["past_history", "Past history", "Not mentioned"],
  ["medications_and_allergies", "Current medicines and allergies", "Not mentioned"],
  ["examination", "Examination", "Nothing stated aloud"],
  ["investigations_reviewed", "Investigations reviewed", "None discussed"],
  ["assessment", "Assessment", "Not stated"],
];

const EMPTY_MED = { name: "", dose: "", frequency: "", duration: "", instructions: "" };
const EMPTY_PATIENT_MED = { name: "", how_to_take: "", duration: "", purpose: "" };
const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

function ageSex(enc) {
  return [enc.patient_age, enc.patient_sex].filter(Boolean).join(", ");
}

// ---------------------------------------------------------------- doctor's note

function NoteTab({ enc, onSaved }) {
  const [note, setNote] = useState(() => clone(enc.clinician_note));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const final = enc.status === "finalised";

  useEffect(() => {
    setNote(clone(enc.clinician_note));
    setDirty(false);
  }, [enc.id, enc.updated_at]);

  const edit = (change) => {
    setNote((n) => {
      const next = clone(n);
      change(next);
      return next;
    });
    setDirty(true);
  };

  async function save(extra = {}) {
    setBusy(extra.status ?? "save");
    setError("");
    try {
      const patch = { ...extra };
      if (dirty) patch.clinician_note = note;
      const { encounter } = await api.updateEncounter(enc.id, patch);
      onSaved(encounter);
      setDirty(false);
      toast(extra.status === "finalised" ? "Marked as final" : extra.status === "summarised" ? "Reopened for editing" : "Saved");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  const plan = note.plan;
  const who = ageSex(enc);
  const text = () => noteToText(note, { patient: enc.patient_label, ageSex: who, when: formatFull(enc.created_at) });

  return html`
    ${note.needs_review?.length > 0 &&
    !final &&
    html`<${Notice} kind="check">
      <strong>Check these before you finalise</strong>
      <ul style="margin-top:0.25rem">
        ${note.needs_review.map((r, i) => html`<li key=${i}><span class="mark">${r}</span></li>`)}
      </ul>
    </${Notice}>`}

    <section class="sheet" style="margin-top:0.875rem">
      <div class="sheet-head">
        <div>
          <h2>Consultation note</h2>
          <div class="sheet-meta">
            <div>${[enc.patient_label, who].filter(Boolean).join(", ")}</div>
            <div>${formatFull(enc.created_at)}</div>
            ${enc.clinician_name && html`<div>${enc.clinician_name}</div>`}
          </div>
          <p style="margin-top:0.5rem">
            ${final
              ? html`<span class="draft-flag final">Final, checked by ${enc.clinician_name || "the doctor"}</span>`
              : html`<span class="draft-flag">AI draft, not yet checked</span>`}
          </p>
        </div>
        <${Stamp} at=${enc.consent_at} method=${enc.consent_method} />
      </div>

      ${NOTE_FIELDS.map(
        ([key, label, blank]) => html`<div class=${"note-section" + (note[key] ? "" : " blank")} key=${key}>
          <span class="note-label">${label}</span>
          <${Write} label=${label} value=${note[key]} placeholder=${blank} readOnly=${final} onInput=${(v) => edit((n) => { n[key] = v; })} />
        </div>`,
      )}

      <div class=${"note-section" + (plan.medications.length ? "" : " blank")}>
        <span class="note-label"><span class="rx" aria-hidden="true">℞</span> Medicines prescribed</span>
        ${!plan.medications.length && html`<p class="fineprint">None prescribed in this visit.</p>`}
        ${plan.medications.map(
          (m, i) => html`<div class="med" key=${i}>
            <div class="med-name">
              <span class="mini-label">Medicine</span>
              <${Write} label="Medicine name" value=${m.name} placeholder="Name" readOnly=${final} onInput=${(v) => edit((n) => { n.plan.medications[i].name = v; })} />
            </div>
            <div class="med-grid">
              ${[
                ["dose", "Dose", "Not stated"],
                ["frequency", "How often", "Not stated"],
                ["duration", "For how long", "Not stated"],
                ["instructions", "Instructions", "None"],
              ].map(
                ([field, label, blank]) => html`<div key=${field}>
                  <span class="mini-label">${label}</span>
                  <${Write} label=${label} value=${m[field]} placeholder=${blank} readOnly=${final} onInput=${(v) => edit((n) => { n.plan.medications[i][field] = v; })} />
                </div>`,
              )}
            </div>
            ${!final && html`<button class="btn-link danger no-print" type="button" onClick=${() => edit((n) => { n.plan.medications.splice(i, 1); })}>Remove this medicine</button>`}
          </div>`,
        )}
        ${!final && html`<button class="btn-link no-print" type="button" onClick=${() => edit((n) => { n.plan.medications.push({ ...EMPTY_MED }); })}>Add a medicine</button>`}
      </div>

      ${[
        ["investigations", "Investigations ordered", "None ordered"],
        ["advice", "Advice", "None recorded"],
      ].map(
        ([key, label, blank]) => html`<div class=${"note-section" + (plan[key].length ? "" : " blank")} key=${key}>
          <span class="note-label">${label}</span>
          <${Write} label=${label} rows="2" value=${plan[key].join("\n")} placeholder=${blank + ". One item per line."} readOnly=${final}
            onInput=${(v) => edit((n) => { n.plan[key] = v.split("\n"); })} />
        </div>`,
      )}

      ${[
        ["follow_up", "Follow-up", "No review visit planned"],
        ["referral", "Referral", "None"],
      ].map(
        ([key, label, blank]) => html`<div class=${"note-section" + (plan[key] ? "" : " blank")} key=${key}>
          <span class="note-label">${label}</span>
          <${Write} label=${label} value=${plan[key]} placeholder=${blank} readOnly=${final} onInput=${(v) => edit((n) => { n.plan[key] = v; })} />
        </div>`,
      )}

      <p class="disclaimer">
        ${final
          ? `Drafted by AI from a recording made with the patient's consent. Reviewed and finalised by ${enc.clinician_name || "the doctor"}.`
          : "Drafted by AI from a recording made with the patient's consent. It can contain mistakes: read every line against what was said before you rely on it."}
      </p>
    </section>

    ${error && html`<div style="margin-top:0.75rem"><${Notice} kind="error">${error}</${Notice}></div>`}

    <div class="actions">
      ${final
        ? html`<button class="btn" type="button" disabled=${Boolean(busy)} onClick=${() => save({ status: "summarised" })}>Reopen to edit</button>`
        : html`
            <button class="btn btn-primary" type="button" disabled=${Boolean(busy)} onClick=${() => save({ status: "finalised" })}>
              ${busy === "finalised" ? html`<${Busy}>Saving</${Busy}>` : "Mark as checked and final"}
            </button>
            <button class="btn" type="button" disabled=${!dirty || Boolean(busy)} onClick=${() => save()}>
              ${busy === "save" ? html`<${Busy}>Saving</${Busy}>` : dirty ? "Save changes" : "Saved"}
            </button>
          `}
      <button class="btn" type="button" onClick=${() => copyText(text())}>Copy as text</button>
      <button class="btn" type="button" onClick=${() => window.print()}>Print</button>
    </div>
  `;
}

// ---------------------------------------------------------------- patient summary

function Handout({ enc, local }) {
  const s = local.summary;
  const l = local.labels;
  const script = scriptProps(local.language);
  return html`<section class="sheet handout script" ...${script}>
    <div class="sheet-head">
      <div>
        <h2>${l.title}</h2>
        <div class="sheet-meta" lang="en" dir="ltr">
          <div>${enc.patient_label}</div>
          <div>${formatFull(enc.created_at)}${enc.clinician_name ? `, ${enc.clinician_name}` : ""}</div>
        </div>
      </div>
    </div>
    ${s.summary && html`<p class="lead">${s.summary}</p>`}
    ${s.medicines.length > 0 &&
    html`<h3>${l.medicines}</h3>
      ${s.medicines.map(
        (m, i) => html`<div class="handout-med" key=${i}>
          <div class="name" lang="en" dir="ltr">${i + 1}. ${m.name}</div>
          <dl>
            ${m.how_to_take && html`<dt>${l.how_to_take}</dt><dd>${m.how_to_take}</dd>`}
            ${m.duration && html`<dt>${l.duration}</dt><dd>${m.duration}</dd>`}
            ${m.purpose && html`<dt>${l.purpose}</dt><dd>${m.purpose}</dd>`}
          </dl>
        </div>`,
      )}`}
    ${[
      ["tests", ""],
      ["do", ""],
      ["avoid", ""],
      ["warning_signs", "alert"],
    ].map(
      ([key, cls]) =>
        s[key].length > 0 &&
        html`<h3 class=${cls} key=${key}>${l[key]}</h3>
          <ul class="plain">
            ${s[key].map((item, i) => html`<li key=${i}>${item}</li>`)}
          </ul>`,
    )}
    ${s.follow_up && html`<h3>${l.follow_up}</h3><p>${s.follow_up}</p>`}
    <p class="disclaimer">${l.disclaimer}</p>
  </section>`;
}

function PatientTab({ enc, onSaved }) {
  const local = enc.patient_summary_local;
  const [language, setLanguage] = useState(local?.language ?? enc.summary_language);
  const [english, setEnglish] = useState(() => clone(enc.patient_summary_en));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [audio, setAudio] = useState("idle");
  const stopAudio = useRef(null);

  useEffect(() => {
    setEnglish(clone(enc.patient_summary_en));
    setDirty(false);
  }, [enc.id, enc.updated_at]);

  useEffect(() => () => stopAudio.current?.(), []);

  const edit = (change) => {
    setEnglish((e) => {
      const next = clone(e);
      change(next);
      return next;
    });
    setDirty(true);
  };

  async function translate(target, useEdits) {
    stopAudio.current?.();
    setBusy("translate");
    setError("");
    try {
      const cleaned = useEdits
        ? { ...english, tests: linesToList(english.tests.join("\n")), do: linesToList(english.do.join("\n")), avoid: linesToList(english.avoid.join("\n")), warning_signs: linesToList(english.warning_signs.join("\n")) }
        : undefined;
      const { encounter } = await api.patientSummary(enc.id, target, cleaned);
      onSaved(encounter);
      setDirty(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function listen() {
    if (audio === "playing") return stopAudio.current?.();
    setAudio("loading");
    setError("");
    try {
      const { parts } = await api.tts(summaryToSpeech(local.summary, local.labels), local.language);
      setAudio("playing");
      stopAudio.current = playAudioParts(parts, () => {
        stopAudio.current = null;
        setAudio("idle");
      });
    } catch (err) {
      setAudio("idle");
      setError(err.message);
    }
  }

  const shareText = () => summaryToText(local.summary, local.labels) + "\n\n" + local.labels.disclaimer;

  async function share() {
    const text = shareText();
    if (navigator.share) {
      try {
        await navigator.share({ title: local.labels.title, text });
      } catch (_) {
        // The share sheet was closed; nothing to do.
      }
    } else {
      window.open("https://wa.me/?text=" + encodeURIComponent(text), "_blank", "noopener");
    }
  }

  const upToDate = local && local.language === language;
  const final = enc.status === "finalised";

  return html`
    <div class="field">
      <label class="label" for="summary-language">Summary language</label>
      <select
        id="summary-language"
        class="select"
        value=${language}
        disabled=${Boolean(busy)}
        onChange=${(e) => {
          setLanguage(e.target.value);
          translate(e.target.value, dirty);
        }}
      >
        ${LANGUAGES.map((l) => html`<option value=${l.code} key=${l.code}>${languageLabel(l.code)}</option>`)}
      </select>
    </div>

    <div class="stack-tight" style="margin-top:0.875rem">
      ${busy === "translate" && html`<p class="empty"><${Busy}>Writing the summary in ${languageLabel(language)}</${Busy}></p>`}
      ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
      ${!busy && !upToDate && html`<button class="btn btn-primary" type="button" onClick=${() => translate(language, dirty)}>Write the summary in ${languageLabel(language)}</button>`}
      ${!busy && upToDate && local.warnings?.length > 0 &&
      html`<${Notice} kind="check">
        <strong>Compare this translation with the English version before giving it to the patient</strong>
        <ul style="margin-top:0.25rem">
          ${local.warnings.map((w, i) => html`<li key=${i}>${w}</li>`)}
        </ul>
      </${Notice}>`}
    </div>

    ${!busy && upToDate && html`
      <div style="margin-top:0.875rem"><${Handout} enc=${enc} local=${local} /></div>
      <div class="actions">
        ${getLanguage(local.language)?.tts &&
        html`<button class="btn" type="button" onClick=${listen} disabled=${audio === "loading"}>
          ${audio === "loading" ? html`<${Busy}>Preparing audio</${Busy}>` : audio === "playing" ? "Stop reading" : "Read aloud"}
        </button>`}
        <button class="btn btn-primary" type="button" onClick=${share}>${navigator.share ? "Share" : "Send on WhatsApp"}</button>
        <button class="btn" type="button" onClick=${() => copyText(shareText())}>Copy as text</button>
        <button class="btn" type="button" onClick=${() => window.print()}>Print</button>
      </div>
    `}

    ${english && html`<details class="fold" style="margin-top:1.5rem">
      <summary>English version${local?.language !== "en-IN" ? " (the translation is made from this)" : ""}</summary>
      <div class="stack-tight">
        <div class="note-section">
          <span class="note-label">About the visit</span>
          <${Write} label="Summary" rows="2" value=${english.summary} readOnly=${final} onInput=${(v) => edit((e) => { e.summary = v; })} />
        </div>
        <div class="note-section">
          <span class="note-label">Medicines</span>
          ${english.medicines.map(
            (m, i) => html`<div class="med" key=${i}>
              <div class="med-name">
                <span class="mini-label">Medicine and strength</span>
                <${Write} label="Medicine name and strength" value=${m.name} placeholder="Name and strength" readOnly=${final} onInput=${(v) => edit((e) => { e.medicines[i].name = v; })} />
              </div>
              <div class="med-grid med-grid-3">
                ${[
                  ["how_to_take", "How to take"],
                  ["duration", "For how long"],
                  ["purpose", "What it is for"],
                ].map(
                  ([field, label]) => html`<div key=${field}>
                    <span class="mini-label">${label}</span>
                    <${Write} label=${label} value=${m[field]} placeholder="Not stated" readOnly=${final} onInput=${(v) => edit((e) => { e.medicines[i][field] = v; })} />
                  </div>`,
                )}
              </div>
              ${!final && html`<button class="btn-link danger" type="button" onClick=${() => edit((e) => { e.medicines.splice(i, 1); })}>Remove this medicine</button>`}
            </div>`,
          )}
          ${!final && html`<button class="btn-link" type="button" onClick=${() => edit((e) => { e.medicines.push({ ...EMPTY_PATIENT_MED }); })}>Add a medicine</button>`}
        </div>
        ${[
          ["tests", "Tests to get done"],
          ["do", "What to do"],
          ["avoid", "What to avoid"],
          ["warning_signs", "See the doctor at once if this happens"],
        ].map(
          ([key, label]) => html`<div class="note-section" key=${key}>
            <span class="note-label">${label}</span>
            <${Write} label=${label} rows="2" value=${english[key].join("\n")} placeholder="One item per line" readOnly=${final} onInput=${(v) => edit((e) => { e[key] = v.split("\n"); })} />
          </div>`,
        )}
        <div class="note-section">
          <span class="note-label">When to come back</span>
          <${Write} label="When to come back" value=${english.follow_up} placeholder="No review visit planned" readOnly=${final} onInput=${(v) => edit((e) => { e.follow_up = v; })} />
        </div>
        ${!final && html`<button class="btn" type="button" disabled=${!dirty || Boolean(busy)} onClick=${() => translate(language, true)}>
          ${language === "en-IN" ? "Save changes" : `Save and translate again into ${languageLabel(language)}`}
        </button>`}
        ${final && html`<p class="fineprint">This consultation is final. Reopen the doctor's note to edit.</p>`}
      </div>
    </details>`}
  `;
}

// ---------------------------------------------------------------- transcript

function TranscriptTab({ enc, segments, onRewrite }) {
  const script = scriptProps(enc.spoken_language === "unknown" ? enc.summary_language : enc.spoken_language);
  const text = segments.map((s) => s.text).filter(Boolean).join("\n");
  const final = enc.status === "finalised";
  return html`
    <p class="fineprint">
      Written by speech recognition from ${formatLength(enc.duration_seconds)} of audio. Speakers are not labelled, and the audio
      itself was not kept.
    </p>
    <section class="sheet sheet-ruled" style="margin-top:0.75rem">
      <div class="transcript full script" ...${script}>
        ${!text && html`<span class="pending">No speech was transcribed in this recording.</span>`}
        ${segments.map(
          (s) => s.text && html`<span key=${s.seq}><span class="time" lang="en" dir="ltr">${formatDuration(Number(s.start_seconds) || 0)}</span>${s.text}${"\n"}</span>`,
        )}
      </div>
    </section>
    <div class="actions">
      <button class="btn" type="button" onClick=${() => copyText(text)} disabled=${!text}>Copy as text</button>
      ${!final && html`<button class="btn" type="button" onClick=${() => navigate(`record/${enc.id}`)}>Continue recording</button>`}
      ${!final && enc.clinician_note && html`<button class="btn" type="button" onClick=${onRewrite} disabled=${!text}>Write the note again</button>`}
    </div>
  `;
}

// ---------------------------------------------------------------- the visit screen

export function Visit({ id, autoWrite }) {
  const [data, setData] = useState(null);
  const [tab, setTab] = useState("note");
  const [work, setWork] = useState(null); // null | "note" | "summary"
  const [error, setError] = useState("");
  const [notConsultation, setNotConsultation] = useState(false);
  const [ask, setAsk] = useState(""); // "" | "delete" | "rewrite"
  const [deleting, setDeleting] = useState(false);
  const started = useRef(false);

  const setEncounter = (encounter) => setData((d) => ({ ...d, encounter }));

  useEffect(() => {
    let alive = true;
    setData(null);
    api
      .getEncounter(id)
      .then((d) => {
        if (!alive) return;
        if (d.encounter.status === "consented") {
          navigate(`record/${id}`, { replace: true });
          return;
        }
        setData(d);
        if (!d.encounter.clinician_note) setTab("transcript");
        if (autoWrite && !d.encounter.clinician_note && !started.current) {
          started.current = true;
          write(d.encounter);
        }
      })
      .catch((err) => alive && setError(err.message));
    return () => {
      alive = false;
    };
  }, [id]);

  async function write(encounter) {
    setError("");
    setNotConsultation(false);
    setWork("note");
    try {
      const result = await api.summarise(id);
      setData((d) => ({ ...d, encounter: result.encounter }));
      setNotConsultation(!result.is_consultation);
      setTab("note");
      if (result.is_consultation) {
        setWork("summary");
        try {
          const local = await api.patientSummary(id, encounter.summary_language);
          setEncounter(local.encounter);
        } catch (err) {
          // The note is safe; the summary can be written again from the patient tab.
          setError(`The note is ready, but the patient summary could not be written. ${err.message}`);
        }
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setWork(null);
      if (autoWrite) navigate(`visit/${id}`, { replace: true });
    }
  }

  async function remove() {
    setDeleting(true);
    try {
      await api.deleteEncounter(id, "deleted_by_clinician");
      toast("Consultation deleted");
      navigate("", { replace: true });
    } catch (err) {
      setError(err.message);
      setDeleting(false);
      setAsk("");
    }
  }

  if (!data) {
    return html`<${Back} />${error ? html`<${Notice} kind="error">${error}</${Notice}>` : html`<p class="empty"><${Busy}>Opening the consultation</${Busy}></p>`}`;
  }

  const enc = data.encounter;
  const hasNote = Boolean(enc.clinician_note);
  const language = languageLabel(enc.summary_language);

  if (work) {
    return html`
      <div class="working" role="status">
        <h2>Writing the notes for ${enc.patient_label}</h2>
        <ul class="steps">
          <li class="done"><span class="tick">✓</span> Transcript finished</li>
          <li class=${work === "note" ? "now" : "done"}>
            <span class="tick">${work === "note" ? html`<span class="spinner"></span>` : "✓"}</span> Doctor's note in English
          </li>
          <li class=${work === "summary" ? "now" : ""}>
            <span class="tick">${work === "summary" ? html`<span class="spinner"></span>` : ""}</span> Patient summary in ${language}
          </li>
        </ul>
        <p class="fineprint">This usually takes less than a minute. Keep this screen open.</p>
      </div>
    `;
  }

  return html`
    <${Back} />
    <h1 class="page-title">${enc.patient_label}</h1>

    <div class="stack-tight">
      ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
      ${notConsultation &&
      html`<${Notice} kind="check">
        <strong>This recording does not sound like a consultation,</strong> so the note is empty. Check the transcript, or continue
        recording.
      </${Notice}>`}
      ${!hasNote &&
      html`<${Notice}>
        <strong>The note has not been written yet.</strong>
        <div class="btn-row" style="margin-top:0.625rem">
          <button class="btn btn-small btn-primary" type="button" onClick=${() => write(enc)} disabled=${!data.transcript}>Write the note</button>
          <button class="btn btn-small" type="button" onClick=${() => navigate(`record/${id}`)}>Continue recording</button>
        </div>
      </${Notice}>`}
    </div>

    <div class="tabs" role="tablist">
      ${hasNote && html`<button class="tab" role="tab" aria-selected=${tab === "note"} onClick=${() => setTab("note")}>Doctor's note</button>`}
      ${hasNote && html`<button class="tab" role="tab" aria-selected=${tab === "patient"} onClick=${() => setTab("patient")}>For the patient</button>`}
      <button class="tab" role="tab" aria-selected=${tab === "transcript"} onClick=${() => setTab("transcript")}>Transcript</button>
    </div>

    ${tab === "note" && hasNote && html`<${NoteTab} enc=${enc} onSaved=${setEncounter} />`}
    ${tab === "patient" && hasNote && html`<${PatientTab} enc=${enc} onSaved=${setEncounter} />`}
    ${tab === "transcript" && html`<${TranscriptTab} enc=${enc} segments=${data.segments ?? []} onRewrite=${() => setAsk("rewrite")} />`}

    <p class="no-print" style="margin-top:2.5rem">
      <button class="btn-link danger" type="button" onClick=${() => setAsk("delete")}>Delete this consultation</button>
    </p>

    <${Confirm}
      open=${ask === "delete"}
      title="Delete this consultation?"
      confirmLabel="Delete"
      danger
      busy=${deleting}
      onCancel=${() => setAsk("")}
      onConfirm=${remove}
    >
      <p>The transcript, the note and the patient summary for ${enc.patient_label} are deleted and cannot be brought back.</p>
    </${Confirm}>

    <${Confirm}
      open=${ask === "rewrite"}
      title="Write the note again?"
      confirmLabel="Write it again"
      onCancel=${() => setAsk("")}
      onConfirm=${() => {
        setAsk("");
        write(enc);
      }}
    >
      <p>A new note and patient summary are written from the transcript. Any edits you made to the current ones are replaced.</p>
    </${Confirm}>
  `;
}
