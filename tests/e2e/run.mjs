// End-to-end browser test.
//
// Drives the real app in Chrome (phone-sized window) against the mock backend, with
// Chrome's fake microphone playing a generated sound file. It walks through sign-in,
// consent (refused, then given), recording, note review, translation, finalising and
// deletion, and checks every audio chunk the browser uploaded.
//
//   cd tests && npm install --no-save playwright && npm run test:e2e
//
// Screenshots are written to tests/e2e/artifacts/.

import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ACCESS_CODE, startMockServer } from "./mock-server.mjs";

const ARTIFACTS = fileURLToPath(new URL("./artifacts/", import.meta.url));
const AUDIO = ARTIFACTS + "fake-microphone.wav";
const results = [];
let page;
let shot = 0;

function check(name, condition, detail = "") {
  results.push({ name, pass: Boolean(condition), detail });
  console.log(`${condition ? "  ok  " : " FAIL "} ${name}${detail ? "  (" + detail + ")" : ""}`);
}

async function snap(label) {
  await page.screenshot({ path: `${ARTIFACTS}${String(++shot).padStart(2, "0")}-${label}.png`, fullPage: true });
}

/** Speech-like test sound: 5.5 s bursts of a wobbling tone with 0.9 s gaps, 48 kHz mono. */
async function writeFakeMicrophone(seconds = 80) {
  const rate = 48000;
  const samples = new Int16Array(rate * seconds);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const inBurst = t % 6.4 < 5.5;
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.1 * t);
    const voice = Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t) + 0.25 * Math.sin(2 * Math.PI * 720 * t);
    samples[i] = inBurst ? Math.round(voice * syllable * 0.3 * 32767 / 1.75) : 0;
  }
  const head = Buffer.alloc(44);
  const bytes = samples.length * 2;
  head.write("RIFF", 0); head.writeUInt32LE(36 + bytes, 4); head.write("WAVE", 8); head.write("fmt ", 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(bytes, 40);
  await writeFile(AUDIO, Buffer.concat([head, Buffer.from(samples.buffer)]));
}

const text = (selector) => page.locator(selector).first().innerText();
const button = (name) => page.getByRole("button", { name });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startConsultation(name) {
  await button("New consultation").click();
  await page.getByLabel("Patient's name or ID").fill(name);
  await page.getByLabel("Age", { exact: true }).fill("45");
  await page.getByRole("radio", { name: "Female" }).check();
  await button("Continue to consent").click();
  await page.locator(".consent-sheet").waitFor();
}

await mkdir(ARTIFACTS, { recursive: true });
await writeFakeMicrophone();
const mock = await startMockServer();
const browser = await chromium.launch({
  channel: process.env.E2E_CHANNEL || "chrome",
  headless: true,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${AUDIO}`,
    "--autoplay-policy=no-user-gesture-required",
  ],
});
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, permissions: ["microphone"], locale: "en-IN" });
page = await context.newPage();
const consoleErrors = [];
page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

try {
  // ---- sign in ---------------------------------------------------------------
  await page.goto(mock.url + "/");
  await page.getByRole("heading", { name: "AI Scribe" }).waitFor();
  await snap("sign-in");
  await page.getByLabel("Clinic access code").fill("WRONG-CODE-0000");
  await page.getByLabel("Your name").fill("Dr Meera Nair");
  await button("Open the scribe").click();
  await page.locator(".notice-error").waitFor();
  check("a wrong access code is refused", (await text(".notice-error")).includes("not correct"));
  await page.getByLabel("Clinic access code").fill(ACCESS_CODE.toLowerCase().replace(/-/g, " "));
  await button("Open the scribe").click();
  await button("New consultation").waitFor();
  check("the right access code signs in, however it is typed", true);
  check("empty home screen invites the first consultation", (await text(".empty")).includes("No consultations yet"));
  await snap("home-empty");

  // ---- consent refused -----------------------------------------------------------
  await button("New consultation").click();
  await button("Continue to consent").click();
  check("patient name is required", (await text(".notice-error")).includes("name or ID"));
  await page.goBack();
  await startConsultation("Sunita Devi");
  await snap("consent-hindi");
  check("consent statement is shown in the patient's language", (await text(".consent-sheet h2")).includes("अनुमति"));
  check("there is no way to record before consent", (await button(/Start recording/).count()) === 0);
  await page.locator(".consent-actions .btn").nth(1).click();
  await page.getByRole("heading", { name: "Not recording" }).waitFor();
  let state = await (await fetch(mock.url + "/api/__state")).json();
  check("refusing consent saves nothing", state.encounters.length === 0 && state.chunks.length === 0);
  await snap("consent-refused");
  await button("Back to consultations").click();

  // ---- consent given, recording -----------------------------------------------------
  await startConsultation("Sunita Devi");
  await button(/Read aloud/).click();
  await button("Stop reading").waitFor();
  check("consent can be read aloud", true);
  await page.locator(".consent-actions .btn").nth(0).click();
  await page.getByRole("heading", { name: "Consent recorded" }).waitFor();
  check("consent is stamped before recording", (await page.locator("svg.stamp").count()) === 1);
  await sleep(600);
  await snap("consent-stamped");
  state = await (await fetch(mock.url + "/api/__state")).json();
  check("consent is saved with its method and language", state.encounters[0]?.consent_method === "patient_tapped" && state.encounters[0]?.consent_language === "hi-IN");

  // Two failed attempts on the first chunk: the app must retry by itself.
  await fetch(mock.url + "/api/__fail?statuses=503,503");
  await button("Start recording").click();
  await page.locator(".rec-state.live").waitFor();
  await sleep(4000);
  const t1 = await text(".timer");
  check("the timer runs while recording", /^00:0[3-6]$/.test(t1), t1);
  await snap("recording-start");
  await sleep(16000);
  await page.waitForFunction(() => document.querySelector(".transcript")?.innerText.includes("बुखार"), null, { timeout: 30000 });
  check("transcript appears while still recording", true);
  await snap("recording-live");

  await button("Pause").click();
  await page.getByText("Paused", { exact: true }).waitFor();
  const paused1 = await text(".timer");
  await sleep(2500);
  check("the timer stops while paused", (await text(".timer")) === paused1, paused1);
  await button("Resume").click();
  await page.locator(".rec-state.live").waitFor();
  await sleep(22000);
  await snap("recording-later");
  await button(/Stop and write the note/).click();

  // ---- note ---------------------------------------------------------------------
  await page.locator(".working").waitFor();
  await snap("writing-notes");
  await page.getByRole("tab", { name: "Doctor's note" }).waitFor({ timeout: 30000 });
  await page.locator(".sheet-head").waitFor();
  await sleep(1200);
  await snap("note");
  check("the note opens after recording", (await page.getByLabel("Chief complaint").inputValue()).includes("Fever for 3 days"));
  check("items to double-check are highlighted", (await text(".notice-check")).includes("Paracetamol duration"));
  check("the note is labelled as an unchecked AI draft", (await text(".draft-flag")).includes("AI draft"));

  state = await (await fetch(mock.url + "/api/__state")).json();
  const sent = state.chunks.filter((c) => !c.forcedStatus);
  const durations = sent.map((c) => c.seconds);
  check("several chunks were uploaded", sent.length >= 3, `${sent.length} chunks`);
  check("every chunk is a valid 16 kHz mono 16-bit WAV", sent.every((c) => c.ok && c.sampleRate === 16000 && c.channels === 1 && c.bits === 16), JSON.stringify(sent.find((c) => !c.ok) ?? {}));
  check("no chunk is over the 30 second limit", durations.every((d) => d <= 27.1), durations.map((d) => d.toFixed(1)).join(", "));
  check("chunks carry real audio, not silence", sent.every((c) => c.peak > 0.02), sent.map((c) => c.peak.toFixed(2)).join(", "));
  const seqs = [...new Set(sent.map((c) => c.seq))].sort((a, b) => a - b);
  check("chunk numbers are continuous from zero", seqs.every((s, i) => s === i), seqs.join(","));
  check("chunks are cut at pauses, not only at the hard limit", durations.slice(0, -1).some((d) => d < 26), durations.map((d) => d.toFixed(1)).join(", "));
  check("failed uploads were retried automatically", state.chunks.filter((c) => c.forcedStatus === 503).length === 2 && sent.some((c) => c.seq === 0));
  check("chunk start times line up end to end", sent.sort((a, b) => a.seq - b.seq).every((c, i, all) => i === 0 || Math.abs(c.start - (all[i - 1].start + all[i - 1].dur)) < 0.05));
  check("audio is uploaded as audio/wav", sent.every((c) => c.contentType === "audio/wav"));
  const enc = state.encounters[0];
  const total = durations.reduce((a, b) => a + b, 0);
  check("recorded length matches the audio sent", Math.abs(enc.duration_seconds - total) < 1.5, `${enc.duration_seconds}s vs ${total.toFixed(1)}s`);
  check("the language choice is passed to transcription", sent.every((c) => c.lang === "hi-IN"));

  // ---- edit, save, reload ---------------------------------------------------------
  await page.getByLabel("Chief complaint").fill("Fever for 3 days, sore throat, cough (edited by doctor)");
  await button("Save changes").click();
  await button("Saved").waitFor();
  await page.reload();
  await page.locator(".sheet-head").waitFor();
  check("edits to the note are saved", (await page.getByLabel("Chief complaint").inputValue()).includes("edited by doctor"));

  // ---- patient summary ---------------------------------------------------------------
  await page.getByRole("tab", { name: "For the patient" }).click();
  await page.locator(".handout").waitFor();
  check("patient summary is in the patient's language", (await text(".handout h2")).includes("विज़िट"));
  check("medicine names stay in English letters", (await text(".handout")).includes("Azithromycin 500 mg"));
  await snap("patient-summary-hindi");
  await page.getByLabel("Summary language").selectOption("ta-IN");
  await page.waitForFunction(() => document.querySelector(".handout h2")?.innerText.includes("சுருக்கம்"), null, { timeout: 15000 });
  check("the summary can be rewritten in another language", true);
  await snap("patient-summary-tamil");
  await button("Read aloud").click();
  await button("Stop reading").waitFor();
  check("the summary can be read aloud", true);
  await button("Stop reading").click();

  // ---- transcript, finalise --------------------------------------------------------------
  await page.getByRole("tab", { name: "Transcript" }).click();
  check("the transcript is kept with the note", (await text(".transcript")).includes("azithromycin 500 mg"));
  await snap("transcript");
  await page.getByRole("tab", { name: "Doctor's note" }).click();
  await button("Mark as checked and final").click();
  await page.locator(".draft-flag.final").waitFor();
  check("a finalised note is locked", await page.getByLabel("Chief complaint").evaluate((el) => el.readOnly));
  await snap("note-final");

  // ---- home list, delete ------------------------------------------------------------------
  await button("Back to consultations").click();
  await page.locator(".visit-list a").first().waitFor();
  check("the consultation is listed as final", (await text(".visit-list a")).includes("Final"));
  await snap("home-list");
  await page.locator(".visit-list a").first().click();
  await button("Delete this consultation").click();
  await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
  await page.locator(".empty").waitFor();
  state = await (await fetch(mock.url + "/api/__state")).json();
  check("deleting removes the consultation", state.encounters.length === 0 && state.deleted.at(-1)?.reason === "deleted_by_clinician");

  // ---- patient withdraws during recording ----------------------------------------------------
  await startConsultation("Ramesh Kumar");
  await button("The patient cannot use the screen but agreed aloud").click();
  await page.locator("dialog[open]").getByRole("button", { name: "Yes, they agreed" }).click();
  await page.getByRole("heading", { name: "Consent recorded" }).waitFor();
  state = await (await fetch(mock.url + "/api/__state")).json();
  check("verbal consent is recorded as confirmed by the doctor", state.encounters[0]?.consent_method === "verbal_confirmed_by_clinician");
  await button("Start recording").click();
  await page.locator(".rec-state.live").waitFor();
  await sleep(3000);
  await button(/changed their mind/).click();
  await snap("withdraw-confirm");
  await page.locator("dialog[open]").getByRole("button", { name: "Stop and delete" }).click();
  await button("New consultation").waitFor();
  state = await (await fetch(mock.url + "/api/__state")).json();
  check("withdrawing consent deletes the recording", state.encounters.length === 0 && state.deleted.at(-1)?.reason === "consent_withdrawn");

  // ---- out of credits: a permanent error must stop and explain, not loop ------------------------
  await startConsultation("Credit Test");
  await page.locator(".consent-actions .btn").nth(0).click();
  await page.getByRole("heading", { name: "Consent recorded" }).waitFor();
  await fetch(mock.url + "/api/__fail?statuses=402");
  await button("Start recording").click();
  await page.locator(".rec-state.live").waitFor();
  await page.locator(".notice-error").waitFor({ timeout: 40000 });
  check("running out of credits is explained on screen", (await text(".notice-error")).includes("credits"));
  await snap("credits-exhausted");
  await button(/Stop and write the note/).click();
  await button("Try again").waitFor({ timeout: 15000 });
  await button("Try again").click();
  await page.getByRole("tab", { name: "Doctor's note" }).waitFor({ timeout: 30000 });
  check("after the problem is fixed, the kept audio is transcribed and the note is written", true);

  // ---- scripts without a system font ---------------------------------------------------------------
  const fontsOk = await page.evaluate(async () => {
    await Promise.all([document.fonts.load('700 20px "Scribe Ol Chiki"', "ᱥᱟᱱᱛᱟᱲᱤ"), document.fonts.load('700 20px "Scribe Meetei Mayek"', "ꯃꯤꯇꯩꯂꯣꯟ")]);
    return document.fonts.check('700 20px "Scribe Ol Chiki"', "ᱥᱟᱱᱛᱟᱲᱤ") && document.fonts.check('700 20px "Scribe Meetei Mayek"', "ꯃꯤꯇꯩꯂꯣꯟ");
  });
  check("bundled fonts for the Santali and Manipuri scripts load", fontsOk);

  // ---- sign out ------------------------------------------------------------------------------------
  await button("Sign out").click();
  await page.getByLabel("Clinic access code").waitFor();
  check("sign out returns to the sign-in screen", true);

  // ---- desktop layout ----------------------------------------------------------------------------------
  await page.setViewportSize({ width: 1280, height: 900 });
  check("signing out forgets the access code on this device", (await page.getByLabel("Clinic access code").inputValue()) === "");
  await page.getByLabel("Clinic access code").fill(ACCESS_CODE);
  await button("Open the scribe").click();
  await page.locator(".visit-list a").first().click();
  await page.locator(".sheet-head").waitFor();
  await sleep(500);
  await snap("desktop-note");

  const csp = (await page.request.get(mock.url + "/")).headers()["content-security-policy"] ?? "";
  check("the app runs under the production Content-Security-Policy", csp.includes("script-src 'self'") && !consoleErrors.some((e) => /Content Security Policy/i.test(e)), consoleErrors.find((e) => /Content Security Policy/i.test(e)) ?? "");
  check("no errors in the browser console", consoleErrors.filter((e) => !/Failed to load resource.*(401|402|503)/.test(e)).length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (err) {
  check("test run completed", false, err.message.split("\n")[0]);
  await snap("failure").catch(() => {});
} finally {
  await browser.close();
  await mock.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
