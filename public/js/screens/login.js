import { html, useState } from "../../vendor/preact-htm.js";
import { api, session } from "../api.js";
import { LANGUAGES } from "../lib/languages.js";
import { tidyAccessCode } from "../lib/format.js";
import { Busy, Mark, Notice } from "../ui.js";

export function Login({ onDone }) {
  const [code, setCode] = useState(session.accessCode);
  const [name, setName] = useState(session.clinician);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e) {
    e.preventDefault();
    const tidy = tidyAccessCode(code);
    if (!tidy) return setError("Enter the access code for your clinic.");
    if (!name.trim()) return setError("Enter your name. It is shown on the notes you write.");
    setBusy(true);
    setError("");
    try {
      await api.login(tidy);
      session.set(tidy, name.trim());
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return html`
    <main class="page login">
      <a class="wordmark" href="#/"><${Mark} /></a>
      <h1>AI Scribe</h1>
      <p class="lede">
        Listens to the consultation, with the patient's consent. Writes the doctor's note in English and a summary the patient can
        read in their own language.
      </p>
      <p class="script-wall" aria-label="Works in 22 Indian languages and English">
        ${LANGUAGES.map((l) => html`<span lang=${l.code.split("-")[0]} key=${l.code}>${l.native} </span>`)}
      </p>
      <form class="stack" onSubmit=${submit} novalidate>
        <label class="field">
          <span class="label">Clinic access code</span>
          <input
            class="input input-code"
            name="code"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            placeholder="XXXX-XXXX-XXXX"
            value=${code}
            onInput=${(e) => setCode(e.target.value)}
          />
        </label>
        <label class="field">
          <span class="label">Your name</span>
          <input class="input" name="clinician" autocomplete="name" placeholder="Dr Meera Nair" value=${name} onInput=${(e) => setName(e.target.value)} />
          <span class="hint">Shown on the notes you write.</span>
        </label>
        ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
        <button class="btn btn-primary btn-large btn-wide" type="submit" disabled=${busy}>
          ${busy ? html`<${Busy}>Checking the code</${Busy}>` : "Open the scribe"}
        </button>
        <p class="fineprint">
          Prototype. Notes are AI drafts and must be checked by the doctor. Use test conversations until your clinic has reviewed
          privacy and consent requirements.
        </p>
      </form>
    </main>
  `;
}
