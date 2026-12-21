// "Feedback" in the app frame: a short note to the people who run the service.
import { html, useState } from "/vendor/preact-htm.js";
import { api } from "/physio/js/api.js";
import { AutoText, Dialog, errorMessage, Field, Notice, toast } from "/physio/js/ui.js";

/** Which screen the person was on, without any id: "/patients/:id" rather than the patient's own address. */
export function pageOf(hash) {
  return (
    String(hash || "")
      .replace(/^#/, "")
      .split("?")[0]
      .split("/")
      .map((part) => (/^[a-z-]{0,24}$/.test(part) ? part : ":id"))
      .join("/")
      .slice(0, 60) || "/"
  );
}

export function FeedbackButton() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function send() {
    if (busy) return;
    if (text.trim().length < 3) {
      setProblem("Write a few words first.");
      return;
    }
    setBusy(true);
    setProblem("");
    try {
      await api.sendFeedback(text.trim(), pageOf(location.hash));
      setText("");
      setOpen(false);
      toast("Thank you. Your feedback was sent.");
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return html`<button type="button" onClick=${() => setOpen(true)}>Feedback</button>
    <${Dialog}
      open=${open}
      title="Send feedback"
      onClose=${busy ? null : () => setOpen(false)}
      actions=${html`<button type="button" class="btn quiet" disabled=${busy} onClick=${() => setOpen(false)}>Cancel</button>
        <button type="button" class="btn" disabled=${busy} onClick=${send}>${busy ? "Sending" : "Send"}</button>`}
    >
      <p>Tell us what went wrong, what was slow or what would help. We read every message.</p>
      <${Field} label="Your message" hint="Leave out patient names and details.">
        ${(id) => html`<${AutoText} id=${id} rows=${4} value=${text} onInput=${setText} placeholder="For example: the draft note missed the exercises I gave" />`}
      <//>
      ${problem ? html`<${Notice} kind="bad">${problem}<//>` : null}
    <//>`;
}
