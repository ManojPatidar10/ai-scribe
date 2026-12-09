import { html, useEffect, useState } from "../../vendor/preact-htm.js";
import { api } from "../api.js";
import { languageLabel } from "../lib/languages.js";
import { formatLength, formatWhen, STATUS_TEXT } from "../lib/format.js";
import { Busy, navigate, Notice } from "../ui.js";

function statusClass(status) {
  if (status === "finalised") return "final";
  if (status === "summarised") return "draft";
  return "open";
}

export function Home() {
  const [visits, setVisits] = useState(null);
  const [error, setError] = useState("");

  async function load() {
    setError("");
    try {
      const data = await api.listEncounters();
      setVisits(data.encounters ?? []);
    } catch (err) {
      setError(err.message);
      setVisits((v) => v ?? []);
    }
  }

  useEffect(() => {
    load();
  }, []);

  return html`
    <button class="btn btn-primary btn-large btn-wide" type="button" onClick=${() => navigate("new")}>New consultation</button>

    <h2 class="section-title">Recent consultations</h2>
    ${error && html`<${Notice} kind="error">${error} <button class="btn-link" type="button" onClick=${load}>Try again</button></${Notice}>`}
    ${visits === null && html`<p class="empty"><${Busy}>Loading</${Busy}></p>`}
    ${visits !== null && !visits.length && !error && html`<p class="empty">No consultations yet. Start one with the button above.</p>`}
    ${visits?.length > 0 &&
    html`<ul class="visit-list">
      ${visits.map((v) => {
        const who = [v.patient_age, v.patient_sex].filter(Boolean).join(", ");
        const target = v.status === "consented" ? `record/${v.id}` : `visit/${v.id}`;
        return html`<li key=${v.id}>
          <a href=${"#/" + target}>
            <span class="visit-name">${v.patient_label}</span>
            <span class="visit-when">${formatWhen(v.created_at)}</span>
            <span class="visit-detail">
              ${who && html`${who}<br />`}
              ${languageLabel(v.summary_language)}${Number(v.duration_seconds) > 0 ? html`, ${formatLength(v.duration_seconds)}` : ""}
            </span>
            <span class=${"visit-status " + statusClass(v.status)}>${STATUS_TEXT[v.status] ?? v.status}</span>
          </a>
        </li>`;
      })}
    </ul>`}
  `;
}
