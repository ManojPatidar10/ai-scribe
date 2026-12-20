// The session note: read it, correct it line by line, tick off what needed checking,
// then sign. A signed note is locked. Also: copy, print, rewrite in another format,
// write a document from it, and read the transcript it came from.
import { html, useEffect, useLayoutEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import {
  AutoText,
  Busy,
  Confirm,
  copyText,
  Dialog,
  errorMessage,
  Field,
  fmtDate,
  fmtDuration,
  fmtTime,
  Marked,
  navigate,
  noteToText,
  Notice,
  STATUS_WORDS,
  toast,
  useAsync,
} from "/physio/js/ui.js";

// Same choices and wording as the dialog on the patient screen.
const DOC_TYPES = [
  ["referral_letter", "Referral letter", "To another practitioner or service."],
  ["imaging_request", "Imaging request", "Asks for imaging and gives the clinical reason."],
  ["gp_letter", "Letter to the GP", "Assessment, treatment so far and what happens next."],
  ["surgeon_letter", "Letter to the surgeon", "Progress to date and any questions for them."],
  ["progress_letter", "Progress update", "For the referrer: where things started and where they are now."],
  ["work_capacity_letter", "Work capacity letter", "For the employer: what the patient can do at work, without clinical detail."],
  ["insurer_report", "Report to an insurer", "Workers compensation or motor accident: treatment, function and what is proposed."],
  ["custom", "Something else", "You say what to write."],
];

const FLAG = "[?]";

function draftFrom(session) {
  return {
    sections: (session.note?.sections || []).map((s) => ({ key: s.key, heading: s.heading, lines: [...(s.lines || [])] })),
    review: (session.needs_review || []).map((text) => ({ text, done: false })),
    summary: session.visit_summary || "",
  };
}

/** What Save sends: empty lines dropped, ticked-off checks removed. */
function payloadFrom(draft, formatId) {
  return {
    note: {
      format_id: formatId,
      sections: draft.sections.map((s) => ({ key: s.key, heading: s.heading, lines: s.lines.map((l) => l.trim()).filter(Boolean) })),
    },
    needs_review: draft.review.filter((r) => !r.done && r.text.trim()).map((r) => r.text.trim()),
    visit_summary: draft.summary.trim(),
  };
}

function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "the patient";
}

function consentLine(session) {
  if (session.mode !== "live") return "Dictated by the practitioner after the session.";
  const c = session.consent;
  if (!c?.given) return "Recorded live.";
  return "Recorded live with the patient's consent, given " + (c.method === "written" ? "in writing" : "aloud") + (c.at ? " at " + fmtTime(c.at) : "") + ".";
}

export default function Screen({ params }) {
  // The app frame can briefly render the previous screen with the next route's params while
  // the next screen loads. Render nothing (and load nothing) unless the address is ours.
  if (!/^#\/sessions\/[^/?]+$/.test(location.hash.split("?")[0]) || !params?.id) return null;
  return html`<${SessionScreen} key=${params.id} id=${params.id} />`;
}

function SessionScreen({ id }) {
  const { data: session, error, loading, setData } = useAsync(() => api.session(id), [id]);

  if (loading && !session) {
    return html`<div class="page"><a class="back" href="#/">Today</a><${Busy}>Opening the session<//></div>`;
  }
  if (error || !session) {
    return html`<div class="page">
      <a class="back" href="#/">Today</a>
      <${Notice} kind="bad">${errorMessage(error)} <a href="#/">Go back to today's sessions</a>.<//>
    </div>`;
  }
  const hasNote = Boolean(session.note?.sections) && (session.status === "drafted" || session.status === "signed");
  return html`<div class="page se-note-page">
    <div class="no-print">
      <a class="back" href=${"#/patients/" + encodeURIComponent(session.patient?.id || "")}>${session.patient?.name || "Patient"}</a>
      <div class="page-head se-note-head">
        <div class="stack tight">
          <h1><a class="se-title-link" href=${"#/patients/" + encodeURIComponent(session.patient?.id || "")}>${session.patient?.name || "Patient"}</a></h1>
          <p class="cluster se-head-meta">
            <span>${fmtDate(session.session_date)}</span>
            <span class="muted">${session.format_name || session.format?.name}</span>
            <span class=${"tag" + (session.status === "signed" ? " solid" : "")}>${STATUS_WORDS[session.status] || session.status}</span>
          </p>
        </div>
      </div>
    </div>
    ${hasNote
      ? session.status === "signed"
        ? html`<${SignedNote} session=${session} />`
        : html`<${NoteEditor} id=${id} session=${session} onSession=${setData} />`
      : html`<${NoNote} id=${id} session=${session} onSession=${setData} />`}
  </div>`;
}

// ---------------------------------------------------------------- no note yet

function NoNote({ id, session, onSession }) {
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState("");
  const [askDelete, setAskDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const lines = (session.segments || []).filter((s) => s.text).length;

  async function write() {
    setWriting(true);
    setProblem("");
    try {
      onSession(await api.writeNote(id));
      toast("Note written");
    } catch (err) {
      setProblem(err?.code === "nothing_recorded" ? "Nothing was transcribed, so there is no note to write yet. Continue recording first." : errorMessage(err));
      setWriting(false);
    }
  }

  async function remove() {
    setDeleting(true);
    try {
      await api.deleteSession(id);
      toast("Session deleted");
      navigate("/patients/" + session.patient.id, { replace: true });
    } catch (err) {
      setProblem(errorMessage(err));
      setDeleting(false);
      setAskDelete(false);
    }
  }

  return html`<div class="se-note-layout">
    <div class="se-note-main stack">
      <section class="sheet stack">
        <div class="stack tight">
          <h2>No note yet</h2>
          <p class="muted">
            ${lines
              ? "This session has " + (lines === 1 ? "1 transcript line" : lines + " transcript lines") + " and no note. Write the note now, or continue recording first."
              : "Nothing has been recorded for this session yet."}
          </p>
        </div>
        ${problem ? html`<${Notice} kind="bad">${problem}<//>` : null}
        ${writing
          ? html`<${Busy}>Writing the note. This takes about 20 seconds.<//>`
          : html`<div class="cluster">
              ${lines ? html`<button type="button" class="btn" onClick=${write}>Write the note</button>` : null}
              <a class=${"btn" + (lines ? " quiet" : "")} href=${"#/sessions/" + encodeURIComponent(id) + "/record"}>
                ${lines ? "Continue recording" : session.mode === "live" ? "Start recording" : "Start dictating"}
              </a>
            </div>`}
      </section>
      <p><button type="button" class="btn plain se-danger-link" onClick=${() => setAskDelete(true)}>Delete session</button></p>
    </div>
    <div class="se-note-side">
      <${Transcript} session=${session} />
    </div>
    <${Confirm}
      open=${askDelete}
      title="Delete this session?"
      confirmLabel="Delete session"
      danger
      busy=${deleting}
      onCancel=${() => setAskDelete(false)}
      onConfirm=${remove}
    >
      <p>The transcript is removed for good. This cannot be undone.</p>
    <//>
  </div>`;
}

// ---------------------------------------------------------------- transcript

function Transcript({ session }) {
  const lines = (session.segments || []).filter((s) => s.text);
  // In the side column on a wide screen, bring the opened transcript to the top of that column.
  function onToggle(e) {
    const side = e.currentTarget.closest(".se-note-side");
    if (e.currentTarget.open && side && side.scrollHeight > side.clientHeight) side.scrollTop = e.currentTarget.offsetTop - 1;
  }
  return html`<details class="sheet se-transcript no-print" onToggle=${onToggle}>
    <summary>
      <span class="se-transcript-title">Transcript</span>
      <span class="muted small">${lines.length ? (lines.length === 1 ? "1 line" : lines.length + " lines") + (session.duration_seconds ? ", " + fmtDuration(session.duration_seconds) : "") : "Empty"}</span>
    </summary>
    <div class="se-transcript-body">
      <p class="muted small">${consentLine(session)} The audio itself was not kept, only this text.</p>
      ${lines.length
        ? html`<ol class="se-tr-lines se-tr-static">
            ${lines.map(
              (s) => html`<li key=${s.seq}>
                <span class="se-tr-time numeral">${fmtDuration((Number(s.start_ms) || 0) / 1000)}</span>
                <span>${s.text}</span>
              </li>`,
            )}
          </ol>`
        : html`<p class="muted">
            ${session.transcript_deleted_at
              ? "The transcript was deleted on " + fmtDate(session.transcript_deleted_at) + ", as your clinic's settings say. The signed note is kept."
              : "Nothing was transcribed."}
          </p>`}
    </div>
  </details>`;
}

// ---------------------------------------------------------------- print

function PrintSheet({ session, sections }) {
  const signed = session.status === "signed";
  const who = session.practitioner?.name || auth.practitioner?.name || "";
  return html`<div class="se-print">
    <div class="se-print-top">
      <div class="se-print-clinic">${auth.practitioner?.clinic?.name || ""}</div>
      <div>${signed ? "" : "Draft, not yet signed"}</div>
    </div>
    <h1>${session.patient?.name}</h1>
    <dl class="se-print-facts">
      <div><dt>Date of session</dt><dd>${fmtDate(session.session_date)}</dd></div>
      <div><dt>Practitioner</dt><dd>${who}</dd></div>
      <div><dt>Note</dt><dd>${session.format_name || session.format?.name}</dd></div>
    </dl>
    ${sections
      .filter((s) => s.lines.length)
      .map(
        (s) => html`<section class="se-print-section" key=${s.key}>
          <h2>${s.heading}</h2>
          <ul>
            ${s.lines.map((line, i) => html`<li key=${i}><${Marked} text=${line} /></li>`)}
          </ul>
        </section>`,
      )}
    <div class="se-print-sign">
      ${signed
        ? html`<p>Signed by ${who} on ${fmtDate(session.signed_at)} at ${fmtTime(session.signed_at)}.</p>`
        : html`<div class="se-print-line"><span>Signature</span></div>
            <div class="se-print-line"><span>${who || "Name"}</span></div>
            <div class="se-print-line se-print-date"><span>Date</span></div>`}
    </div>
  </div>`;
}

// ---------------------------------------------------------------- write a document

function DocumentDialog({ open, session, onClose }) {
  const [type, setType] = useState("referral_letter");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [missing, setMissing] = useState("");
  const custom = type === "custom";

  useEffect(() => {
    if (!open) return;
    setType("referral_letter");
    setInstructions("");
    setBusy(false);
    setFailure("");
    setMissing("");
  }, [open]);

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const text = instructions.trim();
    if (custom && !text) return setMissing("Say what the document should be, and who it is for.");
    setMissing("");
    setFailure("");
    setBusy(true);
    try {
      const details = { type, session_id: session.id };
      if (text) details.instructions = text;
      const made = await api.createDocument(session.patient.id, details);
      toast("Document written");
      navigate("/documents/" + encodeURIComponent(made.id));
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<${Dialog} open=${open} title="Write a document" onClose=${busy ? null : onClose}>
    <form class="stack" onSubmit=${submit} novalidate>
      <p class="small muted">Drafted from this session and ${firstName(session.patient?.name)}'s record. You check and edit it before it goes anywhere.</p>
      <fieldset class="se-set" disabled=${busy}>
        <legend class="se-label">What to write</legend>
        <div class="stack tight">
          ${DOC_TYPES.map(
            ([value, label, hint]) => html`<label class="choice" key=${value}>
              <input type="radio" name="se-doc-type" value=${value} checked=${type === value} onChange=${() => setType(value)} />
              <span><span class="se-choice-title">${label}</span><span class="small muted">${hint}</span></span>
            </label>`,
          )}
        </div>
      </fieldset>
      <${Field}
        label=${custom ? "What should it say?" : "Anything to include"}
        hint=${custom ? "For example: a return-to-work letter for the employer, light duties for two weeks." : "Optional. Who it is for, or a point to make."}
        error=${missing}
      >
        ${(fid) => html`<${AutoText} id=${fid} rows=${2} readOnly=${busy} value=${instructions} onInput=${setInstructions} />`}
      <//>
      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
      ${busy ? html`<${Busy}>Writing the document. This takes about 20 seconds.<//>` : null}
      <div class="dialog-actions">
        <button type="button" class="btn quiet" onClick=${onClose} disabled=${busy}>Cancel</button>
        <button type="submit" class="btn" disabled=${busy}>${busy ? "Writing" : "Write document"}</button>
      </div>
    </form>
  <//>`;
}

// ---------------------------------------------------------------- signed note

function SignedNote({ session }) {
  const [docOpen, setDocOpen] = useState(false);
  const sections = (session.note?.sections || []).map((s) => ({ ...s, lines: (s.lines || []).filter(Boolean) }));
  const who = session.practitioner?.name || "the practitioner";

  async function copy() {
    toast((await copyText(noteToText({ sections }))) ? "Note copied" : "The note could not be copied. Select the text and copy it by hand.");
  }

  return html`<div class="se-note-layout">
      <div class="se-note-side">
        <section class="sheet se-signed stack tight no-print">
          <h2>Signed and locked</h2>
          <p>Signed by ${who} on ${fmtDate(session.signed_at)} at ${fmtTime(session.signed_at)}. It can no longer be edited.</p>
          <div class="se-actions">
            <button type="button" class="btn" onClick=${copy}>Copy note</button>
            <button type="button" class="btn quiet" onClick=${() => window.print()}>Print</button>
            <button type="button" class="btn quiet" onClick=${() => setDocOpen(true)}>Write a document</button>
          </div>
        </section>
        <${Transcript} session=${session} />
      </div>
      <div class="se-note-main stack no-print">
        <article class="sheet se-paper">
          ${sections.map(
            (s) => html`<section class="se-sec" key=${s.key}>
              <h2 class="se-sec-head">${s.heading}</h2>
              ${s.lines.length
                ? html`<ul class="se-read">
                    ${s.lines.map((line, i) => html`<li key=${i}><${Marked} text=${line} /></li>`)}
                  </ul>`
                : html`<p class="muted se-none">Nothing recorded</p>`}
            </section>`,
          )}
        </article>
        ${session.visit_summary
          ? html`<section class="sheet stack tight">
              <h2>What the patient sees for this visit</h2>
              <p>${session.visit_summary}</p>
              <p class="muted small">Shown on the patient's timeline when their link is shared.</p>
            </section>`
          : null}
      </div>
    </div>
    <${PrintSheet} session=${session} sections=${sections} />
    <${DocumentDialog} open=${docOpen} session=${session} onClose=${() => setDocOpen(false)} />`;
}

// ---------------------------------------------------------------- the editor

function NoteEditor({ id, session, onSession }) {
  const formatId = session.note.format_id || session.format_id;
  const [draft, setDraft] = useState(() => draftFrom(session));
  const [saved, setSaved] = useState(() => JSON.stringify(payloadFrom(draftFrom(session), formatId)));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const [dialog, setDialog] = useState(""); // "" | sign | rewrite | document | delete
  const [working, setWorking] = useState(false);
  const [rewriteTo, setRewriteTo] = useState("");
  const [formats, setFormats] = useState(null);
  const root = useRef(null);
  const focusNext = useRef(null);
  const leaving = useRef({ dirty: false, payload: null, skip: false });

  const payload = payloadFrom(draft, formatId);
  const dirty = JSON.stringify(payload) !== saved;
  leaving.current.dirty = dirty;
  leaving.current.payload = payload;

  const flaggedLines = draft.sections.reduce((n, s) => n + s.lines.filter((l) => l.includes(FLAG)).length, 0);
  const openChecks = draft.review.filter((r) => !r.done).length;

  // Warn before the tab closes with unsaved work. Moving to another screen inside the
  // app cannot be stopped, so unsaved changes are saved on the way out instead.
  useEffect(() => {
    const warn = (e) => {
      if (leaving.current.dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      const state = leaving.current;
      if (state.dirty && !state.skip) {
        api.updateSession(id, state.payload).then(
          () => toast("Note saved"),
          () => toast("The last changes to the note were not saved"),
        );
      }
    };
  }, [id]);

  // Text areas size themselves when their text changes; re-fit them when the width does.
  useEffect(() => {
    const fit = () => {
      for (const el of root.current?.querySelectorAll("textarea") || []) {
        el.style.height = "auto";
        el.style.height = el.scrollHeight + 2 + "px";
      }
    };
    window.addEventListener("resize", fit);
    document.fonts?.ready?.then(fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  // After adding or removing a line, put the cursor where the practitioner expects it.
  // Done before the browser paints, so the next key press lands in the right line.
  useLayoutEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    focusNext.current = null;
    const el = root.current?.querySelector('[data-line="' + want.s + "-" + want.l + '"] textarea');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });

  function editSection(s, change) {
    setDraft((d) => ({ ...d, sections: d.sections.map((sec, i) => (i === s ? { ...sec, lines: change([...sec.lines]) } : sec)) }));
  }
  const setLine = (s, l, text) =>
    editSection(s, (lines) => {
      lines[l] = text.replace(/\n+/g, " ");
      return lines;
    });
  function addLine(s, after) {
    const at = after === undefined ? draft.sections[s].lines.length : after + 1;
    editSection(s, (lines) => {
      lines.splice(at, 0, "");
      return lines;
    });
    focusNext.current = { s, l: at };
  }
  function removeLine(s, l, { keepTyping = false } = {}) {
    const left = draft.sections[s].lines.length - 1;
    editSection(s, (lines) => {
      lines.splice(l, 1);
      return lines;
    });
    // From the keyboard, carry on in the line above. A tap on the cross must not open the phone keyboard.
    if (keepTyping && left > 0) focusNext.current = { s, l: Math.max(0, l - 1) };
  }
  const clearFlag = (s, l) =>
    editSection(s, (lines) => {
      lines[l] = lines[l].split(FLAG).join("").replace(/\s{2,}/g, " ").replace(/\s+([.,;:])/g, "$1").trim();
      return lines;
    });
  function onLineKey(e, s, l) {
    if (e.target.tagName !== "TEXTAREA" || e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (draft.sections[s].lines[l].trim()) addLine(s, l);
    } else if (e.key === "Backspace" && draft.sections[s].lines[l] === "") {
      e.preventDefault();
      removeLine(s, l, { keepTyping: true });
    }
  }

  async function save({ quiet = false } = {}) {
    if (saving) return false;
    const sending = payloadFrom(draft, formatId);
    setSaving(true);
    setProblem("");
    try {
      const next = await api.updateSession(id, sending);
      setSaved(JSON.stringify(sending));
      setSaving(false);
      onSession({ ...next, note: next.note || sending.note });
      if (!quiet) toast("Note saved");
      return true;
    } catch (err) {
      setProblem("The note was not saved. " + errorMessage(err));
      setSaving(false);
      return false;
    }
  }

  async function sign() {
    setWorking(true);
    setProblem("");
    try {
      if (dirty && !(await save({ quiet: true }))) {
        setWorking(false);
        setDialog("");
        return;
      }
      const next = await api.signSession(id);
      leaving.current.skip = true;
      toast("Note signed");
      onSession(next);
    } catch (err) {
      setProblem("The note was not signed. " + errorMessage(err));
      setWorking(false);
      setDialog("");
    }
  }

  async function openRewrite() {
    setRewriteTo("");
    setDialog("rewrite");
    if (formats) return;
    try {
      setFormats(await api.formats());
    } catch (err) {
      setFormats([]);
      setProblem(errorMessage(err));
      setDialog("");
    }
  }

  async function rewrite() {
    if (!rewriteTo) return;
    setWorking(true);
    setProblem("");
    try {
      const next = await api.writeNote(id, rewriteTo);
      const fresh = draftFrom(next);
      setDraft(fresh);
      setSaved(JSON.stringify(payloadFrom(fresh, next.note?.format_id || next.format_id)));
      onSession(next);
      toast("Note rewritten");
      setWorking(false);
      setDialog("");
    } catch (err) {
      setProblem("The note was not rewritten. " + errorMessage(err));
      setWorking(false);
      setDialog("");
    }
  }

  async function remove() {
    setWorking(true);
    try {
      await api.deleteSession(id);
      leaving.current.skip = true;
      toast("Session deleted");
      navigate("/patients/" + session.patient.id, { replace: true });
    } catch (err) {
      setProblem("The session was not deleted. " + errorMessage(err));
      setWorking(false);
      setDialog("");
    }
  }

  async function copy() {
    toast((await copyText(noteToText(payload.note))) ? "Note copied" : "The note could not be copied. Select the text and copy it by hand.");
  }

  async function openDocument() {
    if (dirty && !(await save({ quiet: true }))) return;
    setDialog("document");
  }

  const patientName = session.patient?.name || "the patient";

  return html`<div ref=${root}>
    <div class="se-note-layout no-print">
      <div class="se-note-side">
        ${draft.review.length
          ? html`<section class="sheet se-check" aria-labelledby="se-check-h">
              <div class="sheet-head">
                <h2 id="se-check-h"><span>Check these</span></h2>
                <span class="muted small" role="status">${openChecks ? openChecks + " left" : "All ticked off"}</span>
              </div>
              <p class="muted small">Find each <span class="mark">[?]</span> in the note, check it against what was said, then tick it off here.</p>
              <ul class="se-check-list">
                ${draft.review.map(
                  (item, i) => html`<li key=${i}>
                    <label class=${"se-check-item" + (item.done ? " se-check-done" : "")}>
                      <input
                        type="checkbox"
                        checked=${item.done}
                        onChange=${(e) => setDraft((d) => ({ ...d, review: d.review.map((r, j) => (j === i ? { ...r, done: e.target.checked } : r)) }))}
                      />
                      <span>${item.text}</span>
                    </label>
                  </li>`,
                )}
              </ul>
            </section>`
          : null}

        <section class="sheet stack tight" aria-label="Before you sign">
          <h2>Before you sign</h2>
          <p class="small">${consentLine(session)}</p>
          <p class="small">This note was drafted by AI from ${session.mode === "live" ? "the recording" : "your dictation"}. Read it through. A diagnosis is written only if you said it.</p>
          ${draft.review.length ? null : html`<p class="small"><span class="og-chip signed">Nothing flagged</span> No unclear words or numbers were found.</p>`}
        </section>

        <section class="sheet se-more" aria-label="Use this note">
          <div class="se-actions">
            <button type="button" class="btn quiet" onClick=${copy}>Copy note</button>
            <button type="button" class="btn quiet" onClick=${() => window.print()}>Print</button>
            <button type="button" class="btn quiet" onClick=${openDocument}>Write a document</button>
            <button type="button" class="btn quiet" onClick=${openRewrite}>Rewrite with another format</button>
          </div>
        </section>

        <${Transcript} session=${session} />
      </div>

      <div class="se-note-main stack">
        <article class="sheet se-paper" aria-label="Note">
          ${draft.sections.map(
            (sec, s) => html`<section class="se-sec" key=${sec.key}>
              <h2 class="se-sec-head">${sec.heading}</h2>
              <div class="se-sec-body">
                ${sec.lines.length
                  ? html`<ul class="se-lines">
                      ${sec.lines.map((line, l) => {
                        const flagged = line.includes(FLAG);
                        return html`<li class=${"se-line-row" + (flagged ? " se-line-flagged" : "")} data-line=${s + "-" + l} onKeyDown=${(e) => onLineKey(e, s, l)}>
                          <${AutoText} className="se-line" value=${line} label=${sec.heading + ", line " + (l + 1)} onInput=${(text) => setLine(s, l, text)} />
                          <button type="button" class="se-x" aria-label=${"Remove line " + (l + 1) + " from " + sec.heading} title="Remove line" onClick=${() => removeLine(s, l)}>
                            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
                          </button>
                          ${flagged
                            ? html`<div class="se-line-flag">
                                <span class="tag check">Check</span>
                                <button type="button" class="btn plain" onClick=${() => clearFlag(s, l)}>Mark as checked</button>
                              </div>`
                            : null}
                        </li>`;
                      })}
                    </ul>`
                  : html`<p class="muted se-none">Nothing recorded</p>`}
                <button type="button" class="btn plain se-add" onClick=${() => addLine(s)}>Add a line</button>
              </div>
            </section>`,
          )}
        </article>

        <section class="sheet stack tight">
          <label class="se-h2-label" for="se-visit-summary">What the patient sees for this visit</label>
          <${AutoText}
            id="se-visit-summary"
            className="textarea se-summary"
            rows=${2}
            value=${draft.summary}
            placeholder="One or two plain sentences about today's visit"
            onInput=${(text) => setDraft((d) => ({ ...d, summary: text }))}
          />
          <p class="muted small">This appears on ${firstName(patientName)}'s timeline after you sign, if their link is shared. Keep it free of clinical shorthand.</p>
        </section>

        <p class="se-last"><button type="button" class="btn plain se-danger-link" onClick=${() => setDialog("delete")}>Delete session</button></p>
      </div>
    </div>

    <div class="se-dock no-print">
      <div class="se-dock-in">
        <div class="se-dock-state" role="status">
          ${problem
            ? html`<span class="se-dock-bad">${problem}</span>`
            : saving
              ? "Saving"
              : dirty
                ? html`<span class="se-unsaved">Unsaved changes</span>`
                : html`<span class="muted">All changes saved</span>`}
        </div>
        <button type="button" class="btn quiet" onClick=${() => save()} disabled=${!dirty || saving}>Save</button>
        <button type="button" class="btn" onClick=${() => setDialog("sign")} disabled=${saving}>Sign note</button>
      </div>
    </div>

    <${PrintSheet} session=${session} sections=${payload.note.sections} />

    <${Confirm}
      open=${dialog === "sign"}
      title="Sign this note?"
      confirmLabel=${working ? "Signing" : "Sign note"}
      busy=${working}
      onCancel=${() => setDialog("")}
      onConfirm=${sign}
    >
      <p>Signing locks the note so it can no longer be edited, and adds today's findings to ${patientName}'s record.</p>
      ${openChecks || flaggedLines
        ? html`<${Notice} kind="warn">
            ${openChecks ? (openChecks === 1 ? "1 item is" : openChecks + " items are") + " still on the list to check. " : ""}
            ${flaggedLines ? (flaggedLines === 1 ? "1 line still carries" : flaggedLines + " lines still carry") + " a [?] mark. " : ""}
            You can sign anyway, or cancel and check them first.
          <//>`
        : null}
    <//>

    <${Dialog}
      open=${dialog === "rewrite"}
      title="Rewrite with another format"
      onClose=${working ? null : () => setDialog("")}
      actions=${working
        ? null
        : html`<button type="button" class="btn quiet" onClick=${() => setDialog("")}>Cancel</button>
            <button type="button" class="btn" onClick=${rewrite} disabled=${!rewriteTo}>Rewrite note</button>`}
    >
      ${working
        ? html`<${Busy}>Writing the note. This takes about 20 seconds.<//>`
        : !formats
          ? html`<${Busy}>Loading the note formats<//>`
          : html`<p>The note is written again from the transcript. This replaces the current text, including your corrections.</p>
              <fieldset class="se-set stack tight">
                <legend class="se-label">New format</legend>
                ${formats.map(
                  (f) => html`<label class="choice" key=${f.id}>
                    <input type="radio" name="se-rewrite" checked=${rewriteTo === f.id} onChange=${() => setRewriteTo(f.id)} />
                    <span>${f.name}${f.id === formatId ? html`<span class="muted small"> (the current format)</span>` : null}</span>
                  </label>`,
                )}
              </fieldset>`}
    <//>

    <${Confirm}
      open=${dialog === "delete"}
      title="Delete this session?"
      confirmLabel=${working ? "Deleting" : "Delete session"}
      danger
      busy=${working}
      onCancel=${() => setDialog("")}
      onConfirm=${remove}
    >
      <p>The note and its transcript are removed for good. This cannot be undone.</p>
    <//>

    <${DocumentDialog} open=${dialog === "document"} session=${session} onClose=${() => setDialog("")} />
  </div>`;
}
