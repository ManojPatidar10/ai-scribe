// Clinic: the team, the join code, note formats and your own profile.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { startGoogle } from "/physio/js/google.js";
import { api, auth } from "/physio/js/api.js";
import { AutoText, Busy, Confirm, copyText, Dialog, errorMessage, Field, navigate, Notice, toast, useAsync } from "/physio/js/ui.js";

const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const ROLE_WORDS = { owner: "Owner", member: "Therapist", front_desk: "Front desk" };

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
      ? html`<p class="cl-flush-foot small muted">It is just you so far. The clinic owner invites colleagues by email address.</p>`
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

// ---------------------------------------------------------------- organisation (owner)

function lastSeen(value) {
  if (!value) return "Never";
  const d = new Date(value);
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  if (days < 1) return "Today, " + d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
  if (days < 7) return d.toLocaleDateString("en-AU", { weekday: "long" });
  return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

function HandOver({ from, members, onClose, onDone }) {
  const others = members.filter((m) => m.id !== from?.id && m.role !== "front_desk" && !m.suspended);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    setTo(others[0]?.id || "");
    setFailure("");
  }, [from?.id]);
  if (!from) return null;

  async function move() {
    if (busy || !to) return;
    setBusy(true);
    setFailure("");
    try {
      const { moved } = await api.handOver(from.id, to);
      toast(plural(moved, "patient") + " handed over");
      onDone();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<${Dialog}
    open=${true}
    title=${"Hand over " + (from.name || "this person") + "'s patients"}
    onClose=${onClose}
    actions=${html`<button type="button" class="btn quiet" onClick=${onClose}>Cancel</button>
      <button type="button" class="btn" disabled=${busy || !to} onClick=${move}>${busy ? "Handing over" : "Hand over"}</button>`}
  >
    <p>All ${plural(from.patients || 0, "patient")} and their coming visits move to the therapist you choose. Notes that are already signed keep their author.</p>
    ${others.length
      ? html`<${Field} label="Hand over to">
          ${(id) => html`<select id=${id} class="select" value=${to} onChange=${(e) => setTo(e.target.value)}>
            ${others.map((m) => html`<option key=${m.id} value=${m.id}>${m.name}</option>`)}
          </select>`}
        <//>`
      : html`<${Notice} kind="warn">There is no other therapist to hand over to. Invite one first.<//>`}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
  <//>`;
}

function People({ members, me, onChanged }) {
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const [handing, setHanding] = useState(null);
  const [reset, setReset] = useState(null);

  /** For a person who lost the phone their codes are on. */
  async function twoStepOff(member) {
    if (busy) return;
    setBusy(member.id);
    setFailure("");
    try {
      await api.memberTwoStepOff(member.id);
      toast("Two-step sign-in turned off for " + (member.name || member.email));
      onChanged(null);
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy("");
    }
  }

  async function makeReset(member) {
    if (busy) return;
    setBusy(member.id);
    setFailure("");
    try {
      const { token } = await api.resetLink(member.id);
      setReset({ name: member.name || member.email, link: location.origin + "/physio/#/reset?token=" + encodeURIComponent(token) });
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy("");
    }
  }

  async function change(member, changes, done) {
    if (busy) return;
    setBusy(member.id);
    setFailure("");
    try {
      onChanged(await api.updateMember(member.id, changes));
      toast(done);
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy("");
    }
  }

  return html`<section class="sheet flush" aria-label="People">
    <div class="cl-flush-head">
      <h2>People</h2>
      <span class="small muted">${plural(members.length, "person", "people")}</span>
    </div>
    ${failure ? html`<div class="og-pad"><${Notice} kind="bad">${failure}<//></div>` : null}
    <div class="og-scroll">
      <table class="og-table">
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col">Role</th>
            <th scope="col" class="num">Patients</th>
            <th scope="col" class="num">Notes to sign</th>
            <th scope="col">Last sign-in</th>
            <th scope="col">Two-step</th>
            <th scope="col">Access</th>
          </tr>
        </thead>
        <tbody>
          ${members.map((m) => {
            const self = m.id === me?.id;
            return html`<tr key=${m.id} class=${m.suspended ? "off" : ""}>
              <th scope="row">${m.name || m.email}${self ? html` <span class="cl-you">(you)</span>` : null}<br /><span class="small muted">${m.email}</span></th>
              <td>
                ${self
                  ? ROLE_WORDS[m.role] || m.role
                  : html`<select
                      class="select"
                      aria-label=${"Role of " + (m.name || m.email)}
                      value=${m.role}
                      disabled=${busy === m.id}
                      onChange=${(e) => change(m, { role: e.target.value }, "Role changed")}
                    >
                      ${Object.entries(ROLE_WORDS).map(([value, words]) => html`<option key=${value} value=${value}>${words}</option>`)}
                    </select>`}
              </td>
              <td class="num">
                ${m.role === "front_desk" ? "None" : m.patients ?? 0}
                ${!self && m.patients > 0 ? html`<br /><button type="button" class="btn plain" onClick=${() => setHanding(m)}>Hand over</button>` : null}
              </td>
              <td class="num">${m.role === "front_desk" ? "None" : m.to_sign ?? 0}</td>
              <td>${lastSeen(m.last_login_at)}</td>
              <td>
                ${m.two_step ? html`<span class="og-chip signed">On</span>` : html`<span class="og-chip to_sign">Not set up</span>`}
                ${m.two_step && !self
                  ? html`<br /><button type="button" class="btn plain" disabled=${busy === m.id} onClick=${() => twoStepOff(m)}>Turn off</button>`
                  : null}
              </td>
              <td>
                ${self
                  ? html`<span class="og-chip signed">On</span>`
                  : m.suspended
                    ? html`<button type="button" class="btn quiet" disabled=${busy === m.id} onClick=${() => change(m, { suspended: false }, "Access turned on")}>Turn on</button>`
                    : html`<button type="button" class="btn quiet" disabled=${busy === m.id} onClick=${() => change(m, { suspended: true }, "Access turned off")}>Turn off</button>`}
                ${self ? null : html`<br /><button type="button" class="btn plain" disabled=${busy === m.id} onClick=${() => makeReset(m)}>Reset password</button>`}
              </td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
    <p class="cl-flush-foot small muted">
      Turning a person's access off signs them out within a minute. Their patients and notes stay with the clinic; hand the patients to another therapist.
    </p>
    <${Dialog}
      open=${Boolean(reset)}
      title=${"New password for " + (reset?.name || "")}
      onClose=${() => setReset(null)}
      actions=${html`<button type="button" class="btn quiet" onClick=${() => setReset(null)}>Done</button>`}
    >
      <p>Send this link to them yourself. It works once, for one hour, and lets them choose a new password.</p>
      <p class="og-link">${reset?.link}</p>
      <div>
        <button type="button" class="btn" onClick=${async () => toast((await copyText(reset.link)) ? "Link copied" : "Could not copy. Select the link and copy it.")}>Copy link</button>
      </div>
    <//>
    <${HandOver}
      from=${handing}
      members=${members}
      onClose=${() => setHanding(null)}
      onDone=${() => {
        setHanding(null);
        onChanged(null);
      }}
    />
  </section>`;
}

function Invites() {
  const { data, error, reload } = useAsync(() => api.invites(), []);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [made, setMade] = useState(null);

  async function invite(e) {
    e.preventDefault();
    if (busy) return;
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) return setFailure("Enter the email address of the person to invite.");
    setBusy(true);
    setFailure("");
    try {
      const { invite: row, token } = await api.createInvite(email.trim(), role);
      const link = location.origin + "/physio/#/signup?invite=" + encodeURIComponent(token) + "&email=" + encodeURIComponent(row.email);
      setMade({ email: row.email, link });
      setEmail("");
      reload();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return undefined;
  }

  async function remove(row) {
    try {
      await api.deleteInvite(row.id);
      if (made?.email === row.email) setMade(null);
      reload();
    } catch (err) {
      setFailure(errorMessage(err));
    }
  }

  const open = data || [];
  return html`<section class="sheet stack" aria-label="Invite a person">
    <div class="sheet-head cl-head-flat"><h2>Invite a person</h2></div>
    <form class="stack" onSubmit=${invite} novalidate>
      <${Field} label="Email address">
        ${(id) => html`<input id=${id} class="input" type="email" autocomplete="off" value=${email} onInput=${(e) => setEmail(e.target.value)} />`}
      <//>
      <${Field} label="Role">
        ${(id) => html`<select id=${id} class="select" value=${role} onChange=${(e) => setRole(e.target.value)}>
          ${Object.entries(ROLE_WORDS).map(([value, words]) => html`<option key=${value} value=${value}>${words}</option>`)}
        </select>`}
      <//>
      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
      <div><button type="submit" class="btn" disabled=${busy}>${busy ? "Making the link" : "Make invite link"}</button></div>
    </form>
    ${made
      ? html`<${Notice} kind="good">
          <strong>Send this link to ${made.email}.</strong> It works once, for that address only, for 7 days. It is shown only now.
          <p class="og-link">${made.link}</p>
          <button type="button" class="btn quiet" onClick=${async () => toast((await copyText(made.link)) ? "Link copied" : "Could not copy. Select the link and copy it.")}>
            Copy link
          </button>
        <//>`
      : null}
    ${error ? html`<${Notice} kind="bad">The open invites did not load. ${errorMessage(error)}<//>` : null}
    ${open.length
      ? html`<div>
          <span class="og-label">Open invites</span>
          ${open.map(
            (row) => html`<div key=${row.id} class="og-set">
              <span>${row.email}<br /><span class="small muted">${ROLE_WORDS[row.role] || row.role} · until ${new Date(row.expires_at).toLocaleDateString("en-AU", { day: "numeric", month: "short" })}</span></span>
              <button type="button" class="btn plain" onClick=${() => remove(row)}>Remove</button>
            </div>`,
          )}
        </div>`
      : null}
  </section>`;
}

const TIME_ZONES = [
  ["Australia/Sydney", "Sydney, Canberra"],
  ["Australia/Melbourne", "Melbourne"],
  ["Australia/Brisbane", "Brisbane"],
  ["Australia/Adelaide", "Adelaide"],
  ["Australia/Darwin", "Darwin"],
  ["Australia/Perth", "Perth"],
  ["Australia/Hobart", "Hobart"],
  ["Pacific/Auckland", "Auckland"],
  ["Asia/Kolkata", "India"],
  ["UTC", "UTC"],
];

function Safety({ settings, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const s = settings || {};

  async function save(change) {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      onSaved(await api.saveSettings(change));
      toast("Setting saved");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<section class="sheet stack tight" aria-label="Safety settings">
    <div class="sheet-head cl-head-flat"><h2>Safety settings</h2></div>
    <label class="og-check">
      <input type="checkbox" checked=${s.own_patients_only !== false} disabled=${busy} onChange=${(e) => save({ own_patients_only: e.target.checked })} />
      <span>Therapists see only their own patients</span>
    </label>
    <label class="og-check">
      <input type="checkbox" checked=${s.require_two_step === true} disabled=${busy} onChange=${(e) => save({ require_two_step: e.target.checked })} />
      <span>Everyone must use two-step sign-in<br /><span class="small muted">Set it up for yourself first. Others are then asked to set it up before they can open anything.</span></span>
    </label>
    <label class="og-check">
      <input type="checkbox" checked=${s.join_code_on === true} disabled=${busy} onChange=${(e) => save({ join_code_on: e.target.checked })} />
      <span>Let people join with a shared clinic code<br /><span class="small muted">Off is safer: each person then needs an invite for their own address.</span></span>
    </label>
    <label class="og-set">
      <span>Sign out after no use for</span>
      <select class="select" value=${String(s.idle_minutes ?? 30)} disabled=${busy} onChange=${(e) => save({ idle_minutes: Number(e.target.value) })}>
        ${[[15, "15 minutes"], [30, "30 minutes"], [60, "1 hour"], [240, "4 hours"], [0, "Never"]].map(([v, words]) => html`<option key=${v} value=${String(v)}>${words}</option>`)}
      </select>
    </label>
    <label class="og-set">
      <span>A patient link works for</span>
      <select class="select" value=${String(s.link_days ?? 30)} disabled=${busy} onChange=${(e) => save({ link_days: Number(e.target.value) })}>
        ${[[7, "7 days"], [14, "14 days"], [30, "30 days"], [90, "90 days"], [365, "1 year"]].map(([v, words]) => html`<option key=${v} value=${String(v)}>${words}</option>`)}
      </select>
    </label>
    <label class="og-set">
      <span>The clinic's time zone<br /><span class="small muted">Daily limits run from midnight to midnight here.</span></span>
      <select class="select" value=${s.timezone || "Australia/Sydney"} disabled=${busy} onChange=${(e) => save({ timezone: e.target.value })}>
        ${TIME_ZONES.map(([zone, words]) => html`<option key=${zone} value=${zone}>${words}</option>`)}
      </select>
    </label>
    <label class="og-set">
      <span>Most recording in one day, whole clinic</span>
      <select class="select" value=${String(s.daily_audio_hours ?? 0)} disabled=${busy} onChange=${(e) => save({ daily_audio_hours: Number(e.target.value) })}>
        ${[[0, "No clinic limit"], [20, "20 hours"], [50, "50 hours"], [100, "100 hours"], [200, "200 hours"]].map(([v, words]) => html`<option key=${v} value=${String(v)}>${words}</option>`)}
      </select>
    </label>
    <label class="og-set">
      <span>Keep the transcript of a signed note for</span>
      <select class="select" value=${String(s.transcript_days ?? 0)} disabled=${busy} onChange=${(e) => save({ transcript_days: Number(e.target.value) })}>
        ${[[0, "As long as the note"], [30, "30 days"], [90, "90 days"], [365, "1 year"]].map(([v, words]) => html`<option key=${v} value=${String(v)}>${words}</option>`)}
      </select>
    </label>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <p class="small muted">
      Recorded audio is turned into text and discarded: the server never stores it. A part that could not be sent waits on the recording device, for a week at most, and is
      removed once it is sent or the person signs out. Only the transcript and the note are kept. Signed notes are never deleted by these settings.
    </p>
  </section>`;
}

const ACTION_WORDS = {
  login: "signed in",
  signup: "created their account",
  "patient.create": "added the patient",
  "patient.view": "opened the record of",
  "patient.update": "changed the details of",
  "patient.delete": "deleted a patient",
  "session.create": "started a session",
  "session.sign": "signed a note",
  "session.delete": "deleted a session",
  "document.create": "wrote a letter",
  "document.delete": "deleted a letter",
  "share.create": "made a patient link for",
  "share.revoke": "turned off the patient link of",
  "video.create": "added an exercise video",
  "video.delete": "deleted an exercise video",
  "clinic.join_code": "made a new join code",
  "clinic.settings": "changed the safety settings",
  "member.update": "changed the role or access of",
  "member.handover": "handed over the patients of",
  "invite.create": "invited a person",
  "invite.revoke": "removed an invite",
  "visit.create": "booked a visit for",
  "visit.delete": "removed a visit of",
};

function Activity() {
  const [pages, setPages] = useState([]);
  const [next, setNext] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function load(before) {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const page = await api.activity(before);
      setPages((old) => (before ? [...old, ...page.entries] : page.entries));
      setNext(page.next_before);
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  return html`<section class="sheet flush" aria-label="Activity log">
    <div class="cl-flush-head">
      <h2>Activity log</h2>
      <button type="button" class="btn plain" disabled=${busy} onClick=${() => load()}>Refresh</button>
    </div>
    ${failure ? html`<div class="og-pad"><${Notice} kind="bad">The log did not load. ${failure}<//></div>` : null}
    <ul class="og-log">
      ${pages.map(
        (e) => html`<li key=${e.id}>
          <span><strong>${e.who || "Someone"}</strong> ${ACTION_WORDS[e.action] || e.action}${e.subject ? html` <strong>${e.subject}</strong>` : null}</span>
          <span class="small muted">${new Date(e.at).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</span>
        </li>`,
      )}
    </ul>
    ${!pages.length && !busy && !failure ? html`<p class="og-pad muted">Nothing has been recorded yet.</p>` : null}
    ${busy && !pages.length ? html`<div class="og-pad"><${Busy}>Opening the log<//></div>` : null}
    <p class="cl-flush-foot small muted">
      Sign-ins, opened records, changes to patients, signed notes, links, invites and deletions are kept here. Nobody can change the log.
      ${next ? html` <button type="button" class="btn plain" disabled=${busy} onClick=${() => load(next)}>Show older</button>` : null}
    </p>
  </section>`;
}

function TwoStep({ me, onChanged }) {
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [asking, setAsking] = useState(false);

  async function run(work) {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await work();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const start = () => run(async () => setSetup(await api.twoStepStart()));
  const confirm = (e) => {
    e.preventDefault();
    const digits = code.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(digits)) return setFailure("Enter the 6-digit code from the app.");
    return run(async () => {
      onChanged(await api.twoStepConfirm(setup.factor_id, digits));
      setSetup(null);
      setCode("");
      toast("Two-step sign-in is on");
    });
  };
  const stop = () =>
    run(async () => {
      onChanged(await api.twoStepOff());
      setAsking(false);
      toast("Two-step sign-in is off");
    });

  return html`<section class="sheet stack" aria-label="Two-step sign-in">
    <div class="sheet-head cl-head-flat"><h2>Two-step sign-in</h2></div>
    ${me?.two_step
      ? html`<p><span class="og-chip signed">On</span> Signing in asks for your password and a code from your authenticator app.</p>
          <div><button type="button" class="btn quiet" disabled=${busy} onClick=${() => setAsking(true)}>Turn off</button></div>`
      : setup
        ? html`<form class="stack" onSubmit=${confirm} novalidate>
            <p>1. In an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password), add an account by scanning this code, or type the key.</p>
            ${setup.qr ? html`<img src=${setup.qr} alt="QR code for your authenticator app" width="180" height="180" />` : null}
            <p class="og-link">${setup.secret}</p>
            <${Field} label="2. Enter the 6-digit code the app shows">
              ${(id) => html`<input id=${id} class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="7" value=${code} onInput=${(e) => setCode(e.target.value)} />`}
            <//>
            <div class="og-actions">
              <button type="submit" class="btn" disabled=${busy}>${busy ? "Checking" : "Turn on"}</button>
              <button type="button" class="btn quiet" onClick=${() => setSetup(null)}>Cancel</button>
            </div>
          </form>`
        : html`<p class="muted">Adds a code from an app on your phone to your password, so a stolen password alone cannot open patient records.</p>
            <div><button type="button" class="btn quiet" disabled=${busy} onClick=${start}>${busy ? "Starting" : "Set up"}</button></div>`}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <${Confirm}
      open=${asking}
      title="Turn two-step sign-in off?"
      confirmLabel=${busy ? "Turning off" : "Turn off"}
      danger=${true}
      busy=${busy}
      onConfirm=${stop}
      onCancel=${() => setAsking(false)}
    >
      Your password alone will then open the app.
    <//>
  </section>`;
}

/** Lets a person sign in with Google. It must be the Google account of their own address: that is what proves it is theirs. */
/** For the owner: take a copy of everything, and close the clinic for good. */
function ClinicData({ clinic }) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [failure, setFailure] = useState("");
  const [closing, setClosing] = useState(false);
  const [typed, setTyped] = useState("");
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeProblem, setCloseProblem] = useState("");

  async function download() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    setProgress("Collecting the records");
    try {
      const all = await api.exportClinic((done, total) => setProgress("Collected " + done + " of " + plural(total, "patient")));
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(all, null, 2)], { type: "application/json" }));
      link.download = (clinic.name || "clinic").replace(/[^A-Za-z0-9 _-]+/g, "").trim().replace(/\s+/g, "-") + "-all-records.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      toast("All records downloaded");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  async function close() {
    if (closeBusy) return;
    setCloseBusy(true);
    setCloseProblem("");
    try {
      await api.closeClinic(typed);
      auth.clear("The clinic was closed and everything in it was deleted.");
      navigate("/login");
    } catch (err) {
      setCloseProblem(errorMessage(err));
      setCloseBusy(false);
    }
  }

  const matches = typed.replace(/\s+/g, " ").trim().toLowerCase() === (clinic.name || "").replace(/\s+/g, " ").trim().toLowerCase();
  return html`<section class="sheet stack" aria-label="Your clinic's data">
    <div class="sheet-head cl-head-flat"><h2>Your clinic's data</h2></div>
    <p class="muted">
      The records belong to your clinic. You can take a copy at any time. Read
      <a href="/physio/data" target="_blank" rel="noopener"> where your data goes</a>, the
      <a href="/physio/privacy" target="_blank" rel="noopener"> privacy policy</a> and the
      <a href="/physio/terms" target="_blank" rel="noopener"> terms</a>.
    </p>
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
    <div class="og-actions">
      <button type="button" class="btn quiet" disabled=${busy} onClick=${download}>${busy ? progress || "Collecting" : "Download everything"}</button>
      <button type="button" class="btn danger" disabled=${busy} onClick=${() => { setTyped(""); setCloseProblem(""); setClosing(true); }}>Close the clinic</button>
    </div>
    <p class="muted small">The download is one file with every patient's notes, transcripts, plans and letters. Files and videos are listed in it by name; download those from each patient's record.</p>
    <${Dialog}
      open=${closing}
      title="Close the clinic and delete everything"
      onClose=${closeBusy ? null : () => setClosing(false)}
      actions=${html`<button type="button" class="btn quiet" disabled=${closeBusy} onClick=${() => setClosing(false)}>Keep the clinic</button>
        <button type="button" class="btn danger" disabled=${closeBusy || !matches} onClick=${close}>${closeBusy ? "Deleting" : "Delete everything"}</button>`}
    >
      <${Notice} kind="bad"><strong>This cannot be undone.</strong> Every patient, note, plan, letter, file and video is deleted, and everyone in the clinic loses their sign-in.<//>
      <p>Download everything first. Your clinic must still keep its patient records for as long as the law requires, so store the download somewhere safe.</p>
      <${Field} label=${'Type the clinic\'s name to confirm: ' + (clinic.name || "")}>
        ${(id) => html`<input id=${id} class="input" autocomplete="off" value=${typed} onInput=${(e) => setTyped(e.target.value)} />`}
      <//>
      ${closeProblem ? html`<${Notice} kind="bad">${closeProblem}<//>` : null}
    <//>
  </section>`;
}

function GoogleSignIn({ me, onChanged }) {
  const [found, setFound] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let alive = true;
    api.providers().then((p) => alive && setFound(p), () => {});
    return () => {
      alive = false;
    };
  }, []);
  if (!found?.google) return null;

  async function connect() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await startGoogle(found.authorize_url, { mode: "connect" });
    } catch (_) {
      setBusy(false);
      setFailure("Google could not be opened. Try again.");
    }
  }
  async function disconnect() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      onChanged(await api.googleDisconnect());
      toast("Google no longer signs you in");
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<section class="sheet stack" aria-label="Google sign-in">
    <div class="sheet-head cl-head-flat"><h2>Google sign-in</h2></div>
    ${me?.google
      ? html`<p class="og-break"><span class="og-chip signed">On</span> You can sign in with the Google account for ${me.email}.</p>
          <div><button type="button" class="btn quiet" disabled=${busy} onClick=${disconnect}>Disconnect Google</button></div>`
      : html`<p class="muted og-break">Sign in with Google instead of typing your password. Choose the Google account for ${me?.email}.</p>
          <div><button type="button" class="btn quiet" disabled=${busy} onClick=${connect}>${busy ? "Opening Google" : "Connect Google"}</button></div>`}
    ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
  </section>`;
}

function ChangePassword() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    if (!current) return setFailure("Enter your current password.");
    if (next.length < 10) return setFailure("Use at least 10 characters for the new password.");
    setBusy(true);
    setFailure("");
    try {
      await api.changePassword(current, next);
      // A new password ends every open session, this one included.
      api.logout();
      navigate("/login");
      toast("Password changed. Sign in with the new one.");
      return undefined;
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
    return undefined;
  }

  return html`<section class="sheet" aria-label="Change password">
    <form class="stack" onSubmit=${save} novalidate>
      <div class="sheet-head cl-head-flat"><h2>Change password</h2></div>
      <${Field} label="Current password">
        ${(id) => html`<input id=${id} class="input" type="password" autocomplete="current-password" value=${current} onInput=${(e) => setCurrent(e.target.value)} />`}
      <//>
      <${Field} label="New password" hint="At least 10 characters.">
        ${(id) => html`<input id=${id} class="input" type="password" autocomplete="new-password" value=${next} onInput=${(e) => setNext(e.target.value)} />`}
      <//>
      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
      <div><button type="submit" class="btn quiet" disabled=${busy}>${busy ? "Changing" : "Change password"}</button></div>
      <p class="small muted">Forgotten it? The clinic owner can make you a link to set a new one.</p>
    </form>
  </section>`;
}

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

  // The clinic requires two-step sign-in and this person has not set it up: nothing else opens until they do.
  if (clinic.settings?.require_two_step && !me?.two_step) {
    return html`<div class="page narrow stack">
      <h1 class="cl-name">${clinic.name}</h1>
      <${Notice} kind="warn"><strong>Your clinic requires two-step sign-in.</strong> Set it up here to open the rest of the app.<//>
      <${TwoStep} me=${me} onChanged=${() => reload()} />
    </div>`;
  }
  const mine = members.find((m) => m.id === me?.id);
  const owner = (mine?.role || me?.role) === "owner";
  const ownerName = members.find((m) => m.role === "owner")?.name;

  return html`<div class="page">
    <header class="page-head">
      <div class="stack tight">
        <h1 class="cl-name">${clinic.name}</h1>
        <p class="muted">
          ${clinic.settings?.own_patients_only === false
            ? "Therapists here share the clinic's patients, notes and plans."
            : "Each therapist sees their own patients. The owner sees everyone's."}
        </p>
      </div>
      ${owner ? html`<button type="button" class="btn quiet" onClick=${() => setRenaming(true)}>Rename clinic</button>` : null}
    </header>

    ${owner ? html`<div class="cl-gap-below"><${People} members=${members} me=${me} onChanged=${(fresh) => (fresh ? setData(fresh) : reload())} /></div>` : null}

    <div class="split cl-clinic">
      <div class="stack cl-gap">
        ${owner ? html`<${Activity} />` : html`<${Team} members=${members} me=${me} />`}
        ${me?.role === "front_desk" ? null : html`<${Formats} />`}
      </div>
      <div class="stack cl-gap">
        ${owner ? html`<${Invites} />` : null}
        ${owner
          ? html`<${Safety}
              settings=${clinic.settings}
              onSaved=${(saved) => {
                setData((d) => ({ ...d, clinic: { ...d.clinic, ...saved } }));
                resync();
              }}
            />`
          : null}
        ${clinic.settings?.join_code_on
          ? html`<${JoinCode} clinic=${clinic} owner=${owner} ownerName=${ownerName} onCode=${(code) => {
              setData((d) => ({ ...d, clinic: { ...d.clinic, join_code: code } }));
              resync();
            }} />`
          : null}
        <${Profile}
          me=${me}
          onSaved=${(saved) => {
            if (saved?.id) setData((d) => ({ ...d, members: (d.members || []).map((m) => (m.id === saved.id ? { ...m, name: saved.name } : m)) }));
          }}
        />
        <${TwoStep} me=${auth.practitioner} onChanged=${() => reload()} />
        <${GoogleSignIn} me=${auth.practitioner} onChanged=${() => reload()} />
        <${ChangePassword} />
        ${owner ? html`<${ClinicData} clinic=${clinic} />` : null}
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
