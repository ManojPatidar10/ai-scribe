// Helpers for the physio browser test: results, the fake microphone, page watching,
// WAV checks and the accessibility audit. No dependencies beyond Playwright.

import { writeFile } from "node:fs/promises";

// ---------------------------------------------------------------- results

export const results = [];

export function check(prefix, name, condition, detail = "") {
  const pass = Boolean(condition);
  results.push({ name: `[${prefix}] ${name}`, pass, detail });
  console.log(`${pass ? "  ok  " : " FAIL "} [${prefix}] ${name}${detail && !pass ? "  (" + detail + ")" : ""}`);
  return pass;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fake microphone

/**
 * Speech-like sound for Chrome's fake microphone, 48 kHz mono: 12.1 s of a wobbling tone,
 * then 0.6 s of quiet, repeated. The recorder cuts a chunk at the first pause after 12 s,
 * so a chunk reaches the server about every 12.7 s.
 */
export async function writeFakeMicrophone(path, seconds = 120) {
  const rate = 48000;
  const samples = new Int16Array(rate * seconds);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const inBurst = t % 12.7 < 12.1;
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.1 * t);
    const voice = Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t) + 0.25 * Math.sin(2 * Math.PI * 720 * t);
    samples[i] = inBurst ? Math.round((voice * syllable * 0.3 * 32767) / 1.75) : 0;
  }
  const head = Buffer.alloc(44);
  const bytes = samples.length * 2;
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + bytes, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(bytes, 40);
  await writeFile(path, Buffer.concat([head, Buffer.from(samples.buffer)]));
}

/** Read the header of a WAV body sent by the browser. */
export function parseWav(buf) {
  if (!buf || buf.length < 44) return { ok: false, why: "shorter than a WAV header" };
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") return { ok: false, why: "not RIFF/WAVE" };
  let at = 12;
  let fmt = null;
  let dataBytes = 0;
  while (at + 8 <= buf.length) {
    const id = buf.toString("latin1", at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === "fmt ") fmt = { format: buf.readUInt16LE(at + 8), channels: buf.readUInt16LE(at + 10), rate: buf.readUInt32LE(at + 12), bits: buf.readUInt16LE(at + 22) };
    if (id === "data") {
      dataBytes = Math.min(size, buf.length - at - 8);
      break;
    }
    at += 8 + size + (size % 2);
  }
  if (!fmt) return { ok: false, why: "no fmt chunk" };
  const seconds = dataBytes / ((fmt.rate * fmt.channels * fmt.bits) / 8);
  const ok = fmt.format === 1 && fmt.channels === 1 && fmt.rate === 16000 && fmt.bits === 16 && dataBytes > 0;
  return { ok, ...fmt, seconds, why: ok ? "" : `format ${fmt.format}, ${fmt.channels} ch, ${fmt.rate} Hz, ${fmt.bits} bit` };
}

/** A few KB that call themselves an MP4. Not playable; the mock plays a placeholder back. */
export function smallVideo(size = 6 * 1024) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

// ---------------------------------------------------------------- watching a page

/**
 * Records console errors, uncaught exceptions, failed requests, HTTP errors and any
 * request whose address carries "undefined" or "null". HTTP errors a step expects are
 * allowed with `watch.allow(status, urlPart)`, which returns a function that ends it.
 */
export function watchPage(page, label) {
  const problems = [];
  const allowed = [];
  const isAllowed = (status, url) => allowed.some((a) => (a.status === null || a.status === status) && (!a.url || (a.url instanceof RegExp ? a.url.test(url) : url.includes(a.url))));
  const badSegment = (url) => {
    try {
      const u = new URL(url);
      const parts = [...u.pathname.split("/"), ...[...u.searchParams.values()], ...u.hash.split(/[/?&=#]/)];
      return parts.some((p) => p === "undefined" || p === "null");
    } catch (_) {
      return false;
    }
  };
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    const where = m.location()?.url || "";
    const status = Number((/status of (\d{3})/.exec(text) || [])[1]) || null;
    if (/^Failed to load resource/.test(text) && status && isAllowed(status, where)) return;
    // A request the step cut off on purpose (allowed with status 0) also logs a network error.
    if (/^Failed to load resource: net::/.test(text) && isAllowed(0, where)) return;
    problems.push(`${label}: console error: ${text}${where ? " at " + where : ""}`);
  });
  page.on("pageerror", (e) => problems.push(`${label}: uncaught: ${e.message}`));
  page.on("request", (r) => {
    if (badSegment(r.url())) problems.push(`${label}: request to a bad address: ${r.method()} ${r.url()}`);
  });
  page.on("requestfailed", (r) => {
    const why = r.failure()?.errorText || "";
    // Cancelled loads (a screen changed mid-request, a video element seeking) are not failures.
    if (/ERR_ABORTED/.test(why)) return;
    if (isAllowed(0, r.url())) return;
    problems.push(`${label}: request failed: ${r.method()} ${r.url()} ${why}`);
  });
  page.on("response", (r) => {
    const status = r.status();
    if (status < 400) return;
    const url = r.url();
    if (isAllowed(status, url)) return;
    problems.push(`${label}: unexpected ${status} from ${r.request().method()} ${url}`);
  });
  page.on("dialog", (d) => d.accept().catch(() => {}));
  return {
    problems,
    allow(status, url) {
      const entry = { status, url };
      allowed.push(entry);
      return () => {
        const i = allowed.indexOf(entry);
        if (i >= 0) allowed.splice(i, 1);
      };
    },
    take() {
      return problems.splice(0, problems.length);
    },
  };
}

// ---------------------------------------------------------------- accessibility audit

/**
 * Runs in the page. Returns a list of problems: unnamed inputs and buttons, small tap
 * targets, horizontal scroll, the number of visible h1 elements.
 */
function auditInPage({ minTarget, checkScroll }) {
  const shown = (el) => {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  };
  const text = (el) => (el ? (el.textContent || "").replace(/\s+/g, " ").trim() : "");
  const byIds = (ids) => ids.split(/\s+/).map((id) => text(document.getElementById(id))).filter(Boolean).join(" ");
  const tiny = (el) => {
    const r = el.getBoundingClientRect();
    return r.width <= 2 || r.height <= 2;
  };
  function nameOf(el, { contents = false } = {}) {
    const by = el.getAttribute("aria-labelledby");
    if (by && byIds(by)) return byIds(by);
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) return aria;
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map(text).filter(Boolean).join(" ");
      if (t) return t;
    }
    if (contents) {
      const t = text(el);
      if (t) return t;
      const img = el.querySelector("img[alt]");
      if (img && img.alt.trim()) return img.alt.trim();
    }
    return (el.getAttribute("title") || "").trim();
  }
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const name = nameOf(el, { contents: true }).slice(0, 40);
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    return `${tag}${cls}${name ? ' "' + name + '"' : ""}`;
  };
  const problems = [];

  // Inputs: every visible control (or a hidden one whose label is the visible target) has a name.
  for (const el of document.querySelectorAll("input, select, textarea")) {
    if (el.type === "hidden") continue;
    const target = tiny(el) ? el.closest("label") || el : el;
    if (!shown(target)) continue;
    if (!nameOf(el)) problems.push(`input without an accessible name: ${describe(el)}`);
  }
  // Buttons
  for (const el of document.querySelectorAll('button, [role="button"], summary, a.btn')) {
    if (!shown(el)) continue;
    if (!nameOf(el, { contents: true })) problems.push(`button without a name: ${describe(el)}`);
  }
  // Tap targets
  const targets = new Set();
  for (const el of document.querySelectorAll('button, a[href], select, textarea, input, summary, [role="button"]')) {
    if (el.type === "hidden") continue;
    let target = el;
    if (el.tagName === "INPUT" && (tiny(el) || el.type === "checkbox" || el.type === "radio" || el.type === "file")) target = el.closest("label") || el;
    if (!shown(target) || tiny(target)) continue;
    if (el.tagName === "A" && !el.classList.contains("btn")) {
      // A link inside a sentence is exempt (WCAG 2.5.8): inline, with other text around it.
      const display = getComputedStyle(el).display;
      const around = text(el.parentElement).length > text(el).length + 2;
      if (display === "inline" && around) continue;
    }
    targets.add(target);
  }
  for (const el of targets) {
    const r = el.getBoundingClientRect();
    if (r.width < minTarget - 0.5 || r.height < minTarget - 0.5) problems.push(`tap target ${Math.round(r.width)}x${Math.round(r.height)}: ${describe(el)}`);
  }
  // Horizontal scroll
  if (checkScroll) {
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) {
      const wide = [...document.querySelectorAll("body *")].filter((el) => shown(el) && el.getBoundingClientRect().right > doc.clientWidth + 1).slice(-3).map(describe);
      problems.push(`horizontal scroll: page is ${doc.scrollWidth}px wide in ${doc.clientWidth}px (${wide.join(", ")})`);
    }
  }
  // Headings
  const h1s = [...document.querySelectorAll("h1")].filter(shown);
  if (h1s.length !== 1) problems.push(`${h1s.length} visible h1 elements (${h1s.map((h) => text(h).slice(0, 30)).join(" | ")})`);
  return problems;
}

/** Is the focused element (or the box that wraps it) drawn with a focus ring? */
function focusInPage() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { ok: false, what: "nothing focused" };
  const ring = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const s = getComputedStyle(node);
    const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
    return outline || (s.boxShadow && s.boxShadow !== "none");
  };
  const candidates = [el, el.closest("label"), el.parentElement, el.nextElementSibling];
  const ok = candidates.some(ring) && el.matches(":focus-visible");
  const name = (el.getAttribute("aria-label") || el.textContent || el.value || "").replace(/\s+/g, " ").trim().slice(0, 30);
  return { ok, what: `${el.tagName.toLowerCase()} "${name}"` };
}

export async function audit(page, { minTarget = 44, checkScroll = true, tabs = 4 } = {}) {
  const problems = await page.evaluate(auditInPage, { minTarget, checkScroll });
  // Focus: Tab a few times from the top and look at each focused element.
  // Start from the top of the document, as after opening the screen.
  await page.evaluate(() => {
    document.activeElement?.blur?.();
    window.getSelection()?.removeAllRanges();
    const body = document.body;
    const had = body.getAttribute("tabindex");
    body.setAttribute("tabindex", "-1");
    body.focus({ preventScroll: true });
    if (had === null) body.removeAttribute("tabindex");
    else body.setAttribute("tabindex", had);
  });
  for (let i = 0; i < tabs; i++) {
    await page.keyboard.press("Tab");
    const f = await page.evaluate(focusInPage);
    if (!f.ok) problems.push(`no visible focus on Tab ${i + 1}: ${f.what}`);
  }
  await page.evaluate(() => document.activeElement?.blur?.());
  return problems;
}

/** Visible elements that are controls, for print checks. */
export function visibleControls(page) {
  return page.evaluate(() => {
    const shown = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
    return [...document.querySelectorAll("button, input, textarea, select, nav, .btn, a.back, .toast")]
      .filter(shown)
      .map((el) => el.tagName.toLowerCase() + " " + (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 30));
  });
}
