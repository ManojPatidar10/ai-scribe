// A Google address with no account yet. Google has checked the address, so there is no
// invite code: the person starts a clinic of their own, or joins a clinic that invited them.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { api, auth } from "/physio/js/api.js";
import { errorMessage, Field, navigate, Notice } from "/physio/js/ui.js";

const ROLE_WORDS = { owner: "an owner", member: "a therapist", front_desk: "front desk" };

export default function Screen() {
  const start = auth.start;
  const [name, setName] = useState(start?.name || "");
  const [clinicName, setClinicName] = useState(start?.clinic_name || "");
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");

  // Opened without coming from Google (a reload, a typed address): there is nothing to finish.
  useEffect(() => {
    if (!start) navigate("/login", { replace: true });
  }, []);
  if (!start) return null;

  async function finish(which, details) {
    if (busy) return;
    setBusy(which);
    setFailure("");
    try {
      await api.googleFinish(start.session, details);
      auth.holdStart(null);
      navigate("/", { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy("");
    }
  }
  const create = (e) => {
    e.preventDefault();
    if (!name.trim()) return setFailure("Enter your name.");
    return finish("new", { name: name.trim(), clinic_name: clinicName.trim() });
  };
  const leave = () => {
    auth.holdStart(null);
    navigate("/login", { replace: true });
  };

  return html`<div class="page narrow stack">
    <header class="stack tight">
      <h1>Welcome</h1>
      <p class="og-break">You are signed in to Google as <strong>${start.email}</strong>. There is no AI Scribe Physio account for this address yet.</p>
    </header>

    ${start.invites.map(
      (invite) => html`<section key=${invite.id} class="sheet stack" aria-label=${"Invite from " + invite.clinic_name}>
        <h2>Join ${invite.clinic_name}</h2>
        <p>${invite.clinic_name} has invited this address as ${ROLE_WORDS[invite.role] || "a therapist"}. Join only if you work there: its owner will see the records you keep.</p>
        <div><button type="button" class="btn large" disabled=${Boolean(busy)} onClick=${() => finish(invite.id, { invite_id: invite.id })}>
          ${busy === invite.id ? "Joining" : "Join " + invite.clinic_name}
        </button></div>
      </section>`,
    )}

    <form class="sheet stack" onSubmit=${create} novalidate aria-label="Start a new clinic">
      <h2>${start.invites.length ? "Or start a clinic of your own" : "Start your clinic"}</h2>
      <${Field} label="Your name" hint="As it should appear on notes and letters.">
        ${(id) => html`<input id=${id} class="input" autocomplete="name" maxlength="120" value=${name} onInput=${(e) => setName(e.target.value)} />`}
      <//>
      <${Field} label="Clinic name" hint="Shown to patients on their link and at the top of letters. You can change it later.">
        ${(id) => html`<input id=${id} class="input" autocomplete="organization" maxlength="120" value=${clinicName} onInput=${(e) => setClinicName(e.target.value)} />`}
      <//>
      ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
      <button type="submit" class=${"btn large wide" + (start.invites.length ? " quiet" : "")} disabled=${Boolean(busy)}>${busy === "new" ? "Creating your clinic" : "Create my clinic"}</button>
    </form>

    <p class="small">
      Joining a clinic that already uses AI Scribe Physio? Ask its owner to invite ${start.email}, then sign in with Google again.
      <br /><button type="button" class="btn plain og-tap" onClick=${leave}>Use a different Google account</button>
    </p>
  </div>`;
}
