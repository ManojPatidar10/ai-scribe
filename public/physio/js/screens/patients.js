// Patients: the people the signed-in person may open. A therapist sees their own
// patients (or the whole clinic's, when the clinic shares them); the owner sees everyone.
import { html } from "/vendor/preact-htm.js";
import { auth } from "/physio/js/api.js";
import { today } from "/physio/js/ui.js";
import { Patients } from "/physio/js/screens/home.js";

export default function Screen() {
  const me = auth.practitioner || {};
  const own = me.role === "member" && me.clinic?.settings?.own_patients_only !== false;
  return html`<div class="page">
    <header class="og-head">
      <div class="stack tight">
        <h1>Patients</h1>
        <p class="muted">${own ? "Your own patients. The clinic owner can hand a patient to another therapist." : "Every patient of the clinic."}</p>
      </div>
    </header>
    <${Patients} day=${today()} />
  </div>`;
}
