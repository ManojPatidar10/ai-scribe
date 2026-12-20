// A document drafted from the record (referral letter, imaging request, letter to a
// surgeon or GP): edit it on a sheet of paper, then copy or print it.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { AutoText, Busy, Confirm, copyText, errorMessage, fmtDate, navigate, Notice, toast, useAsync } from "/physio/js/ui.js";

const TYPE_WORDS = {
  referral_letter: "Referral letter",
  imaging_request: "Imaging request",
  gp_letter: "Letter to the GP",
  surgeon_letter: "Letter to the surgeon",
  progress_letter: "Progress update",
  work_capacity_letter: "Work capacity letter",
  insurer_report: "Report to an insurer",
  custom: "Document",
};

export default function Screen({ params }) {
  // The app frame can briefly render the previous screen with the next route's params while
  // the next screen loads. Render nothing (and load nothing) unless the address is ours.
  if (!/^#\/documents\/[^/?]+$/.test(location.hash.split("?")[0]) || !params?.id) return null;
  return html`<${DocumentScreen} key=${params.id} id=${params.id} />`;
}

function DocumentScreen({ id }) {
  const { data: doc, error, loading } = useAsync(() => api.document(id), [id]);
  if (loading && !doc) return html`<div class="page"><${Back} /><${Busy}>Opening the document<//></div>`;
  if (error || !doc) {
    return html`<div class="page">
      <${Back} />
      <${Notice} kind="bad">${errorMessage(error)} <a href="#/">Go back to today's sessions</a>.<//>
    </div>`;
  }
  return html`<${Editor} id=${id} doc=${doc} />`;
}

/** Back to the patient when we know who it is, otherwise to wherever the practitioner came from. */
function Back({ patientId }) {
  if (patientId) return html`<a class="back" href=${"#/patients/" + encodeURIComponent(patientId)}>Back to the patient</a>`;
  return html`<a
    class="back"
    href="#/"
    onClick=${(e) => {
      if (history.length > 1) {
        e.preventDefault();
        history.back();
      }
    }}
    >Back</a
  >`;
}

function Editor({ id, doc }) {
  const [title, setTitle] = useState(doc.title || "");
  const [body, setBody] = useState(doc.body || "");
  const [saved, setSaved] = useState({ title: doc.title || "", body: doc.body || "" });
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const [askDelete, setAskDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const root = useRef(null);
  const leaving = useRef({ dirty: false, changes: null, skip: false });

  const dirty = title !== saved.title || body !== saved.body;
  leaving.current.dirty = dirty;
  leaving.current.changes = { title: title.trim(), body };

  // Warn before the tab closes with unsaved work; save on the way to another screen.
  useEffect(() => {
    const warn = (e) => {
      if (leaving.current.dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const fit = () => {
      for (const el of root.current?.querySelectorAll("textarea") || []) {
        el.style.height = "auto";
        el.style.height = el.scrollHeight + 2 + "px";
      }
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("resize", fit);
    document.fonts?.ready?.then(fit);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("resize", fit);
      const state = leaving.current;
      if (state.dirty && !state.skip) {
        api.updateDocument(id, state.changes).then(
          () => toast("Document saved"),
          () => toast("The last changes to the document were not saved"),
        );
      }
    };
  }, [id]);

  async function save() {
    if (saving) return;
    const sending = { title: title.trim() || saved.title, body };
    setSaving(true);
    setProblem("");
    try {
      await api.updateDocument(id, sending);
      setSaved(sending);
      if (title !== sending.title) setTitle(sending.title);
      toast("Document saved");
    } catch (err) {
      setProblem("The document was not saved. " + errorMessage(err));
    }
    setSaving(false);
  }

  async function copy() {
    toast((await copyText(body)) ? "Document copied" : "The document could not be copied. Select the text and copy it by hand.");
  }

  async function remove() {
    setDeleting(true);
    try {
      await api.deleteDocument(id);
      leaving.current.skip = true;
      toast("Document deleted");
      if (doc.patient_id) navigate("/patients/" + doc.patient_id, { replace: true });
      else if (history.length > 1) history.back();
      else navigate("/", { replace: true });
    } catch (err) {
      setProblem("The document was not deleted. " + errorMessage(err));
      setDeleting(false);
      setAskDelete(false);
    }
  }

  return html`<div class="page se-doc-page" ref=${root}>
    <div class="no-print">
      <${Back} patientId=${doc.patient_id} />
      <h1 class="sr-only">${TYPE_WORDS[doc.type] || "Document"}</h1>
      <div class="se-doc-layout">
        <article class="sheet se-doc-paper">
          <${AutoText} className="se-doc-title" label="Document title" value=${title} onInput=${(text) => setTitle(text.replace(/\n+/g, " "))} />
          <${AutoText} className="se-doc-body" rows=${12} label="Document text" value=${body} onInput=${setBody} />
        </article>

        <aside class="se-doc-side">
          <p class="cluster se-head-meta">
            <span class="tag">${TYPE_WORDS[doc.type] || "Document"}</span>
            ${doc.created_at ? html`<span class="muted">Written ${fmtDate(doc.created_at)}</span>` : null}
          </p>
          <p class="muted small">Drafted from the record. Read it through before it goes anywhere: names, dates and findings are yours to confirm.</p>
          <button type="button" class="btn plain se-danger-link" onClick=${() => setAskDelete(true)}>Delete document</button>
        </aside>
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
        <button type="button" class="btn quiet" onClick=${copy}>Copy</button>
        <button type="button" class="btn quiet" onClick=${() => window.print()}>Print</button>
        <button type="button" class="btn" onClick=${save} disabled=${!dirty || saving}>Save</button>
      </div>
    </div>

    <div class="se-print se-print-letter">
      <div class="se-print-top"><div class="se-print-clinic">${auth.practitioner?.clinic?.name || ""}</div></div>
      <h1>${title}</h1>
      <div class="se-print-body">${body}</div>
    </div>

    <${Confirm}
      open=${askDelete}
      title="Delete this document?"
      confirmLabel=${deleting ? "Deleting" : "Delete document"}
      danger
      busy=${deleting}
      onCancel=${() => setAskDelete(false)}
      onConfirm=${remove}
    >
      <p>The document is removed for good. The patient's notes and plan are not affected.</p>
    <//>
  </div>`;
}
