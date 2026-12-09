import { html, useState } from "../../vendor/preact-htm.js";
import { languageLabel } from "../lib/languages.js";
import { draft } from "../store.js";
import { Back, LanguagePicker, navigate, Notice } from "../ui.js";

const SEXES = ["Female", "Male", "Other"];

export function Setup() {
  const start = draft.current ?? {};
  const [label, setLabel] = useState(start.patient_label ?? "");
  const [age, setAge] = useState(start.patient_age ?? "");
  const [sex, setSex] = useState(start.patient_sex ?? "");
  const [language, setLanguage] = useState(start.language ?? "hi-IN");
  const [mixed, setMixed] = useState(start.spoken_language === "unknown");
  const [error, setError] = useState("");

  function submit(e) {
    e.preventDefault();
    if (!label.trim()) return setError("Enter the patient's name or ID.");
    draft.set({
      patient_label: label.trim(),
      patient_age: age.trim(),
      patient_sex: sex,
      language,
      spoken_language: mixed ? "unknown" : language,
    });
    navigate("consent");
  }

  return html`
    <${Back} />
    <h1 class="page-title">New consultation</h1>
    <form class="stack" onSubmit=${submit} novalidate>
      <label class="field">
        <span class="label">Patient's name or ID</span>
        <input class="input" name="patient" autocomplete="off" value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="Sunita Devi, or OPD 2291" />
      </label>

      <div class="field-row">
        <label class="field">
          <span class="label">Age</span>
          <input class="input" name="age" inputmode="numeric" autocomplete="off" maxlength="12" value=${age} onInput=${(e) => setAge(e.target.value)} placeholder="45" />
        </label>
        <fieldset>
          <legend class="legend">Sex</legend>
          <div class="choices choices-tight">
            ${SEXES.map(
              (s) => html`<label class="choice" key=${s}>
                <input type="radio" name="sex" value=${s} checked=${sex === s} onClick=${() => setSex(sex === s ? "" : s)} />
                <span>${s}</span>
              </label>`,
            )}
          </div>
        </fieldset>
      </div>

      <fieldset>
        <legend class="legend">Patient's language</legend>
        <${LanguagePicker} name="language" value=${language} onChange=${setLanguage} />
        <span class="hint">The consent statement and the patient's summary will be in this language.</span>
      </fieldset>

      <fieldset>
        <legend class="legend">Language you will speak in</legend>
        <div class="choices">
          <label class="choice">
            <input type="radio" name="spoken" checked=${!mixed} onChange=${() => setMixed(false)} />
            <span>Mostly ${languageLabel(language)}</span>
          </label>
          <label class="choice">
            <input type="radio" name="spoken" checked=${mixed} onChange=${() => setMixed(true)} />
            <span>Several languages, detect automatically</span>
          </label>
        </div>
        <span class="hint">English medical words mixed into the conversation are fine either way.</span>
      </fieldset>

      ${error && html`<${Notice} kind="error">${error}</${Notice}>`}
      <button class="btn btn-primary btn-large btn-wide" type="submit">Continue to consent</button>
    </form>
  `;
}
