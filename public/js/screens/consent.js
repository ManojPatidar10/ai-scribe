import { html, useEffect, useRef, useState } from "../../vendor/preact-htm.js";
import { api, session } from "../api.js";
import { languageLabel } from "../lib/languages.js";
import { draft } from "../store.js";
import { Back, Busy, Confirm, navigate, Notice, playAudioParts, scriptProps } from "../ui.js";

export function Consent() {
  const setup = draft.current;
  const [consent, setConsent] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState("");
  const [declined, setDeclined] = useState(false);
  const [askVerbal, setAskVerbal] = useState(false);
  const [audio, setAudio] = useState("idle"); // idle | loading | playing
  const stopAudio = useRef(null);

  useEffect(() => {
    if (!setup) {
      navigate("new", { replace: true });
      return undefined;
    }
    let alive = true;
    api
      .consent(setup.language)
      .then((data) => alive && setConsent(data))
      .catch((err) => alive && setError(err.message));
    return () => {
      alive = false;
      stopAudio.current?.();
    };
  }, []);

  if (!setup) return null;

  async function listen() {
    if (audio === "playing") {
      stopAudio.current?.();
      return;
    }
    setAudio("loading");
    try {
      const part = await api.consentAudio(setup.language);
      setAudio("playing");
      stopAudio.current = playAudioParts([part], () => {
        stopAudio.current = null;
        setAudio("idle");
      });
    } catch (err) {
      setAudio("idle");
      setError(err.message);
    }
  }

  async function agree(method) {
    stopAudio.current?.();
    setSaving(method);
    setError("");
    try {
      const { encounter } = await api.createEncounter({
        patient_label: setup.patient_label,
        patient_age: setup.patient_age,
        patient_sex: setup.patient_sex,
        spoken_language: setup.spoken_language,
        summary_language: setup.language,
        clinician_name: session.clinician,
        consent: { given: true, method, language: setup.language },
      });
      draft.clear();
      navigate(`record/${encounter.id}`, { replace: true });
    } catch (err) {
      setError(err.message);
      setSaving("");
      setAskVerbal(false);
    }
  }

  if (declined) {
    return html`
      <h1 class="page-title">Not recording</h1>
      <p class="lede">
        ${setup.patient_label} did not agree, so nothing was recorded and nothing was saved. Carry on with the consultation as
        usual.
      </p>
      <p style="margin-top:1.5rem">
        <button class="btn btn-primary" type="button" onClick=${() => { draft.clear(); navigate(""); }}>Back to consultations</button>
      </p>
    `;
  }

  const c = consent?.content;
  const english = consent?.english;
  const isEnglish = setup.language === "en-IN";
  const script = scriptProps(consent?.translated ? setup.language : "en-IN");

  return html`
    <${Back} to="new" label="Back to patient details" />
    <p class="consent-doctor">
      Show this screen to ${setup.patient_label}, or play it aloud. Recording stays locked until they agree.
    </p>

    ${error && html`<div style="margin-top:0.75rem"><${Notice} kind="error">${error}</${Notice}></div>`}
    ${!consent && !error && html`<p class="empty"><${Busy}>Preparing the consent statement in ${languageLabel(setup.language)}</${Busy}></p>`}

    ${consent &&
    html`
      <div class="stack" style="margin-top:0.875rem">
        ${!consent.translated &&
        html`<${Notice} kind="check">
          This statement is not available in ${languageLabel(setup.language)} yet. Explain each point to the patient in their
          language before asking.
        </${Notice}>`}

        ${consent.can_read_aloud &&
        html`<button class="btn btn-small" type="button" onClick=${listen} disabled=${audio === "loading"}>
          ${audio === "loading" ? html`<${Busy}>Preparing audio</${Busy}>` : audio === "playing" ? "Stop reading" : `Read aloud in ${languageLabel(setup.language)}`}
        </button>`}

        <section class="sheet consent-sheet script" ...${script}>
          <h2>${c.title}</h2>
          <p class="intro">${c.intro}</p>
          <ul class="consent-points">
            ${c.points.map((p, i) => html`<li key=${i}>${p}</li>`)}
          </ul>
          <p class="consent-question">${c.question}</p>
          <div class="consent-actions">
            <button class="btn btn-primary" type="button" disabled=${Boolean(saving)} onClick=${() => agree("patient_tapped")}>
              ${saving === "patient_tapped" ? html`<${Busy}>Saving consent</${Busy}>` : html`<span>${c.agree}</span>${!isEnglish && consent.translated && html`<small lang="en" dir="ltr">${english.agree}</small>`}`}
            </button>
            <button class="btn" type="button" disabled=${Boolean(saving)} onClick=${() => { stopAudio.current?.(); setDeclined(true); }}>
              <span>${c.decline}</span>${!isEnglish && consent.translated && html`<small lang="en" dir="ltr">${english.decline}</small>`}
            </button>
          </div>
        </section>

        <button class="btn-link" type="button" disabled=${Boolean(saving)} onClick=${() => setAskVerbal(true)}>
          The patient cannot use the screen but agreed aloud
        </button>

        ${!isEnglish &&
        consent.translated &&
        html`<details class="fold">
          <summary>What this says in English</summary>
          <div class="consent-english">
            <p><strong>${english.title}.</strong> ${english.intro}</p>
            <ul style="margin-top:0.5rem">
              ${english.points.map((p, i) => html`<li key=${i}>${p}</li>`)}
            </ul>
            <p style="margin-top:0.5rem"><strong>${english.question}</strong></p>
            <p style="margin-top:0.5rem">Translated by machine. Have a native speaker check the wording before using it with patients.</p>
          </div>
        </details>`}
      </div>
    `}

    <${Confirm}
      open=${askVerbal}
      title="Record verbal consent"
      confirmLabel="Yes, they agreed"
      busy=${saving === "verbal_confirmed_by_clinician"}
      onCancel=${() => setAskVerbal(false)}
      onConfirm=${() => agree("verbal_confirmed_by_clinician")}
    >
      <p>
        Confirm that ${setup.patient_label} heard this statement in a language they understand and agreed aloud to the recording.
        Your name and the time are saved with the consent.
      </p>
    </${Confirm}>
  `;
}
