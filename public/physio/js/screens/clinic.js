// Clinic: the team, the join code, note formats and your own profile.
import { html, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { AutoText, Busy, Confirm, copyText, Dialog, errorMessage, Field, Notice, toast, useAsync } from "/physio/js/ui.js";

const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const ROLE_WORDS = { owner: "Owner", member: "Member" };

// ---------------------------------------------------------------- clinic name

function RenameClinic({ open, clinic, onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  // The form is mounted only while the dialog is open, so it starts from the current name every time.
  return html`<${Dialog} open=${open} title="Rename the clinic" onClose=${busy ? null : onClose}>
    <${RenameForm} clinic=${clinic} busy=${busy} setBusy=${setBusy} onClose=${onClose} onSaved=${onSaved} />
  <//>`;
}

function RenameForm({ clinic, busy, setBusy, onClose, onSaved }) {
  const [name, setName] = useState(clinic.name || "");
  const [problem, setProblem] = useState("");

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const next = name.trim();
    if (!next) return setProblem("Enter a name for the clinic.");
    if (next === clinic.name) return onClose();
    setBusy(true);
    setProblem("");
    try {
      const data = await api.renameClinic(next);
      setBusy(false);
      toast("Clinic renamed");
      onSaved(data?.clinic?.name || next);
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<form class="stack cl-form" onSubmit=${submit} novalidate>
    <${Field} label="Clinic name" hint="Shown to patients on their link and at the top of letters." error=${problem}>
      ${(id) => html`<input id=${id} class="input" name="clinic_name" autocomplete="organization" value=${name} onInput=${(e) => setName(e.target.value)} />`}
    <//>
    <div class="dialog-actions">
      <button type="button" class="btn quiet" onClick=${onClose} disabled=${busy}>Cancel</button>
      <button type="submit" class="btn" disabled=${busy}>${busy ? "Renaming" : "Rename clinic"}</button>
    </div>
  </form>`;
}

// ---------------------------------------------------------------- team and join code

function Team({ members, me }) {
  return html`<section class="sheet flush" aria-label="Team">
    <div class="cl-flush-head">
      <h2>Team</h2>
      <span class="small muted">${plural(members.length, "person", "people")}</span>
    </div>
    <ul class="rows cl-rows">
      ${members.map(
        (m) => html`<li key=${m.id} class="cl-person">
          <div class="row-main">
            <div class="row-title">${m.name || m.email}${m.id === me?.id ? html` <span class="cl-you">(you)</span>` : null}</div>
            <div class="row-sub">${m.email}</div>
          </div>
          <span class=${"tag" + (m.role === "owner" ? " solid" : "")}>${ROLE_WORDS[m.role] || m.role}</span>
        </li>`,
      )}
    </ul>
    ${members.length === 1
      ? html`<p class="cl-flush-foot small muted">It is just you so far. Colleagues join with the clinic's join code when they create their account.</p>`
      : null}
  </section>`;
}

function JoinCode({ clinic, owner, ownerName, onCode }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  if (!owner) {
    return html`<section class="sheet stack" aria-label="Join code">
      <div class="sheet-head cl-head-flat"><h2>Join code</h2></div>
      <p class="small">
        ${ownerName ? html`<strong>${ownerName}</strong> owns this clinic and holds the join code.` : "The clinic owner holds the join code."}${" "}
        Ask them for it when a colleague needs to join.
      </p>
    </section>`;
  }

  async function renew() {
    setBusy(true);
    setFailure("");
    try {
      const data = await api.newJoinCode();
      onCode(data.join_code);
      toast("New code made");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  async function copy() {
    const ok = await copyText(clinic.join_code);
    toast(ok ? "Code copied" : "Copying is blocked here. Select the code and copy it by hand.");
  }

  return html`<section class="sheet stack" aria-label="Join code">
    <div class="sheet-head cl-head-flat"><h2>Join code</h2></div>
    <p class="small muted">
      A colleague enters this code when they create their account. It adds them to ${clinic.name} with access to every patient, so share it only
      with people who work here.
    </p>
    ${clinic.join_code
      ? html`<p class="cl-code" aria-label="Join code">${clinic.join_code}</p>`
      : html`<p class="small">There is no join code at the moment. Make one to let a colleague join.</p>`}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <div class="cluster">
      ${clinic.join_code ? html`<button type="button" class="btn" onClick=${copy}>Copy code</button>` : null}
      <button type="button" class="btn quiet" onClick=${() => (clinic.join_code ? setAsking(true) : renew())} disabled=${busy}>Make a new code</button>
    </div>
    <${Confirm}
      open=${asking}
      title="Make a new join code?"
      confirmLabel=${busy ? "Making a new code" : "Make a new code"}
      busy=${busy}
      onConfirm=${renew}
      onCancel=${() => setAsking(false)}
    >
      <p>The current code stops working straight away. Anyone you gave it to who has not joined yet will need the new one.</p>
      <p class="small muted">People already in the clinic are not affected.</p>
    <//>
  </section>`;
}

// ---------------------------------------------------------------- note formats

let sectionUid = 0;
const blankSection = () => ({ uid: ++sectionUid, key: "", heading: "", guidance: "" });

/** A stable key for a new section, made from its heading and unique within the format. */
function keyFor(heading, taken) {
  const base =
    heading
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "section";
  let key = base;
  for (let n = 2; taken.has(key); n++) key = base + "_" + n;
  taken.add(key);
  return key;
}

function FormatEditor({ start, onCancel, onSaved }) {
  const [name, setName] = useState(start.name);
  const [sections, setSections] = useState(() =>
    (start.sections?.length ? start.sections : [{}]).map((s) => ({ uid: ++sectionUid, key: s.key || "", heading: s.heading || "", guidance: s.guidance || "" })),
  );
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  const change = (uid, changes) => setSections((all) => all.map((s) => (s.uid === uid ? { ...s, ...changes } : s)));

  function move(index, by) {
    const to = index + by;
    if (to < 0 || to >= sections.length) return;
    const uid = sections[index].uid;
    setSections((all) => {
      const next = [...all];
      [next[index], next[to]] = [next[to], next[index]];
      return next;
    });
    // Keep the keyboard on the section that moved.
    requestAnimationFrame(() => {
      const wanted = document.getElementById("cl-move-" + uid + (by < 0 ? "-up" : "-down"));
      const other = document.getElementById("cl-move-" + uid + (by < 0 ? "-down" : "-up"));
      (wanted && !wanted.disabled ? wanted : other)?.focus();
    });
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const found = {};
    if (!name.trim()) found.name = "Give the format a name, such as Pelvic health assessment.";
    const kept = sections.filter((s) => s.heading.trim() || s.guidance.trim());
    if (!kept.length) found.sections = "Add at least one section with a heading.";
    kept.forEach((s) => {
      if (!s.heading.trim()) found["s" + s.uid] = "Give this section a heading, or remove it.";
    });
    setErrors(found);
    setFailure("");
    if (Object.keys(found).length) return;

    const taken = new Set(kept.map((s) => s.key).filter(Boolean));
    const body = {
      name: name.trim(),
      sections: kept.map((s) => ({ key: s.key || keyFor(s.heading, taken), heading: s.heading.trim(), guidance: s.guidance.trim() })),
    };
    setBusy(true);
    try {
      const saved = start.id ? await api.updateFormat(start.id, body) : await api.createFormat(body);
      toast("Format saved");
      onSaved(saved);
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
  }

  return html`<form class="cl-editor stack" onSubmit=${submit} novalidate>
    <h3 class="cl-editor-title">${start.id ? "Edit format" : "New format"}</h3>
    <${Field} label="Format name" error=${errors.name}>
      ${(id) => html`<input id=${id} class="input" name="format_name" autocomplete="off" value=${name} onInput=${(e) => setName(e.target.value)} />`}
    <//>
    <fieldset class="cl-fieldset">
      <legend>Sections, in the order they appear in the note</legend>
      <p class="small muted cl-sections-lede">For each one, say what the scribe should write under the heading and what to leave out.</p>
      <ol class="cl-sections">
        ${sections.map(
          (s, i) => html`<li class="cl-section-edit" key=${s.uid}>
            <span class="cl-section-n numeral" aria-hidden="true">${i + 1}</span>
            <div class="stack tight cl-section-fields">
              <${Field} label=${"Heading of section " + (i + 1)} error=${errors["s" + s.uid]}>
                ${(id) =>
                  html`<input id=${id} class="input" autocomplete="off" placeholder="Objective" value=${s.heading} onInput=${(e) => change(s.uid, { heading: e.target.value })} />`}
              <//>
              <${Field} label="What goes under it">
                ${(id) =>
                  html`<${AutoText}
                    id=${id}
                    rows=${2}
                    placeholder="Range of motion with degrees, strength, special tests. Only what was measured."
                    value=${s.guidance}
                    onInput=${(value) => change(s.uid, { guidance: value })}
                  />`}
              <//>
              <div class="cl-section-tools">
                <button type="button" class="btn quiet" id=${"cl-move-" + s.uid + "-up"} disabled=${i === 0} onClick=${() => move(i, -1)}>
                  Move up<span class="sr-only"> section ${i + 1}</span>
                </button>
                <button type="button" class="btn quiet" id=${"cl-move-" + s.uid + "-down"} disabled=${i === sections.length - 1} onClick=${() => move(i, 1)}>
                  Move down<span class="sr-only"> section ${i + 1}</span>
                </button>
                <button type="button" class="btn plain" disabled=${sections.length === 1} onClick=${() => setSections((all) => all.filter((x) => x.uid !== s.uid))}>
                  Remove<span class="sr-only"> section ${i + 1}</span>
                </button>
              </div>
            </div>
          </li>`,
        )}
      </ol>
      ${errors.sections ? html`<p class="cl-error" role="alert">${errors.sections}</p>` : null}
      <div><button type="button" class="btn quiet" onClick=${() => setSections((all) => [...all, blankSection()])}>Add a section</button></div>
    </fieldset>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <div class="cluster">
      <button type="submit" class="btn" disabled=${busy}>${busy ? "Saving" : "Save format"}</button>
      <button type="button" class="btn quiet" disabled=${busy} onClick=${onCancel}>Cancel</button>
    </div>
  </form>`;
}

function FormatRow({ format, onEdit, onCopy, onDelete }) {
  const sections = format.sections || [];
  return html`<li>
    <details class="cl-format">
      <summary>
        <span class="row-main">
          <span class="row-title">${format.name}</span>
          <span class="row-sub">${plural(sections.length, "section")}</span>
        </span>
      </summary>
      <div class="cl-format-body">
        <ol class="cl-format-sections">
          ${sections.map(
            (s, i) => html`<li key=${s.key || i}>
              <span class="cl-section-n numeral" aria-hidden="true">${i + 1}</span>
              <div>
                <div class="cl-section-heading">${s.heading}</div>
                ${s.guidance ? html`<div class="small muted">${s.guidance}</div>` : null}
              </div>
            </li>`,
          )}
        </ol>
        <div class="cluster">
          ${format.builtin
            ? html`<button type="button" class="btn quiet" onClick=${onCopy}>Copy to make your own</button>`
            : html`<button type="button" class="btn quiet" onClick=${onEdit}>Edit format</button>
                <button type="button" class="btn plain cl-danger-text" onClick=${onDelete}>Delete format</button>`}
        </div>
      </div>
    </details>
  </li>`;
}

function Formats() {
  const { data, error, loading, reload, setData } = useAsync(() => api.formats(), []);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  const formats = data || [];
  const builtin = formats.filter((f) => f.builtin);
  const own = formats.filter((f) => !f.builtin);

  function saved(format) {
    setData((all) => {
      const list = all || [];
      return list.some((f) => f.id === format.id) ? list.map((f) => (f.id === format.id ? format : f)) : [...list, format];
    });
    setEditing(null);
  }

  async function remove() {
    setBusy(true);
    setFailure("");
    try {
      await api.deleteFormat(deleting.id);
      setData((all) => (all || []).filter((f) => f.id !== deleting.id));
      toast("Format deleted");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
      setDeleting(null);
    }
  }

  const startNew = () => setEditing({ id: null, name: "", sections: [] });

  return html`<section class="sheet flush" aria-label="Note formats">
    <div class="cl-flush-head">
      <h2>Note formats</h2>
      ${!editing && data ? html`<button type="button" class="btn quiet" onClick=${startNew}>New format</button>` : null}
    </div>
    ${editing
      ? html`<div class="cl-flush-body"><${FormatEditor} key=${editing.id || "new"} start=${editing} onCancel=${() => setEditing(null)} onSaved=${saved} /></div>`
      : error
        ? html`<div class="cl-flush-body stack">
            <${Notice} kind="bad">The note formats did not load. ${errorMessage(error)}<//>
            <div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div>
          </div>`
        : loading && !data
          ? html`<div class="cl-flush-body"><${Busy}>Loading note formats<//></div>`
          : html`<p class="cl-flush-body small muted">
                A format sets the headings of a note and what the scribe writes under each. You pick one when you start a session.
              </p>
              ${failure ? html`<div class="cl-flush-body"><${Notice} kind="bad">${failure}<//></div>` : null}
              <h3 class="cl-group">Made by your clinic</h3>
              ${own.length
                ? html`<ul class="rows cl-rows cl-format-list">
                    ${own.map(
                      (f) => html`<${FormatRow} key=${f.id} format=${f} onEdit=${() => setEditing({ id: f.id, name: f.name, sections: f.sections })} onDelete=${() => setDeleting(f)} />`,
                    )}
                  </ul>`
                : html`<div class="cl-flush-empty">
                    <p class="muted">
                      None yet. Make one when the built-in notes do not match how your clinic writes, for example a pelvic health assessment or a
                      sports screening. The quickest start is to copy a built-in format below and change it.
                    </p>
                    <div><button type="button" class="btn quiet" onClick=${startNew}>New format</button></div>
                  </div>`}
              <h3 class="cl-group">Built in</h3>
              <ul class="rows cl-rows cl-format-list">
                ${builtin.map(
                  (f) => html`<${FormatRow}
                    key=${f.id}
                    format=${f}
                    onCopy=${() =>
                      setEditing({ id: null, name: f.name + " (our version)", sections: (f.sections || []).map((s) => ({ heading: s.heading, guidance: s.guidance })) })}
                  />`,
                )}
              </ul>
              <p class="cl-flush-foot small muted">Built-in formats cannot be changed or deleted.</p>`}
    <${Confirm}
      open=${Boolean(deleting)}
      title=${"Delete “" + (deleting?.name || "") + "”?"}
      confirmLabel=${busy ? "Deleting" : "Delete format"}
      danger
      busy=${busy}
      onConfirm=${remove}
      onCancel=${() => setDeleting(null)}
    >
      <p>Nobody in the clinic can pick this format for a new session. Notes already written with it keep their headings and text.</p>
    <//>
  </section>`;
}

// ---------------------------------------------------------------- your profile

function Profile({ me, onSaved }) {
  const [name, setName] = useState(me?.name || "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const changed = name.trim() !== (me?.name || "");

  async function submit(e) {
    e.preventDefault();
    if (busy || !changed) return;
    if (!name.trim()) return setProblem("Enter your name. It goes on the notes you sign.");
    setBusy(true);
    setProblem("");
    try {
      const saved = await api.updateMe({ name: name.trim() });
      setName(saved?.name || name.trim());
      onSaved(saved);
      toast("Name saved");
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<section class="sheet" aria-label="Your profile">
    <div class="sheet-head"><h2>Your profile</h2></div>
    <form class="stack" onSubmit=${submit} novalidate>
      <${Field} label="Your name" hint="As it appears on notes, letters and the patient's link." error=${problem}>
        ${(id) => html`<input id=${id} class="input" name="name" autocomplete="name" value=${name} onInput=${(e) => setName(e.target.value)} />`}
      <//>
      <p class="small"><span class="muted">Signed in as</span> ${me?.email}</p>
      <div><button type="submit" class="btn" disabled=${busy || !changed}>${busy ? "Saving" : "Save name"}</button></div>
    </form>
  </section>`;
}

// ---------------------------------------------------------------- the screen

export default function Screen() {
  const { data, error, loading, reload, setData } = useAsync(() => api.clinic(), []);
  const [renaming, setRenaming] = useState(false);
  const me = auth.practitioner;

  // Keep the stored practitioner (clinic name, join code) in step after a change made here.
  const resync = () => api.me().catch(() => {});

  if (error) {
    return html`<div class="page narrow stack">
      <h1>Clinic</h1>
      <${Notice} kind="bad">The clinic did not load. ${errorMessage(error)}<//>
      <div><button type="button" class="btn quiet" onClick=${reload}>Try again</button></div>
    </div>`;
  }
  if (loading && !data) return html`<div class="page"><${Busy}>Opening your clinic<//></div>`;

  const clinic = data.clinic || {};
  const members = data.members || [];
  const mine = members.find((m) => m.id === me?.id);
  const owner = (mine?.role || me?.role) === "owner";
  const ownerName = members.find((m) => m.role === "owner")?.name;

  return html`<div class="page">
    <header class="page-head">
      <div class="stack tight">
        <h1 class="cl-name">${clinic.name}</h1>
        <p class="muted">Everyone here shares the clinic's patients, notes, plans and note formats.</p>
      </div>
      ${owner ? html`<button type="button" class="btn quiet" onClick=${() => setRenaming(true)}>Rename clinic</button>` : null}
    </header>

    <div class="split cl-clinic">
      <div class="stack cl-gap">
        <${Team} members=${members} me=${me} />
        <${Formats} />
      </div>
      <div class="stack cl-gap">
        <${JoinCode} clinic=${clinic} owner=${owner} ownerName=${ownerName} onCode=${(code) => {
          setData((d) => ({ ...d, clinic: { ...d.clinic, join_code: code } }));
          resync();
        }} />
        <${Profile}
          me=${me}
          onSaved=${(saved) => {
            if (saved?.id) setData((d) => ({ ...d, members: (d.members || []).map((m) => (m.id === saved.id ? { ...m, name: saved.name } : m)) }));
          }}
        />
      </div>
    </div>

    <${RenameClinic}
      open=${renaming}
      clinic=${clinic}
      onClose=${() => setRenaming(false)}
      onSaved=${(name) => {
        setData((d) => ({ ...d, clinic: { ...d.clinic, name } }));
        setRenaming(false);
        resync();
      }}
    />
  </div>`;
}
