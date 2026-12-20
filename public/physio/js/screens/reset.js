// Set a new password with a link the clinic owner made: #/reset?token=<token>
import { html, useState } from "/vendor/preact-htm.js";
import { api } from "/physio/js/api.js";
import { errorMessage, Field, navigate, Notice, toast } from "/physio/js/ui.js";

export default function Screen({ query }) {
  const token = typeof query?.token === "string" ? query.token : "";
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    if (password.length < 10) return setFailure("Use at least 10 characters. This one has " + password.length + ".");
    setBusy(true);
    setFailure("");
    try {
      await api.resetPassword(token, password);
      toast("Password changed. Sign in with the new one.");
      navigate("/login", { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
      setBusy(false);
    }
    return undefined;
  }

  return html`<div class="page narrow">
    <form class="sheet stack" onSubmit=${save} novalidate>
      <h1>Choose a new password</h1>
      ${token
        ? html`<${Field} label="New password" hint="At least 10 characters.">
              ${(id) => html`<input id=${id} class="input" type="password" autocomplete="new-password" value=${password} onInput=${(e) => setPassword(e.target.value)} />`}
            <//>
            ${failure ? html`<${Notice} kind="bad">${failure}<//>` : null}
            <button type="submit" class="btn large wide" disabled=${busy}>${busy ? "Saving" : "Save new password"}</button>`
        : html`<${Notice} kind="warn">This link is not complete. Ask the clinic owner for a new one.<//>`}
      <p class="small"><a class="og-tap" href="#/login">Back to sign in</a></p>
    </form>
  </div>`;
}
