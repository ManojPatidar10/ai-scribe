// Browser test for the physio app (public/physio/), walking the product as a physio would.
//
// Drives the real app in Chrome against the in-memory mock backend
// (tests/physio/mock-backend.mjs), at phone size (390x844) and desktop size (1280x800),
// with Chrome's fake microphone playing a generated sound file. Each size gets its own
// mock, clinic and practitioners. A step fails on a console error, an uncaught exception,
// a failed request the screen did not expect, or a request to an address with
// "undefined" or "null" in it.
//
//   cd tests && npm run test:physio-e2e
//   PHYSIO_E2E_ONLY=phone npm run test:physio-e2e      (one size)
//
// Screenshots of every screen go to tests/physio-e2e/shots/ (not committed).

import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { API_PREFIX, MOCK_INVITE_CODE, startMock } from "../physio/mock-backend.mjs";
import { totp } from "../physio/lib.mjs";
import { audit, check, parseWav, results, sleep, smallVideo, visibleControls, watchPage, writeFakeMicrophone } from "./helpers.mjs";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const SHOTS = HERE + "shots/";
const AUDIO = SHOTS + "fake-microphone.wav";
const SIZES = [
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
].filter((s) => !process.env.PHYSIO_E2E_ONLY || s.name === process.env.PHYSIO_E2E_ONLY);

const started = Date.now();
await rm(SHOTS, { recursive: true, force: true }).catch(() => {});
await mkdir(SHOTS, { recursive: true });
const { writeFile } = await import("node:fs/promises");
await writeFile(SHOTS + ".gitignore", "*\n!.gitignore\n");
await writeFakeMicrophone(AUDIO);

// The owner's menu says Organisation; everyone else's says Clinic.
const CLINIC_LINK = /^(Clinic|Organisation)$/;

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

try {
  for (const size of SIZES) await runSize(size);
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.pass);
const seconds = Math.round((Date.now() - started) / 1000);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed in ${seconds} s`);
for (const f of failed) console.log(` FAIL ${f.name}${f.detail ? "  (" + f.detail + ")" : ""}`);
process.exit(failed.length ? 1 : 0);

// =====================================================================================

async function runSize(size) {
  const P = size.name;
  const ok = (name, cond, detail) => check(P, name, cond, detail);
  const mock = await startMock({ port: 0 });
  const base = mock.url;
  const apiBase = mock.apiBase;
  let shot = 0;
  const contexts = [];

  async function newContext() {
    const context = await browser.newContext({
      viewport: size.viewport,
      deviceScaleFactor: size.deviceScaleFactor,
      isMobile: size.isMobile,
      hasTouch: size.hasTouch,
      permissions: ["microphone"],
      locale: "en-AU",
    });
    await context.addInitScript((prefix) => {
      window.__PHYSIO_API_BASE__ = location.origin + prefix;
      window.__PHYSIO_FAKE_AI__ = true;
    }, API_PREFIX);
    context.setDefaultTimeout(20000);
    contexts.push(context);
    return context;
  }

  const hook = async (name, params = {}) => {
    const q = new URLSearchParams(params).toString();
    const res = await fetch(`${apiBase}/__${name}${q ? "?" + q : ""}`);
    return res.json();
  };
  const mockState = () => hook("state");

  // ---- the practitioner's page
  const ctx = await newContext();
  const page = await ctx.newPage();
  const watch = watchPage(page, P + " clinic");
  const chunkBodies = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/transcribe\?/.test(r.url())) {
      const u = new URL(r.url());
      chunkBodies.push({ session: u.pathname.split("/").at(-2), seq: Number(u.searchParams.get("seq")), type: r.headers()["content-type"], wav: parseWav(r.postDataBuffer()) });
    }
  });

  const button = (name, scope = page) => scope.getByRole("button", { name, exact: typeof name === "string" });
  const toast = (words, scope = page) => scope.locator(".toast", { hasText: words }).first().waitFor();
  const dialog = (scope = page) => scope.locator('[role="dialog"]');
  const heading = (name, scope = page) => scope.getByRole("heading", { name, exact: typeof name === "string" });
  const hash = (scope = page) => scope.evaluate(() => location.hash);

  /** Screenshot and accessibility audit of the screen as it is now. */
  async function screen(label, { scope = page, minTarget = 44, tabs = 4 } = {}) {
    await sleep(250);
    await scope.screenshot({ path: `${SHOTS}${P}-${String(++shot).padStart(2, "0")}-${label}.png`, fullPage: true });
    const problems = await audit(scope, { minTarget, checkScroll: size.viewport.width <= 400, tabs });
    ok(`accessibility basics: ${label}`, problems.length === 0, problems.slice(0, 6).join("; "));
  }

  /** One part of the walk. An exception fails it with a screenshot, and the walk carries on. */
  async function step(name, fn) {
    try {
      await fn();
    } catch (err) {
      ok(`${name} completed`, false, String(err?.message || err).split("\n")[0]);
      await page.screenshot({ path: `${SHOTS}${P}-fail-${name.replace(/\W+/g, "-")}.png`, fullPage: true }).catch(() => {});
    }
    const problems = [...watch.take(), ...(portalWatch?.take() ?? []), ...(otherWatch?.take() ?? [])];
    ok(`${name}: no console errors, unexpected failed requests or bad addresses`, problems.length === 0, problems.slice(0, 4).join(" | "));
  }

  async function sessionToken(scope = page) {
    return scope.evaluate(() => JSON.parse(localStorage.getItem("physio.session") || "null"));
  }
  async function apiGet(path, scope = page) {
    const s = await sessionToken(scope);
    const res = await fetch(apiBase + path, { headers: { authorization: "Bearer " + s.access_token } });
    return res.json();
  }

  async function goHome() {
    await page.getByRole("link", { name: "Today", exact: true }).first().click();
    await page.locator("h1.cl-date-title").waitFor();
  }
  async function openPatient(name) {
    await page.goto(`${base}/physio/#/`);
    await page.locator("a.row", { hasText: name }).first().click();
    await heading(name).waitFor();
  }

  /** Record until `lines` transcript lines are showing (each chunk is about 12.7 s). */
  async function recordUntil(lines, timeout = 60000) {
    await page.waitForFunction((n) => [...document.querySelectorAll(".se-tr-lines li")].filter((li) => !li.classList.contains("se-tr-wait")).length >= n, lines, { timeout });
  }

  let portalWatch = null;
  let otherWatch = null;
  const email = `physio.${P}.${Date.now()}@example.com.au`;
  const email2 = `second.${P}.${Date.now()}@example.com.au`;
  const password = "knee-flexion-120";
  const patientName = "Margaret Hill";
  let patientId = "";
  let liveSessionId = "";
  let dictationSessionId = "";
  let portalLink = "";
  let portal = null;

  // ------------------------------------------------------------------ 1. accounts
  await step("1 accounts", async () => {
    await page.goto(`${base}/physio/`);
    await heading("Sign in").waitFor();
    ok("signed out, the app opens on sign in", (await hash()) === "#/login");
    await screen("sign-in");
    await page.getByRole("link", { name: "Create an account" }).click();
    await heading("Create your account").waitFor();
    await screen("create-account");
    await button("Create account").click();
    ok("an empty form says what is missing", (await page.locator(".field .error").count()) >= 3);
    await page.getByLabel("Your name").fill("Priya Raman");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByLabel("Clinic name").fill("Harbourside Physio");
    await page.getByLabel("Invite code").fill(MOCK_INVITE_CODE);
    await button("Create account").click();
    await page.locator("h1.cl-date-title").waitFor();
    ok("creating an account with a new clinic signs in and opens Today", (await hash()) === "#/");
    const navHeights = await page.locator(".frame-nav a, .frame-nav button").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    ok("the menu labels fit on one line", navHeights.every((h) => h <= 48), navHeights.join(", "));
    await screen("today-empty");

    await button("Sign out").click();
    await heading("Sign in").waitFor();
    ok("sign out returns to sign in", (await hash()) === "#/login");
    ok("sign out forgets the session", (await sessionToken()) === null);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("wrong-password-1");
    const end = watch.allow(401, "/auth/login");
    await button("Sign in").click();
    await page.locator(".notice.bad").waitFor();
    end();
    ok("a wrong password is refused with a message", (await page.locator(".notice.bad").innerText()).length > 10);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await button("Sign in").click();
    await page.locator("h1.cl-date-title").waitFor();
    ok("sign in with the right password opens Today", true);

    // A patient, so the second practitioner has someone to see.
    await button("Add patient").first().click();
    await dialog().waitFor();
    await screen("add-patient-dialog");
    await dialog().getByLabel("Name").fill(patientName);
    await dialog().getByLabel("Main problem").fill("Left knee osteoarthritis");
    await dialog().getByRole("button", { name: "Add patient" }).click();
    await toast("Patient added");
    await heading(patientName).waitFor();
    patientId = decodeURIComponent((await hash()).split("/")[2]);
    ok("adding a patient opens their record", /^[0-9a-f-]{36}$/.test(patientId), patientId);
    await screen("patient-new");

    await page.getByRole("link", { name: CLINIC_LINK }).click();
    await page.getByRole("heading", { name: "Invite a person" }).waitFor();
    ok("no shared join code is shown unless the owner turns it on", (await page.locator(".cl-code").count()) === 0);
    await page.getByLabel("Email address").fill(email2);
    await page.getByRole("button", { name: "Make invite link" }).click();
    await page.locator(".og-link").waitFor();
    const inviteLink = (await page.locator(".og-link").innerText()).trim();
    ok("the owner gets an invite link for that address", inviteLink.includes("#/signup?invite="), inviteLink.slice(0, 70));
    await screen("clinic");

    // The second practitioner joins with the invite link, in their own browser.
    const ctx2 = await newContext();
    const page2 = await ctx2.newPage();
    otherWatch = watchPage(page2, P + " second practitioner");
    await page2.goto(inviteLink);
    await page2.getByRole("heading", { name: "Create your account" }).waitFor();
    ok("the invite link fills in the email address", (await page2.getByLabel("Email").inputValue()) === email2);
    ok("an invited person is not asked about a clinic", (await page2.getByLabel("Clinic name").count()) === 0);
    await page2.getByLabel("Your name").fill("Tom Nguyen");
    await page2.getByLabel("Password", { exact: true }).fill(password);
    await page2.getByRole("button", { name: "Create account" }).click();
    await page2.locator("h1.cl-date-title").waitFor();
    await page2.locator('section[aria-label="Patients"]').first().waitFor();
    await page2.waitForLoadState("networkidle");
    ok("a therapist who joins does not see another therapist's patients", (await page2.locator("a.row", { hasText: patientName }).count()) === 0);
    await page2.getByRole("link", { name: CLINIC_LINK }).click();
    await page2.getByRole("heading", { name: "Harbourside Physio" }).waitFor();
    const team = await page2.locator('section[aria-label="Team"]').innerText();
    ok("the second practitioner is in the same clinic, with the owner", team.includes("Priya Raman") && team.includes("Tom Nguyen"));
    ok("a therapist is not shown the invite form", (await page2.getByRole("heading", { name: "Invite a person" }).count()) === 0);
    await ctx2.close();
  });

  // ------------------------------------------------------------------ 2. live session
  await step("2 live session", async () => {
    await page.goto(`${base}/physio/#/patients/${patientId}`);
    await heading(patientName).waitFor();
    await page.getByRole("link", { name: "Start session" }).first().click();
    await heading("Start a session").waitFor();
    await page.getByText(patientName).first().waitFor();
    const start = button("Start session");
    ok("a live session cannot start without consent", await start.isDisabled());
    await screen("session-new-live");
    await page.getByRole("checkbox", { name: /has agreed/ }).check();
    ok("confirming consent enables Start session", await start.isEnabled());
    await start.click();
    await page.waitForURL(/\/record$/);
    liveSessionId = (await hash()).split("/")[2];
    await button("Start recording").waitFor();
    let state = await mockState();
    ok("the live session is saved with its consent", state.counts.sessions === 1);
    await screen("record-ready");

    await button("Start recording").click();
    await page.locator(".se-state", { hasText: "Recording" }).waitFor();
    await sleep(4000);
    ok("the clock runs while recording", /^0:0[3-6]$/.test((await page.locator(".se-clock").innerText()).trim()), await page.locator(".se-clock").innerText());
    await recordUntil(1, 40000);
    ok("the transcript appears while recording", (await page.locator(".se-tr-lines").innerText()).includes("left knee"));
    await button("Suggest questions").click();
    await heading("Questions to ask").waitFor();
    ok("the live assistant suggests questions", (await page.locator(".se-assist-list li").count()) > 0);
    const elapsed = async () => {
      const [m, s] = (await page.locator(".se-clock").innerText()).trim().split(":").map(Number);
      return m * 60 + s;
    };
    while ((await elapsed()) < 40) await sleep(500);
    await screen("record-live", { tabs: 2 });
    await button("Finish and write note").click();
    await page.waitForURL(new RegExp(`#/sessions/${liveSessionId}$`), { timeout: 40000 });
    await button("Sign note").waitFor({ timeout: 30000 });

    // What reached /transcribe
    const mine = chunkBodies.filter((c) => c.session === liveSessionId);
    ok("about 40 s of audio was sent in several chunks", mine.length >= 3, `${mine.length} chunks`);
    ok("every chunk is a valid 16 kHz mono 16-bit WAV", mine.every((c) => c.wav.ok), mine.map((c) => c.wav.why).filter(Boolean).join(", "));
    ok("every chunk is sent as audio/wav", mine.every((c) => c.type === "audio/wav"));
    ok("no chunk is over 30 s", mine.every((c) => c.wav.seconds <= 30), mine.map((c) => c.wav.seconds.toFixed(1)).join(", "));
    const total = mine.reduce((n, c) => n + c.wav.seconds, 0);
    ok("the chunks add up to the time recorded", total >= 38 && total <= 46, total.toFixed(1) + " s");
    const seqs = mine.map((c) => c.seq).sort((a, b) => a - b);
    ok("chunk numbers run from zero without gaps", seqs.every((s, i) => s === i), seqs.join(","));
    state = await mockState();
    const serverChunks = state.chunks.filter((c) => c.session === liveSessionId);
    ok("the server accepted every chunk as 16 kHz mono WAV", serverChunks.length === mine.length && serverChunks.every((c) => c.ok), JSON.stringify(serverChunks.find((c) => !c.ok) ?? {}));

    // The note
    ok("the note is written after recording", (await page.locator(".se-paper textarea").count()) > 3);
    await screen("note-draft");
    const first = page.locator(".se-paper textarea").first();
    const edited = "Pain 3/10, down from 6/10 (edited by the physio)";
    await first.fill(edited);
    ok("an edit shows as unsaved", (await page.locator(".se-dock-state").innerText()).includes("Unsaved"));
    await button("Save").click();
    await toast("Note saved");
    await page.locator(".se-dock-state", { hasText: "All changes saved" }).waitFor();
    await page.reload();
    await button("Sign note").waitFor();
    ok("the edit is kept after a reload", (await page.locator(".se-paper textarea").first().inputValue()) === edited);

    await page.emulateMedia({ media: "print" });
    const printNote = await visibleControls(page);
    const noteSheet = await page.locator(".se-print").isVisible();
    await page.emulateMedia({ media: "screen" });
    ok("the note prints without controls", printNote.length === 0 && noteSheet, printNote.slice(0, 4).join(", "));

    await button("Sign note").click();
    await dialog().waitFor();
    await screen("note-sign-dialog", { tabs: 2 });
    await dialog().getByRole("button", { name: "Sign note" }).click();
    await toast("Note signed");
    await heading("Signed and locked").waitFor();
    ok("a signed note has no editable lines", (await page.locator(".se-paper textarea, .se-paper input").count()) === 0);
    ok("a signed note has no Save or Sign buttons", (await button("Save").count()) + (await button("Sign note").count()) === 0);
    ok("the signed note keeps the edit", (await page.locator(".se-paper").innerText()).includes(edited));
    await screen("note-signed");

    await page.goto(`${base}/physio/#/patients/${patientId}`);
    await heading(patientName).waitFor();
    const know = await page.locator('section[aria-label="What we know"]').innerText();
    ok("signing updated the patient's memory", !know.includes("Nothing else recorded yet") && know.length > 120, know.slice(0, 80));
    const detail = await apiGet(`/patients/${patientId}`);
    ok("the memory has progress from today's visit", (detail.patient?.memory?.progress || []).length > 0);
    await screen("patient-after-sign");
  });

  // ------------------------------------------------------------------ 3. dictation
  await step("3 dictation", async () => {
    await page.getByRole("link", { name: "Start session" }).first().click();
    await heading("Start a session").waitFor();
    await page.getByRole("radio", { name: /Dictate afterwards/ }).check();
    await page.getByRole("radio", { name: "Follow-up (SOAP)" }).check();
    ok("dictation needs no consent", await button("Start session").isEnabled());
    await screen("session-new-dictation");
    await button("Start session").click();
    await page.waitForURL(/\/record$/);
    dictationSessionId = (await hash()).split("/")[2];
    await heading(`Dictation for ${patientName}`).waitFor();
    ok("dictation shows what to cover instead of the live assistant", (await heading("What to cover").count()) === 1 && (await heading("Assistant").count()) === 0);
    await screen("record-dictation");
    await button("Start recording").click();
    await recordUntil(1, 40000);
    await button("Finish and write note").click();
    await button("Sign note").waitFor({ timeout: 40000 });
    const heads = await page.locator(".se-sec-head").allInnerTexts();
    const followup = (await apiGet("/formats")).formats.find((f) => f.id === "followup");
    ok("the note uses the follow-up format", heads.join("|") === followup.sections.map((x) => x.heading).join("|"), heads.join("|"));
    await button("Rewrite with another format").click();
    await dialog().getByRole("radio", { name: /Progress review/ }).check();
    await screen("note-rewrite-dialog", { tabs: 2 });
    await dialog().getByRole("button", { name: "Rewrite note" }).click();
    await toast("Note rewritten");
    const after = await page.locator(".se-sec-head").allInnerTexts();
    ok("rewriting with another format changes the headings", after.join("|") !== heads.join("|") && after.length > 0, after.join("|"));
    const s = await apiGet(`/sessions/${dictationSessionId}`);
    ok("the rewritten note is saved in the new format", s.session?.note?.format_id === "progress", s.session?.note?.format_id);
  });

  // ------------------------------------------------------------------ 4. referral letter
  let documentId = "";
  await step("4 referral letter", async () => {
    await button("Write a document").click();
    await dialog().waitFor();
    ok("a referral letter is the first choice", await dialog().getByRole("radio", { name: /Referral letter/ }).isChecked());
    await dialog().getByRole("button", { name: "Write document" }).click();
    await toast("Document written");
    await page.waitForURL(/#\/documents\//);
    documentId = (await hash()).split("/")[2];
    const body = page.getByLabel("Document text");
    ok("the letter is drafted", (await body.inputValue()).length > 100);
    await screen("document");
    const addition = "\n\nPlease see her within the next fortnight. (Added by the physio.)";
    await body.fill((await body.inputValue()) + addition);
    await button("Save").click();
    await toast("Document saved");
    await page.reload();
    await page.getByLabel("Document text").waitFor();
    ok("the letter edit is kept after a reload", (await page.getByLabel("Document text").inputValue()).includes("(Added by the physio.)"));
    await page.emulateMedia({ media: "print" });
    const controls = await visibleControls(page);
    const sheet = page.locator(".se-print-letter");
    const printed = (await sheet.isVisible()) ? await sheet.innerText() : "";
    await page.screenshot({ path: `${SHOTS}${P}-${String(++shot).padStart(2, "0")}-document-print.png`, fullPage: true });
    await page.emulateMedia({ media: "screen" });
    ok("the print view shows no controls", controls.length === 0, controls.slice(0, 5).join(", "));
    ok("the print view shows the letter with the edit", printed.includes("(Added by the physio.)"));
  });

  // ------------------------------------------------------------------ 5. treatment plan
  await step("5 treatment plan", async () => {
    await page.goto(`${base}/physio/#/patients/${patientId}/plan`);
    await heading("Treatment plan").waitFor();
    await screen("plan-empty");
    await button("Write the plan from the notes").click();
    await toast("Plan written from the notes");
    await heading("Goals").waitFor();
    await screen("plan");
    const goal = page.getByLabel("Goal 1", { exact: true });
    await goal.fill("Walk the dog for 30 minutes without stopping (edited)");
    const phasesBefore = await page.locator(".pl-phase").count();
    await button("Add a phase").click();
    await page.getByLabel("Phase name").fill("Return to bushwalking");
    await page.getByLabel("Weeks", { exact: true }).fill("9-12");
    await page.locator(".pl-phase.is-open").getByRole("button", { name: "Done" }).click();
    ok("a phase is added", (await page.locator(".pl-phase").count()) === phasesBefore + 1);
    await page.getByLabel("Add an exercise").fill("Wall sit");
    await button("Write the instructions for me").click();
    await toast("Instructions written");
    const covers = await page.evaluate(() => {
      const bar = document.querySelector(".pl-savebar");
      const note = document.querySelector(".toast");
      if (!bar || !note || !bar.getClientRects().length) return false;
      return note.getBoundingClientRect().bottom > bar.getBoundingClientRect().top;
    });
    ok("a confirmation does not cover the save bar", !covers);
    const ex = page.locator(".pl-ex.is-open");
    await ex.waitFor();
    ok("instructions are written from the exercise name", (await ex.locator(".pl-lines-list textarea").count()) > 0);
    ok("written instructions carry a warning to check them", (await ex.innerText()).includes("Written from the name alone"));
    await screen("plan-exercise-written", { tabs: 2 });
    await ex.locator('input[type="file"]').setInputFiles({ name: "wall-sit.mp4", mimeType: "video/mp4", buffer: smallVideo() });
    await toast("Video added", page);
    await ex.locator("video").waitFor();
    const state = await mockState();
    ok("the video was uploaded and confirmed", state.counts.ready_videos === 1);
    const save = button("Save plan").first();
    if (await save.isEnabled()) {
      await save.click();
      await toast("Plan saved");
    }
    await page.locator(".pl-save-state", { hasText: "All changes saved" }).first().waitFor();
    await button("Publish plan").click();
    await toast("Plan published");
    await heading("The patient can see this plan").waitFor();
    const saved = await apiGet(`/patients/${patientId}`);
    ok("the edited goal is saved", saved.plan?.goals?.[0]?.text?.includes("(edited)"));
    ok("the new phase is saved", saved.plan?.phases?.some((p) => p.name === "Return to bushwalking"));
    const wall = saved.plan?.exercises?.find((e) => /wall sit/i.test(e.name));
    ok("the new exercise is saved with instructions", wall && wall.instructions.length > 0);
    ok("the video is attached to that exercise", saved.videos?.some((v) => v.exercise_id === wall?.id));
    ok("the plan is published", saved.published === true);
    await screen("plan-published");

    await page.getByRole("link", { name: "Create the patient link" }).click();
    await heading(patientName).waitFor();
    await button("Create link").click();
    await toast("Link created");
    portalLink = await page.getByLabel("Link for Margaret").inputValue();
    ok("the patient link is created on the patient screen", portalLink.startsWith(base + "/physio/portal/#"), portalLink);
    await screen("patient-link");
  });

  // ------------------------------------------------------------------ 6. patient page
  let portalCtx = null;
  await step("6 patient page", async () => {
    portalCtx = await newContext();
    portal = await portalCtx.newPage();
    portalWatch = watchPage(portal, P + " patient page");
    await portal.goto(portalLink);
    await portal.getByRole("heading", { name: "Hello Margaret" }).waitFor();
    ok("the patient page needs no sign-in", (await portal.evaluate(() => localStorage.getItem("physio.session"))) === null);
    ok("the plan is visible", (await portal.getByRole("heading", { name: "Your plan" }).count()) === 1);
    ok("the new exercise is listed", (await portal.locator(".po-ex h3", { hasText: /wall sit/i }).count()) === 1);
    ok("the exercise video is shown", (await portal.locator(".po-ex", { hasText: /wall sit/i }).locator("video").count()) === 1);
    // Nothing clinical, and no practitioner email, anywhere in the page.
    const live = await apiGet(`/sessions/${liveSessionId}`);
    const dict = await apiGet(`/sessions/${dictationSessionId}`);
    const clinical = [live.session, dict.session]
      .flatMap((s) => [...(s.note?.sections || []).flatMap((x) => x.lines), ...(s.needs_review || []), ...(s.segments || []).map((g) => g.text)])
      .filter((t) => t && t.length > 15);
    const dom = await portal.evaluate(() => document.documentElement.outerHTML);
    const leaked = clinical.filter((t) => dom.includes(t));
    ok("no clinical note text is in the patient page", leaked.length === 0, leaked.slice(0, 2).join(" | "));
    ok("no practitioner email is in the patient page", !dom.includes(email) && !dom.includes(email2) && !/@example\.com/.test(dom));
    await screen("portal", { scope: portal, minTarget: 48 });

    const item = portal.locator(".po-ex", { hasText: /wall sit/i });
    await item.locator("label.po-done").click();
    await item.locator(".po-pain-grid label", { hasText: /^3$/ }).click();
    ok("the pain score is chosen", await item.getByRole("radio", { name: "3", exact: true }).isChecked());
    await item.locator(".po-quiet", { hasText: "Saved" }).waitFor();
    ok("the patient can tick off an exercise and report pain", true);
    await screen("portal-ticked", { scope: portal, minTarget: 48 });

    await page.reload();
    await heading(patientName).waitFor();
    const progress = await page.locator('section[aria-label="Exercise progress"]').innerText();
    ok("the clinic sees the patient's progress", /\b1\b[\s\S]*of 14 days/.test(progress) && /3\s*out of 10/.test(progress), progress.slice(0, 120));
    await screen("patient-progress");
  });

  // ------------------------------------------------------------------ 7. edit after publishing
  await step("7 edit after publishing", async () => {
    const before = (await portal.locator(".po-headline").innerText()).trim();
    await page.goto(`${base}/physio/#/patients/${patientId}/plan`);
    await heading("The patient can see this plan").waitFor();
    const changed = "Your knee is settling well; now we build strength for longer walks.";
    await page.getByLabel("Headline").fill(changed);
    await button("Save plan").first().click();
    await toast("Plan saved");
    await heading("The patient sees an older version").waitFor();
    ok("after an edit the plan screen says the patient sees an older version", true);
    await screen("plan-stale");
    await portal.reload();
    await portal.locator(".po-headline").waitFor();
    ok("the patient page keeps the published text until it is published again", (await portal.locator(".po-headline").innerText()).trim() === before && before !== changed, before);
    await button("Publish changes").click();
    await toast("Changes published");
    await heading("The patient can see this plan").waitFor();
    await portal.reload();
    await portal.locator(".po-headline").waitFor();
    ok("publishing again shows the new text to the patient", (await portal.locator(".po-headline").innerText()).trim() === changed);
  });

  // ------------------------------------------------------------------ 8. rotate the link
  await step("8 rotate link", async () => {
    await page.goto(`${base}/physio/#/patients/${patientId}`);
    await heading(patientName).waitFor();
    await button("Replace with a new link").click();
    await dialog().getByRole("button", { name: "Replace link" }).click();
    await toast("Link replaced");
    const fresh = await page.getByLabel("Link for Margaret").inputValue();
    ok("replacing gives a new link", fresh !== portalLink && fresh.includes("/physio/portal/#"));
    const end = portalWatch.allow(404, "/portal/");
    await portal.reload();
    await portal.getByRole("heading", { name: "This link is no longer working" }).waitFor();
    ok("the old link shows the link-replaced state", true);
    await screen("portal-link-replaced", { scope: portal, minTarget: 48, tabs: 1 });
    end();
    await portal.goto(fresh);
    await portal.reload();
    await portal.getByRole("heading", { name: "Hello Margaret" }).waitFor();
    ok("the new link opens the plan", true);
    portalLink = fresh;
  });

  // ------------------------------------------------------------------ 9. end of day
  await step("9 end of day", async () => {
    await goHome();
    await page.locator(".cl-session").first().waitFor();
    await button("Write summary").click();
    await page.locator(".cl-summary-headline").waitFor();
    const text = await page.locator('section[aria-label="End of day"]').innerText();
    ok("the end-of-day summary is written", text.length > 60 && text.includes(patientName), text.slice(0, 100));
    await screen("today-summary");
  });

  // ------------------------------------------------------------------ 10. custom note format
  await step("10 custom format", async () => {
    await page.getByRole("link", { name: CLINIC_LINK }).click();
    await heading("Note formats").waitFor();
    await button("New format").first().click();
    await page.getByLabel("Format name").fill("Knee review (Harbourside)");
    await page.getByLabel("Heading of section 1").fill("How the knee is going");
    await page.getByLabel("What goes under it").first().fill("Pain, swelling and stairs, in the patient's words.");
    await button("Add a section").click();
    await page.getByLabel("Heading of section 2").fill("Home programme");
    await screen("clinic-format-editor");
    await button("Save format").click();
    await toast("Format saved");
    await page.locator(".cl-format summary", { hasText: "Knee review (Harbourside)" }).waitFor();

    await page.goto(`${base}/physio/#/sessions/new?patient=${patientId}`);
    await heading("Start a session").waitFor();
    await page.getByText(patientName).first().waitFor();
    await page.getByRole("radio", { name: /Dictate afterwards/ }).check();
    await page.getByRole("radio", { name: "Knee review (Harbourside)" }).check();
    ok("the custom format says it is the clinic's own", (await page.locator(".se-format-note").innerText()).includes("Your clinic's own format"));
    await button("Start session").click();
    await page.waitForURL(/\/record$/);
    await button("Start recording").click();
    await recordUntil(1, 40000);
    await button("Finish and write note").click();
    await button("Sign note").waitFor({ timeout: 40000 });
    const heads = await page.locator(".se-sec-head").allInnerTexts();
    ok("the note is written in the custom format", heads.join("|") === "How the knee is going|Home programme", heads.join("|"));

    await page.getByRole("link", { name: CLINIC_LINK }).click();
    await page.locator(".cl-format summary", { hasText: "Knee review (Harbourside)" }).click();
    await button("Delete format").first().click();
    await dialog().getByRole("button", { name: "Delete format" }).click();
    await toast("Format deleted");
    ok("the custom format is deleted", (await page.locator(".cl-format summary", { hasText: "Knee review (Harbourside)" }).count()) === 0);
    const formats = await apiGet("/formats");
    ok("the server no longer lists the custom format", !formats.formats.some((f) => f.name === "Knee review (Harbourside)"));
  });

  // ------------------------------------------------------------------ 11. error states
  await step("11a server down on Today", async () => {
    await hook("fail", { route: "GET /sessions", status: 503, code: "upstream_error" });
    await hook("fail", { route: "GET /patients", status: 503, code: "upstream_error" });
    const end = watch.allow(503, API_PREFIX);
    await page.goto(`${base}/physio/#/`);
    await page.getByText("Today's sessions did not load.").waitFor();
    await page.getByText("The patient list did not load.").waitFor();
    end();
    ok("a server failure on Today is explained", true);
    const overlap = await page.evaluate(() => {
      const arc = document.querySelector(".cl-day .arc svg");
      const btn = document.querySelector(".cl-day > .btn");
      return arc && btn ? arc.getBoundingClientRect().bottom - btn.getBoundingClientRect().top : 0;
    });
    ok("the day gauge does not run into the Start session button", overlap <= 0, `${Math.round(overlap)} px`);
    await screen("today-server-down");
    for (let i = 0; i < 2 && (await button("Try again").count()); i++) {
      await button("Try again").first().click();
      await sleep(300);
    }
    await page.locator(".cl-session").first().waitFor();
    await page.locator("a.row", { hasText: patientName }).first().waitFor();
    ok("Try again loads Today once the server is back", (await button("Try again").count()) === 0);
  });

  await step("11b credits and daily limit while recording", async () => {
    await page.goto(`${base}/physio/#/sessions/new?patient=${patientId}`);
    await heading("Start a session").waitFor();
    await page.getByText(patientName).first().waitFor();
    await page.getByRole("checkbox", { name: /has agreed/ }).check();
    // daily_limit when starting a session
    await hook("fail", { route: "POST /sessions", status: 429, code: "daily_limit", message: "You have reached today's limit for drafting (400 a day). It resets at midnight." });
    let end = watch.allow(429, "/sessions");
    await button("Start session").click();
    await page.locator(".notice.bad", { hasText: "today's limit" }).waitFor();
    end();
    ok("daily_limit when starting a session is explained", true);
    await screen("session-new-daily-limit");
    await button("Start session").click();
    await page.waitForURL(/\/record$/);
    const sid = (await hash()).split("/")[2];

    await button("Start recording").click();
    await recordUntil(1, 40000);
    const kept = (await page.locator(".se-tr-lines li").first().innerText()).trim();
    await hook("fail", { route: "POST /sessions/:id/transcribe", status: 402, code: "credits_exhausted", message: "The speech service has run out of credit." });
    end = watch.allow(402, "/transcribe");
    await page.getByText("Transcription has stopped.").waitFor({ timeout: 40000 });
    end();
    ok("credits_exhausted stops the recording", (await page.locator(".se-state").innerText()).trim() === "Stopped" && (await button("Pause").count()) === 0);
    ok("the message says the transcript is kept", (await page.locator(".notice.bad").innerText()).includes("Everything transcribed so far is kept"));
    ok("the transcript so far is still on screen", (await page.locator(".se-tr-lines").innerText()).includes(kept.split("\n").at(-1)));
    await screen("record-credits-exhausted", { tabs: 2 });

    // Carry on, then hit the daily limit on audio.
    await button("Try again").click();
    await button("Continue recording").waitFor({ timeout: 30000 });
    await button("Continue recording").click();
    await page.locator(".se-state", { hasText: "Recording" }).waitFor();
    await hook("fail", { route: "POST /sessions/:id/transcribe", status: 429, code: "daily_limit", message: "You have reached today's limit for recorded audio (8 hours). It resets at midnight." });
    end = watch.allow(429, "/transcribe");
    await page.getByText("Recording has stopped.").waitFor({ timeout: 40000 });
    end();
    ok("daily_limit while recording stops with a clear message", (await page.locator(".notice.bad").innerText()).includes("resets"));
    await screen("record-daily-limit", { tabs: 2 });
    await button("Write the note from what was captured").click();
    await button("Sign note").waitFor({ timeout: 40000 });
    ok("the note can still be written from what was captured", (await hash()) === `#/sessions/${sid}`);
  });

  await step("11c expired token", async () => {
    await goHome();
    // Let Today finish loading first, so no request of this page is still in flight with the old token.
    await page.locator(".cl-session").first().waitFor();
    await page.locator("a.row", { hasText: patientName }).first().waitFor();
    await page.waitForLoadState("networkidle");
    const before = (await mockState()).calls["POST /auth/refresh"] ?? 0;
    const old = (await sessionToken()).access_token;
    const entry = mock.state.tokens.get(old);
    if (entry) entry.expires_at = Math.floor(Date.now() / 1000) - 5; // the server says expired; the browser does not know yet
    const end = watch.allow(401, API_PREFIX);
    await page.reload();
    await page.locator(".cl-session").first().waitFor();
    await page.locator("a.row", { hasText: patientName }).first().waitFor();
    end();
    const after = (await mockState()).calls["POST /auth/refresh"] ?? 0;
    ok("an expired token is refreshed once, silently", after - before === 1, `${after - before} refreshes`);
    ok("the practitioner stays signed in with a new token", (await sessionToken())?.access_token !== old && (await hash()) === "#/");
    ok("no error is shown", (await page.locator(".notice.bad").count()) === 0);
  });

  await step("11d unknown route", async () => {
    await page.goto(`${base}/physio/#/no/such/screen`);
    await page.locator("h1.cl-date-title").waitFor();
    ok("an unknown route redirects home", (await hash()) === "#/");
  });

  // ------------------------------------------------------------------ 12/13 remaining screens
  await step("12 other screens", async () => {
    await page.goto(`${base}/physio/#/sessions/new`);
    await heading("Start a session").waitFor();
    await screen("session-new-blank");
    await page.goto(`${base}/physio/#/patients/${patientId}/plan`);
    await heading("Treatment plan").waitFor();
    await page.emulateMedia({ media: "print" });
    const controls = await visibleControls(page);
    await page.emulateMedia({ media: "screen" });
    ok("the plan prints without controls", controls.length === 0, controls.slice(0, 5).join(", "));
  });

  // ------------------------------------------------------------------ 13. schedule
  const pad = (n) => String(n).padStart(2, "0");
  const clockOf = (minutes) => pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60);
  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();
  // Later today (or the last minutes of today), in whole five minutes, so the visit is the next one on Today.
  const visitAt = Math.min(Math.ceil((nowMinutes + 20) / 5) * 5, 23 * 60 + 55);
  const visitTime = clockOf(visitAt);
  const otherTime = clockOf(visitAt >= 180 ? visitAt - 120 : visitAt + 120);
  // As the app shows a time ("2:35 pm"), without the am or pm.
  const shown = (time) => {
    const [h, m] = time.split(":").map(Number);
    return new RegExp("(^|\\D)" + (((h + 11) % 12) + 1) + ":" + pad(m));
  };
  const addVisit = (scope) => scope.locator('form[aria-label="Add a visit"]');
  async function fillVisit(scope, time) {
    const form = addVisit(scope);
    if (await form.getByRole("button", { name: "Change" }).count()) await form.getByRole("button", { name: "Change" }).click();
    await form.getByLabel("Patient", { exact: true }).fill("Marg");
    await form.locator(".og-picks button", { hasText: patientName }).click();
    await form.getByLabel("Time").fill(time);
    return form;
  }

  await step("13 schedule", async () => {
    await page.goto(`${base}/physio/#/schedule`);
    await heading("Schedule").waitFor();
    ok("the week starts empty", (await page.locator(".og-slot").count()) === 0);
    const form = await fillVisit(page, visitTime);
    await form.getByLabel("Note for the therapist").fill("Bring the MRI report");
    await button("Save the visit").click();
    await toast("Visit booked for " + patientName);
    const slot = page.locator(".og-slot", { hasText: patientName });
    await slot.first().waitFor();
    ok("a booked visit appears in the week", (await slot.count()) === 1 && shown(visitTime).test(await slot.first().innerText()), await slot.first().innerText());

    await fillVisit(page, visitTime);
    let end = watch.allow(409, "/appointments");
    await button("Save the visit").click();
    await form.locator(".notice.bad", { hasText: "already has a visit" }).waitFor();
    end();
    ok("a second visit at the same time is refused, with the reason", (await slot.count()) === 1);
    await screen("schedule");

    await slot.first().click();
    await dialog().waitFor();
    ok("the visit opens with its note", (await dialog().innerText()).includes("Bring the MRI report"));
    const startHref = await dialog().getByRole("link", { name: "Start session" }).getAttribute("href");
    ok("a session can be started from the visit", /patient=[0-9a-f-]{36}&visit=[0-9a-f-]{36}/.test(startHref || ""), startHref);
    await screen("schedule-visit");
    await dialog().getByRole("button", { name: "Did not come" }).click();
    await toast("Marked as did not come");
    await page.locator(".og-slot.no_show", { hasText: patientName }).waitFor();
    ok("a visit can be marked as did not come", true);
    await page.locator(".og-slot", { hasText: patientName }).first().click();
    await dialog().getByRole("button", { name: "Book again" }).click();
    await toast("Visit booked again");
    await page.locator(".og-slot.booked", { hasText: patientName }).waitFor();

    await goHome();
    const visits = page.locator('section[aria-label="Today\'s visits"]');
    await visits.locator("li", { hasText: patientName }).waitFor();
    ok("Today lists the visit as the next one", (await visits.innerText()).includes("Up next"), await visits.innerText());
    const brief = page.locator('section[aria-label="Before your next visit"]');
    await brief.waitFor();
    ok("Today says what to know before the next visit", (await brief.innerText()).includes(patientName));
    const tiles = await page.locator('[aria-label="Today in numbers"]').innerText();
    ok("Today counts the visit", /Visits today\s*1/.test(tiles), tiles.replace(/\s+/g, " "));
    await screen("today-with-visit");
  });

  // ------------------------------------------------------------------ 14. people, roles and access
  let page2 = null;
  const newPassword = "shoulder-abduction-90";
  await step("14 organisation: roles, access and passwords", async () => {
    const people = page.locator('section[aria-label="People"]');
    const tomRow = people.locator("tr", { hasText: "Tom Nguyen" });
    await page.goto(`${base}/physio/#/clinic`);
    await people.waitFor();
    ok("the owner sees each person's work and last sign-in", (await people.locator("thead").innerText()).includes("Notes to sign") && (await tomRow.count()) === 1);
    await page.getByLabel("Role of Tom Nguyen").selectOption("front_desk");
    await toast("Role changed");

    // The front desk: everyone's visits and the schedule, nothing clinical.
    const ctx2 = await newContext();
    page2 = await ctx2.newPage();
    otherWatch = watchPage(page2, P + " second person");
    const signIn = async (pw) => {
      await page2.getByLabel("Email").fill(email2);
      await page2.getByLabel("Password", { exact: true }).fill(pw);
      await page2.getByRole("button", { name: "Sign in" }).click();
    };
    await page2.goto(`${base}/physio/`);
    await page2.getByRole("heading", { name: "Sign in" }).waitFor();
    await signIn(password);
    await page2.locator("h1.cl-date-title").waitFor();
    const deskVisits = page2.locator('section[aria-label="Today\'s visits"]');
    await deskVisits.locator("li", { hasText: patientName }).waitFor();
    ok("the front desk sees everyone's visits, with the therapist", (await deskVisits.innerText()).includes("Priya Raman"));
    ok("the front desk has no Patients menu and no session button", (await page2.getByRole("link", { name: "Patients", exact: true }).count()) === 0 && (await page2.getByRole("link", { name: "Start a session" }).count()) === 0);
    await screen("front-desk-today", { scope: page2 });
    let end = otherWatch.allow(403, API_PREFIX);
    await page2.goto(`${base}/physio/#/patients/${patientId}`);
    await page2.locator(".notice.bad").first().waitFor();
    end();
    ok("the front desk cannot open a patient's record", (await page2.getByRole("heading", { name: patientName }).count()) === 0);
    await page2.goto(`${base}/physio/#/schedule`);
    await page2.getByRole("heading", { name: "Schedule" }).waitFor();
    await page2.locator(".og-slot", { hasText: patientName }).first().waitFor();
    const deskForm = await fillVisit(page2, otherTime);
    ok("the front desk books with the patient's own therapist", (await deskForm.getByLabel("Therapist").locator("option:checked").innerText()).includes("Priya Raman"));
    await page2.getByRole("button", { name: "Save the visit" }).click();
    await page2.locator(".toast", { hasText: "Visit booked for " + patientName }).first().waitFor();
    await page2.locator(".og-slot", { hasText: patientName }).nth(1).waitFor();
    ok("the front desk can book a visit for a therapist", (await page2.locator(".og-slot", { hasText: patientName }).count()) === 2);
    await screen("front-desk-schedule", { scope: page2 });
    await page2.locator(".og-slot", { hasText: shown(otherTime) }).first().click();
    await page2.locator('[role="dialog"]').getByRole("button", { name: "Remove" }).click();
    await page2.locator(".toast", { hasText: "Visit removed" }).first().waitFor();

    // Access off signs the person out and says why; a reset link lets them back in with a new password.
    await tomRow.getByRole("button", { name: "Turn off" }).click();
    await toast("Access turned off");
    end = otherWatch.allow(403, API_PREFIX);
    await page2.getByRole("link", { name: "Today", exact: true }).first().click();
    await page2.getByRole("heading", { name: "Sign in" }).waitFor();
    end();
    ok("a person whose access is turned off is signed out and told why", (await page2.locator(".notice.warn").innerText()).includes("turned off"));
    end = otherWatch.allow(401, "/auth/login");
    await signIn(password);
    await page2.locator(".notice.bad").waitFor();
    end();
    ok("they cannot sign in again while access is off", (await page2.evaluate(() => location.hash)) === "#/login");
    await tomRow.getByRole("button", { name: "Turn on" }).click();
    await toast("Access turned on");
    await tomRow.getByRole("button", { name: "Reset password" }).click();
    await dialog().locator(".og-link").waitFor();
    const resetLink = (await dialog().locator(".og-link").innerText()).trim();
    ok("the owner gets a one-time link for a new password", resetLink.includes("#/reset?token="), resetLink.slice(0, 60));
    await screen("reset-link");
    await dialog().getByRole("button", { name: "Done" }).click();
    await page2.goto(resetLink);
    await page2.getByRole("heading", { name: "Choose a new password" }).waitFor();
    await screen("reset-password", { scope: page2, tabs: 2 });
    await page2.getByLabel("New password").fill(newPassword);
    await page2.getByRole("button", { name: "Save new password" }).click();
    await page2.locator(".toast", { hasText: "Password changed" }).first().waitFor();
    await page2.getByRole("heading", { name: "Sign in" }).waitFor();
    await signIn(newPassword);
    await page2.locator("h1.cl-date-title").waitFor();
    ok("the link sets a new password that signs in", true);

    // Settings, and what the activity log kept.
    await page.getByLabel(/The clinic's time zone/).selectOption("Australia/Perth");
    await toast("Setting saved");
    await page.getByLabel(/Most recording in one day/).selectOption("50");
    await page.locator(".toast", { hasText: "Setting saved" }).last().waitFor();
    await page.waitForLoadState("networkidle");
    const settings = (await apiGet("/clinic")).clinic.settings;
    ok("the owner can set the clinic's time zone and daily recording limit", settings.timezone === "Australia/Perth" && settings.daily_audio_hours === 50, JSON.stringify(settings));
    await page.locator('section[aria-label="Activity log"]').getByRole("button", { name: "Refresh" }).click();
    await page.waitForLoadState("networkidle");
    const log = await page.locator('section[aria-label="Activity log"]').innerText();
    ok("the activity log says who did what", log.includes("Priya Raman") && /opened the record of\s+Margaret Hill/.test(log) && log.includes("signed a note"), log.slice(0, 200).replace(/\s+/g, " "));
    await screen("organisation");
    await page.getByLabel("Role of Tom Nguyen").selectOption("member");
    await toast("Role changed");
  });

  // ------------------------------------------------------------------ 15. the plan at a glance, files and the whole record
  await step("15 plan summary, files and the record", async () => {
    await page.goto(`${base}/physio/#/patients/${patientId}`);
    await heading(patientName).waitFor();
    const plan = page.locator('section[aria-label="Recovery plan"]');
    await plan.waitFor();
    const planText = await plan.innerText();
    ok("the record shows where the patient is in their plan", (await plan.locator(".og-phases li").count()) >= 1 && (await plan.locator('.og-phases li[aria-current="step"]').count()) === 1, planText.slice(0, 160).replace(/\s+/g, " "));
    ok("it says whether the plan is shared, and lists the goals", /Shared with the patient|Not shared yet/.test(planText) && /goals/i.test(planText));

    const files = page.locator('section[aria-label="Files"]');
    await page.locator('input[aria-label="Choose a file to add"]').setInputFiles({ name: "MRI report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% a test file\n") });
    await toast("File added");
    const link = files.getByRole("link", { name: "MRI report.pdf" });
    await link.waitFor();
    const fetched = await fetch(await link.getAttribute("href"));
    ok("a file can be added to the record and opened", fetched.status === 200 && (await fetched.text()).startsWith("%PDF"));
    await screen("patient-plan-and-files");

    await page.locator("details.cl-more > summary").click();
    const [download] = await Promise.all([page.waitForEvent("download"), button("Download record").click()]);
    await toast("Record downloaded");
    const { readFile } = await import("node:fs/promises");
    const record = JSON.parse(await readFile(await download.path(), "utf8"));
    ok("the whole record downloads as one file", download.suggestedFilename() === "Margaret-Hill-record.json", download.suggestedFilename());
    ok("it holds the sessions with their transcripts, the plan and the file list, without the patient link",
      record.sessions.length >= 2 && record.sessions.every((x) => typeof x.transcript === "string") && Boolean(record.plan) && record.files.length === 1 && record.patient.share_token === undefined,
      `${record.sessions?.length} sessions, ${record.files?.length} files`);

    await files.getByRole("button", { name: "Delete" }).click();
    await dialog().getByRole("button", { name: "Delete file" }).click();
    await toast("File deleted");
    ok("a file can be deleted", (await files.getByRole("link", { name: "MRI report.pdf" }).count()) === 0);

    const draft = [...mock.state.sessions.values()].find((x) => x.patient_id === patientId && x.status === "drafted" && x.mode === "live");
    if (draft) {
      await page.goto(`${base}/physio/#/sessions/${draft.id}`);
      const before = page.locator('section[aria-label="Before you sign"]');
      await before.waitFor();
      ok("an unsigned note says how it was recorded and that it is an AI draft", /consent/.test(await before.innerText()) && /drafted by AI/.test(await before.innerText()));
    } else ok("an unsigned note was left to check the signing card", false);
  });

  // ------------------------------------------------------------------ 16. two-step sign-in
  await step("16 two-step sign-in, for one person and for everyone", async () => {
    const setUp = async (scope) => {
      const panel = scope.locator('section[aria-label="Two-step sign-in"]');
      await panel.getByRole("button", { name: "Set up" }).click();
      await panel.locator(".og-link").waitFor();
      const secret = (await panel.locator(".og-link").innerText()).trim();
      await panel.getByLabel(/Enter the 6-digit code/).fill(totp(secret));
      await panel.getByRole("button", { name: "Turn on" }).click();
      await scope.locator(".toast", { hasText: "Two-step sign-in is on" }).first().waitFor();
      return secret;
    };
    await page.goto(`${base}/physio/#/clinic`);
    await page.locator('section[aria-label="Two-step sign-in"]').waitFor();
    const everyone = page.getByRole("checkbox", { name: /Everyone must use two-step sign-in/ });
    let end = watch.allow(409, "/clinic");
    await everyone.click();
    await page.locator('section[aria-label="Safety settings"] .notice.bad', { hasText: "for yourself first" }).waitFor();
    end();
    ok("the owner cannot require two-step sign-in before setting it up themselves", !(await everyone.isChecked()));
    await page.locator('section[aria-label="Two-step sign-in"]').getByRole("button", { name: "Set up" }).waitFor();
    await screen("two-step-off");
    const secret = await setUp(page);
    ok("a code from the authenticator app turns two-step sign-in on", (await page.locator('section[aria-label="Two-step sign-in"]').innerText()).includes("On"));
    await page.locator('section[aria-label="Safety settings"]').waitFor();
    await everyone.click();
    await toast("Setting saved");
    ok("with their own set up, the owner can require it of everyone", await everyone.isChecked());

    // The other person is taken to set it up before anything else opens.
    end = otherWatch.allow(403, API_PREFIX);
    await page2.getByRole("link", { name: "Schedule", exact: true }).first().click();
    await page2.locator(".notice.warn", { hasText: "requires two-step sign-in" }).waitFor();
    end();
    ok("a person without two-step sign-in is taken to set it up", (await page2.evaluate(() => location.hash)) === "#/clinic");
    await page2.goto(`${base}/physio/#/patients`);
    await page2.locator(".notice.warn", { hasText: "requires two-step sign-in" }).waitFor();
    ok("nothing else opens until they do", (await page2.evaluate(() => location.hash)) === "#/clinic");
    await screen("two-step-required", { scope: page2 });
    await setUp(page2);
    await page2.getByRole("link", { name: "Patients", exact: true }).first().click();
    await page2.getByRole("heading", { name: "Patients" }).first().waitFor();
    ok("after setting it up, the app opens", (await page2.evaluate(() => location.hash)) === "#/patients");

    // Signing in now takes the password and a code.
    await button("Sign out").click();
    await heading("Sign in").waitFor();
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await button("Sign in").click();
    await heading("Enter your code").waitFor();
    ok("the password alone does not sign in", (await sessionToken()) === null);
    await screen("sign-in-code", { tabs: 2 });
    await page.getByLabel("Code").fill("000000" === totp(secret, Date.now() + 30_000) ? "111111" : "000000");
    end = watch.allow(403, "/auth/mfa/verify");
    await button("Finish signing in").click();
    await page.locator(".notice.bad >> visible=true").first().waitFor();
    end();
    ok("a wrong code is refused", (await sessionToken()) === null);
    await page.getByLabel("Code").fill(totp(secret, Date.now() + 30_000)); // the next code: each one works once
    await button("Finish signing in").click();
    await page.locator("h1.cl-date-title").waitFor();
    ok("the right code finishes signing in", (await hash()) === "#/");

    // Leave the clinic as it was.
    await page.goto(`${base}/physio/#/clinic`);
    await everyone.click();
    await toast("Setting saved");
    await page.locator('section[aria-label="Two-step sign-in"]').getByRole("button", { name: "Turn off" }).click();
    await dialog().getByRole("button", { name: "Turn off" }).click();
    await toast("Two-step sign-in is off");
    ok("two-step sign-in can be turned off again", (await apiGet("/me")).practitioner.two_step === false);
  });

  // ------------------------------------------------------------------ 17. audio that could not be sent
  await step("17 unsent audio is kept on the device and sent later", async () => {
    const waiting = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const req = indexedDB.open("physio-outbox", 1);
            req.onupgradeneeded = () => req.transaction.abort();
            req.onerror = () => resolve(-1);
            req.onsuccess = () => {
              const db = req.result;
              const count = db.transaction("parts").objectStore("parts").count();
              count.onsuccess = () => (db.close(), resolve(count.result));
              count.onerror = () => (db.close(), resolve(-1));
            };
          }),
      );
    await page.goto(`${base}/physio/#/sessions/new?patient=${patientId}`);
    await heading("Start a session").waitFor();
    await page.getByRole("checkbox", { name: /has agreed/ }).check();
    await button("Start session").click();
    await page.waitForURL(/\/record$/);
    const sid = (await hash()).split("/")[2];
    await button("Start recording").click();
    await recordUntil(1, 40000);
    await page.waitForLoadState("networkidle");
    ok("a part the server has is not kept on the device", (await waiting()) === 0, `${await waiting()} waiting`);

    // The connection drops: the next parts cannot be sent.
    const end = watch.allow(0, "/transcribe");
    await page.route(/\/transcribe\?/, (route) => route.abort("internetdisconnected"));
    const deadline = Date.now() + 45000;
    while ((await waiting()) < 1 && Date.now() < deadline) await sleep(500);
    const kept = await waiting();
    ok("audio that could not be sent is kept on the device", kept >= 1, `${kept} waiting`);
    const linesBefore = mock.state.sessions.get(sid)?.segments.size ?? 0;

    // The page is closed and opened again with the connection back.
    await page.unroute(/\/transcribe\?/);
    await page.reload();
    await page.getByText(/kept\s+on this device/).waitFor({ timeout: 20000 });
    await screen("record-recovered", { tabs: 2 });
    const done = Date.now() + 30000;
    while ((await waiting()) > 0 && Date.now() < done) await sleep(500);
    end();
    const linesAfter = mock.state.sessions.get(sid)?.segments.size ?? 0;
    ok("opening the session again sends what was kept", linesAfter >= linesBefore + kept, `${linesBefore} parts before, ${linesAfter} after, ${kept} kept`);
    ok("and then removes it from the device", (await waiting()) === 0, `${await waiting()} waiting`);
  });

  // ------------------------------------------------------------------ 18. outcome measures
  await step("18 outcome measures, in clinic and on the patient's page", async () => {
    await page.goto(`${base}/physio/#/patients/${patientId}`);
    await heading(patientName).waitFor();
    const card = page.locator('section[aria-label="Outcome measures"]');
    await card.waitFor();
    ok("the record starts with no measures", (await card.innerText()).includes("Nothing recorded yet"));
    await card.getByRole("button", { name: "Record a measure" }).click();
    await dialog().waitFor();
    await dialog().getByRole("button", { name: "Save measure" }).click();
    await dialog().locator(".notice.bad").waitFor();
    ok("an empty measure is not saved", true);
    await dialog().getByLabel("Activity 1", { exact: true }).fill("Walking the dog for 30 minutes");
    await dialog().getByLabel("Score for activity 1").selectOption("3");
    await dialog().getByLabel("Activity 2", { exact: true }).fill("Stairs without the rail");
    await dialog().getByLabel("Score for activity 2").selectOption("4");
    await screen("outcome-dialog");
    await dialog().getByRole("button", { name: "Save measure" }).click();
    await toast("Measure recorded");
    await card.locator(".og-score").first().waitFor();
    ok("activities scored in clinic show their average", (await card.locator(".og-score").first().innerText()).trim() === "3.5", await card.locator(".og-score").first().innerText());

    // The patient scores the same activities on their page.
    const token = (await apiGet(`/patients/${patientId}`)).patient.share_token;
    await portal.goto(`${base}/physio/portal/#${token}`);
    await portal.reload();
    const mine = portal.locator('section[aria-label="How your activities are going"]');
    await mine.waitFor();
    ok("the patient is asked about the activities the clinic recorded", (await mine.innerText()).includes("Walking the dog for 30 minutes") && (await mine.locator("fieldset").count()) === 2);
    await mine.getByRole("button", { name: "Send my scores" }).click();
    await mine.locator(".po-problem").waitFor();
    ok("the patient must score every activity", true);
    await mine.locator("fieldset").nth(0).locator(".po-pain-grid label", { hasText: /^7$/ }).click();
    await mine.locator("fieldset").nth(1).locator(".po-pain-grid label", { hasText: /^8$/ }).click();
    await screen("portal-activities", { scope: portal });
    await mine.getByRole("button", { name: "Send my scores" }).click();
    await mine.locator(".po-sent").waitFor();
    ok("the patient's scores are sent", (await mine.innerText()).includes("Thank you"));

    await page.reload();
    await card.locator(".og-score").first().waitFor();
    const text = await card.innerText();
    ok("the clinic sees the patient's scores and the change", (await card.locator(".og-score").first().innerText()).trim() === "7.5" && text.includes("Better") && /up 4/.test(text), text.slice(0, 200).replace(/\s+/g, " "));
    await card.locator("details.og-history > summary").click();
    ok("each record says who scored it", (await card.locator(".og-log").innerText()).includes("scored by the patient") && (await card.locator(".og-log").innerText()).includes("recorded in clinic"));
    await screen("patient-outcomes");
    await card.getByRole("button", { name: /^Delete the activities that matter record/ }).first().click();
    await dialog().getByRole("button", { name: "Delete record" }).click();
    await toast("Record deleted");
    ok("a record can be deleted", (await card.locator(".og-score").first().innerText()).trim() === "3.5");
  });

  // ------------------------------------------------------------------ 19. Google sign-in
  await step("19 Google sign-in: connect, sign in, join by invite, and who is refused", async () => {
    const googleCard = page.locator('section[aria-label="Google sign-in"]');
    const useGoogle = (scope = page) => scope.getByRole("button", { name: "Continue with Google" });
    await page.goto(`${base}/physio/#/clinic`);
    await googleCard.waitFor();
    ok("a password account starts with Google not connected", (await googleCard.getByRole("button", { name: "Connect Google" }).count()) === 1);

    // Connecting needs the Google account of the same address.
    mock.state.googleNext = { email: "someone.else@example.com", name: "Someone Else" };
    let end = watch.allow(409, "/me/google");
    await googleCard.getByRole("button", { name: "Connect Google" }).click();
    await toast("different email address");
    end();
    await googleCard.waitFor();
    ok("another person's Google account cannot be connected", (await apiGet("/me")).practitioner.google === false && (await hash()) === "#/clinic");
    ok("the one-time code is gone from the address", !(await page.evaluate(() => location.search)));
    mock.state.googleNext = { email, name: "Priya Raman" };
    await googleCard.getByRole("button", { name: "Connect Google" }).click();
    await toast("Google is connected");
    await googleCard.getByRole("button", { name: "Disconnect Google" }).waitFor();
    ok("the Google account of the same address connects", (await apiGet("/me")).practitioner.google === true);
    await screen("google-connected");

    // Now Google signs this person in.
    await button("Sign out").click();
    await heading("Sign in").waitFor();
    await useGoogle().waitFor();
    await screen("sign-in-with-google");
    await useGoogle().click();
    await page.locator("h1.cl-date-title").waitFor();
    ok("Continue with Google signs in a connected account", (await hash()) === "#/" && (await sessionToken())?.access_token && !(await page.evaluate(() => location.search)));

    // Two invites: one is used through its link, the other is offered after signing in with Google.
    const invited = `google.${P}.${Date.now()}@example.com.au`;
    const invited2 = `google2.${P}.${Date.now()}@example.com.au`;
    await page.goto(`${base}/physio/#/clinic`);
    await page.getByRole("heading", { name: "Invite a person" }).waitFor();
    const inviteForm = page.locator('section[aria-label="Invite a person"]');
    await page.getByLabel("Email address").fill(invited2);
    await page.getByRole("button", { name: "Make invite link" }).click();
    await inviteForm.getByText(invited2).first().waitFor();
    await page.getByLabel("Email address").fill(invited);
    await page.getByRole("button", { name: "Make invite link" }).click();
    await inviteForm.getByText(invited).first().waitFor();
    const link = (await page.locator(".og-link").innerText()).trim();

    const ctx3 = await newContext();
    const page3 = await ctx3.newPage();
    const watch3 = watchPage(page3, P + " google person");
    const notice = (words) => page3.locator(".notice.warn", { hasText: words });
    const person3 = async () => JSON.parse(await page3.evaluate(() => localStorage.getItem("physio.practitioner")));
    const signOut3 = async () => {
      await page3.getByRole("button", { name: "Sign out" }).click();
      await page3.getByRole("heading", { name: "Sign in" }).waitFor();
    };

    // A new Google address needs no invite code: it is asked what it wants, and nothing is made until it says.
    mock.state.googleNext = { email: "stranger@example.com", name: "Sam Stranger" };
    const clinicsBefore = mock.state.clinics.size;
    await page3.goto(`${base}/physio/#/signup`);
    await page3.getByRole("heading", { name: "Create your account" }).waitFor();
    await useGoogle(page3).waitFor();
    ok("starting a clinic offers Google first, with no invite code", (await page3.locator("form >> visible=true").locator("button").first().innerText()).trim() === "Continue with Google");
    await screen("sign-up-google-first", { scope: page3 });
    await useGoogle(page3).click();
    await page3.getByRole("heading", { name: "Welcome" }).waitFor();
    ok("a new Google address lands on a choice, signed in to nothing yet", (await page3.evaluate(() => location.hash)) === "#/start" && (await page3.evaluate(() => localStorage.getItem("physio.session"))) === null && mock.state.clinics.size === clinicsBefore);
    ok("it is told which address it used, and is offered no clinic it was not invited to", (await page3.locator(".page").innerText()).includes("stranger@example.com") && (await page3.getByRole("heading", { name: /^Join / }).count()) === 0);
    await screen("google-start", { scope: page3, tabs: 3 });
    await page3.getByRole("button", { name: "Use a different Google account" }).click();
    await page3.getByRole("heading", { name: "Sign in" }).waitFor();
    ok("backing out makes no account", mock.state.clinics.size === clinicsBefore && ![...mock.state.practitioners.values()].some((x) => x.email === "stranger@example.com"));

    await useGoogle(page3).click();
    await page3.getByRole("heading", { name: "Welcome" }).waitFor();
    await page3.getByLabel("Clinic name").fill("Coastline Physio");
    await page3.getByRole("button", { name: "Create my clinic" }).click();
    await page3.locator("h1.cl-date-title").waitFor();
    let who3 = await person3();
    ok("Create my clinic starts a clinic with that person as its owner, no invite code asked", who3?.role === "owner" && who3?.clinic?.name === "Coastline Physio" && who3?.name === "Sam Stranger" && who3?.google === true, JSON.stringify(who3).slice(0, 160));
    await signOut3();
    await useGoogle(page3).click();
    await page3.locator("h1.cl-date-title").waitFor();
    ok("the same Google address then simply signs in", (await person3())?.clinic?.name === "Coastline Physio" && mock.state.clinics.size === clinicsBefore + 1);
    await signOut3();

    // A password account is not opened by Google until its owner connects it.
    mock.state.googleNext = { email: email2, name: "Tom Nguyen" };
    end = watch3.allow(403, "/auth/google");
    await useGoogle(page3).click();
    await notice("already has an account with a password").waitFor();
    ok("an account made with a password is not opened by Google until its owner connects it", (await page3.evaluate(() => localStorage.getItem("physio.session"))) === null);

    // An invite link is for one address.
    mock.state.googleNext = { email: "other.person@example.com", name: "Other Person" };
    await page3.goto(link);
    await page3.getByRole("heading", { name: "Create your account" }).waitFor();
    await useGoogle(page3).click();
    await notice("different email address").waitFor();
    end();
    ok("an invite link cannot be used with another Google address", (await page3.evaluate(() => localStorage.getItem("physio.session"))) === null);

    mock.state.googleNext = { email: invited, name: "Gita Sharma" };
    await page3.goto(link);
    await page3.getByRole("heading", { name: "Create your account" }).waitFor();
    await useGoogle(page3).click();
    await page3.locator("h1.cl-date-title").waitFor();
    who3 = await person3();
    ok("the invited address joins the clinic through its link, with the name Google gave", who3?.name === "Gita Sharma" && who3?.email === invited && who3?.role === "member" && who3?.clinic?.name === "Harbourside Physio", JSON.stringify(who3).slice(0, 160));
    await signOut3();

    // An invited address that signs in without its link is offered the clinic, and may still start its own.
    mock.state.googleNext = { email: invited2, name: "Arjun Mehta" };
    await useGoogle(page3).click();
    await page3.getByRole("heading", { name: "Join Harbourside Physio" }).waitFor();
    ok("an invited address is offered the inviting clinic by name, and its own clinic as the other choice", (await page3.getByRole("heading", { name: "Or start a clinic of your own" }).count()) === 1);
    await screen("google-start-invited", { scope: page3, tabs: 3 });
    await page3.getByRole("button", { name: "Join Harbourside Physio" }).click();
    await page3.locator("h1.cl-date-title").waitFor();
    who3 = await person3();
    ok("choosing it joins that clinic as invited", who3?.email === invited2 && who3?.role === "member" && who3?.clinic?.name === "Harbourside Physio", JSON.stringify(who3).slice(0, 160));

    mock.state.googleNext = null;
    await signOut3();
    await useGoogle(page3).click();
    await notice("cancelled or refused").waitFor();
    ok("a sign-in cancelled at Google comes back with a message", true);
    const stray = watch3.take();
    ok("19 the Google person's page: no console errors or unexpected failed requests", stray.length === 0, stray.slice(0, 3).join(" | "));
  });

  await step("20 getting started and the practice patient", async () => {
    await page.goto(`${base}/physio/#/`);
    const guide = page.locator('section[aria-label="Getting started"]');
    await guide.waitFor();
    ok("Today shows the four getting-started steps", (await guide.locator("ol li").count()) === 4);
    await screen("getting-started");
    await guide.getByRole("button", { name: "Open the practice patient" }).click();
    await page.waitForFunction(() => /^#\/sessions\/[0-9a-f-]{36}/.test(location.hash));
    await page.getByText("Before you sign").first().waitFor();
    const list = (await apiGet("/patients")).patients;
    const sample = list.find((x) => x.name === "Sample Patient");
    ok("the practice patient opens on a draft note that is waiting to be signed", Boolean(sample) && /invented/.test(sample.condition || ""));
    await page.goto(`${base}/physio/#/patients/${sample.id}`);
    await heading("Sample Patient").waitFor();
    ok("its record says the details are invented", (await page.getByText("Practice patient: invented details").count()) === 1);
    await page.goto(`${base}/physio/#/`);
    await guide.waitFor();
    await guide.getByRole("button", { name: "Open the practice patient" }).click();
    await page.waitForFunction(() => /^#\/sessions\//.test(location.hash));
    ok("opening it again makes no second practice patient", (await apiGet("/patients")).patients.filter((x) => x.name === "Sample Patient").length === 1);
    await page.goto(`${base}/physio/#/`);
    await guide.waitFor();
    await guide.getByRole("button", { name: "Hide this" }).click();
    await guide.waitFor({ state: "detached" });
    await page.reload();
    await page.locator("h1.cl-date-title").waitFor();
    await page.locator('section[aria-label="Today\'s visits"]').waitFor();
    ok("once hidden, the steps stay hidden after a reload", (await guide.count()) === 0);
  });

  await step("21 feedback", async () => {
    await page.goto(`${base}/physio/#/patients`);
    await page.locator('section[aria-label="Patients"]').waitFor();
    await button("Feedback").click();
    await dialog().waitFor();
    await button("Send", dialog()).click();
    await dialog().getByText("Write a few words first.").waitFor();
    ok("empty feedback is not sent", mock.state.feedback.length === 0);
    await dialog().getByLabel("Your message").fill("The plan screen is slow to open.");
    await screen("feedback", { tabs: 3 });
    await button("Send", dialog()).click();
    await toast("feedback was sent");
    const sent = mock.state.feedback.at(-1);
    ok("feedback reaches the service with the screen it came from", sent?.body === "The plan screen is slow to open." && sent?.page === "/patients" && sent?.role === "owner", JSON.stringify(sent));
    ok("the dialog closes after sending", (await dialog().count()) === 0);
  });

  await step("22 a request that gets no answer is sent again by itself", async () => {
    await page.goto(`${base}/physio/#/`);
    await page.locator("h1.cl-date-title").waitFor();
    const call = (body) => page.evaluate(`(async () => { const { api } = await import("/physio/js/api.js"); try { return { ok: await (${body})(api) }; } catch (e) { return { failed: e.code || e.name, status: e.status }; } })()`);
    const end = watch.allow(0, "/functions/v1/physio/");
    const end503 = watch.allow(503, "/functions/v1/physio/");
    const end404 = watch.allow(404, "/patients/");

    // A read: the platform answers in the app's place twice, the third try reaches the app.
    // (A list no screen is loading at this moment, so the count is this call's alone.)
    await hook("drop", { route: "GET /formats", times: 2 });
    const asked = () => mock.state.callCounts.get("GET /formats") ?? 0;
    const before = asked();
    const read = await call("(api) => api.formats().then((list) => list.length)");
    ok("a read that was cut off twice still answers", read.ok > 0, JSON.stringify(read));
    ok("it was asked three times", asked() - before === 3, String(asked() - before));

    // A write that is safe to repeat: carried out, answer lost, sent again.
    const made = (await call("(api) => api.createPatient({ name: 'Retry Patient' }).then((p) => p.id)")).ok;
    await hook("drop", { route: "PATCH /patients/:id", when: "after" });
    const renamed = await call(`(api) => api.updatePatient(${JSON.stringify(made)}, { name: 'Retry Patient Two' }).then((p) => p.name)`);
    ok("a change whose answer was lost is sent again and lands once", renamed.ok === "Retry Patient Two", JSON.stringify(renamed));

    // A delete that was carried out before the answer was lost finds nothing the second time: that is success.
    await hook("drop", { route: "DELETE /patients/:id", when: "after" });
    const gone = await call(`(api) => api.deletePatient(${JSON.stringify(made)}).then(() => true)`);
    ok("a delete whose answer was lost counts as done", gone.ok === true, JSON.stringify(gone));
    ok("the patient is gone exactly once", !(await apiGet("/patients")).patients.some((x) => x.id === made));
    end404();

    // A write that would make a second record if repeated is never sent again.
    const count = (await apiGet("/patients")).patients.length;
    await hook("drop", { route: "POST /patients", when: "after" });
    const dup = await call("(api) => api.createPatient({ name: 'Only Once' }).then((p) => p.id)");
    ok("adding a patient is not repeated: the person is told the answer did not arrive", dup.failed === "offline" && dup.status === 0, JSON.stringify(dup));
    await hook("drop", { route: "POST /patients" });
    const refused = await call("(api) => api.createPatient({ name: 'Never Made' }).then((p) => p.id)");
    ok("nor is it repeated when the platform answers in the app's place", refused.failed === "no_answer" && refused.status === 503, JSON.stringify(refused));
    ok("so one patient was added, not two", (await apiGet("/patients")).patients.length === count + 1);
    end();
    end503();
    await hook("reset");
  });

  await step("23 policies, the whole-clinic download and closing the clinic", async () => {
    for (const [path, title] of [["/physio/data", "Where your data goes"], ["/physio/privacy", "Privacy policy"], ["/physio/terms", "Terms of use"]]) {
      const res = await fetch(base + path);
      const text = await res.text();
      ok(`${path} is served and says it is the pilot version`, res.status === 200 && text.includes(`<h1>${title}</h1>`) && text.includes("Pilot version"), String(res.status));
    }
    const doc = await ctx.newPage();
    await doc.goto(`${base}/physio/data`);
    await doc.getByRole("heading", { name: "Where your data goes" }).waitFor();
    const said = await doc.locator("main").innerText();
    ok("the data page says records are stored in Australia and processed overseas", /Stored in Australia/.test(said) && /Processed overseas/.test(said) && !/data stays in Australia/i.test(said));
    ok("the data page fits the screen", await doc.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await doc.close();

    await page.goto(`${base}/physio/#/clinic`);
    const card = page.locator('section[aria-label="Your clinic\'s data"]');
    await card.waitFor();
    ok("the owner's data card links to the three policy pages", (await card.locator('a[href^="/physio/"]').count()) === 3);
    const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Download everything" }).click()]);
    await toast("All records downloaded");
    const file = JSON.parse(await (await import("node:fs/promises")).readFile(await download.path(), "utf8"));
    ok("the download is one file named after the clinic", /-all-records\.json$/.test(download.suggestedFilename()), download.suggestedFilename());
    ok("it holds the clinic, its people and every patient with their sessions", file.clinic?.name === "Harbourside Physio" && file.people.length >= 2 && file.patients.some((x) => x.patient.name === patientName && x.sessions.length >= 2), `${file.patients?.length} patients`);
    ok("every patient of the clinic is in it", file.patients.length === [...mock.state.patients.values()].filter((x) => x.clinic_id === [...mock.state.clinics.values()].find((c) => c.name === "Harbourside Physio").id).length);

    await card.getByRole("button", { name: "Close the clinic" }).click();
    await dialog().waitFor();
    const destroy = button("Delete everything", dialog());
    ok("nothing can be deleted until the clinic's name is typed", await destroy.isDisabled());
    await dialog().getByRole("textbox").fill("Harbourside");
    ok("a partly typed name is not enough", await destroy.isDisabled());
    await screen("close-clinic", { tabs: 3 });
    await button("Keep the clinic", dialog()).click();
    ok("backing out closes nothing", [...mock.state.clinics.values()].some((c) => c.name === "Harbourside Physio"));
    await card.getByRole("button", { name: "Close the clinic" }).click();
    await dialog().getByRole("textbox").fill("harbourside physio");
    await destroy.click();
    await heading("Sign in").waitFor();
    await page.getByText("The clinic was closed and everything in it was deleted.").waitFor();
    ok("closing the clinic signs the owner out and says what happened", (await hash()) === "#/login");
    ok("the clinic, its patients and its people are gone", ![...mock.state.clinics.values()].some((c) => c.name === "Harbourside Physio") && ![...mock.state.patients.values()].some((x) => x.name === patientName) && ![...mock.state.practitioners.values()].some((x) => x.email === email));
    ok("the sign-in screen links to the policies", (await page.locator(".cl-policies a").count()) === 3);
  });

  for (const c of contexts) await c.close().catch(() => {});
  await mock.close();
}
