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
    await hook("fail", { route: "POST /sessions", status: 429, code: "daily_limit", message: "You have reached today's limit for drafting (400 a day). It resets at midnight UTC." });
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
    await hook("fail", { route: "POST /sessions/:id/transcribe", status: 429, code: "daily_limit", message: "You have reached today's limit for recorded audio (8 hours). It resets at midnight UTC." });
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

  for (const c of contexts) await c.close().catch(() => {});
  await mock.close();
}
