// A stand-in for the real backend, used by the browser tests. It serves the app's
// files and answers the same API routes from memory, so the whole interface can be
// exercised without spending speech or language-model credits. It also inspects every
// audio chunk the browser sends, because the real speech service rejects anything
// that is not a short, valid WAV file.

import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const PUBLIC = fileURLToPath(new URL("../../public/", import.meta.url));

// Serve the app under the same security headers as production (vercel.json), so a
// Content-Security-Policy that would break the live site breaks the tests first.
const vercel = JSON.parse(await readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
const SECURITY_HEADERS = Object.fromEntries(vercel.headers.find((h) => h.source === "/(.*)").headers.map((h) => [h.key, h.value]));
export const ACCESS_CODE = "TEST-CODE-0001";

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};

const CONSENT_EN = {
  title: "Permission to record this consultation",
  intro: "Your doctor would like to use an AI tool to help write the notes of this visit.",
  points: [
    "With your permission, the conversation between you and your doctor will be recorded as audio.",
    "The audio is sent securely to a speech-to-text service and turned into written text. This app does not keep the audio.",
    "The AI tool prepares draft notes from that text. Your doctor reads and corrects them before they are used.",
    "The written notes are stored securely as part of your medical record.",
    "You can say no. Your treatment will be exactly the same.",
    "You can ask to stop the recording at any time, and you can ask for the notes of this recording to be deleted.",
  ],
  question: "Do you agree to this consultation being recorded?",
  agree: "Yes, I agree",
  decline: "No, do not record",
};

const CONSENT_HI = {
  title: "इस परामर्श को रिकॉर्ड करने की अनुमति",
  intro: "आपके डॉक्टर इस विजिट की नोट्स लिखने में मदद के लिए एक AI टूल का इस्तेमाल करना चाहते हैं।",
  points: [
    "आपकी अनुमति से, आपके और आपके डॉक्टर के बीच की बातचीत को ऑडियो के रूप में रिकॉर्ड किया जाएगा।",
    "ऑडियो को सुरक्षित रूप से एक स्पीच-टू-टेक्स्ट सेवा में भेजा जाता है और लिखित टेक्स्ट में बदल दिया जाता है। यह ऐप ऑडियो को सेव नहीं करता।",
    "AI टूल उस टेक्स्ट से ड्राफ्ट नोट्स तैयार करता है। आपके डॉक्टर इनका इस्तेमाल करने से पहले इन्हें पढ़ते और सही करते हैं।",
    "लिखी हुई नोट्स को आपके मेडिकल रिकॉर्ड के हिस्से के रूप में सुरक्षित रूप से स्टोर किया जाता है।",
    "आप मना कर सकते हैं। आपका इलाज बिल्कुल वैसा ही रहेगा।",
    "आप किसी भी समय रिकॉर्डिंग रोकने के लिए कह सकते हैं, और आप इस रिकॉर्डिंग की नोट्स को डिलीट करने के लिए भी कह सकते हैं।",
  ],
  question: "क्या आप इस परामर्श को रिकॉर्ड किए जाने के लिए सहमत हैं?",
  agree: "हाँ, मैं सहमत हूँ",
  decline: "नहीं, रिकॉर्ड न करें",
};

const SPOKEN = [
  "नमस्ते, बैठिए, बताइए क्या तकलीफ है?\nDoctor साहब, 3 दिन से बुखार आ रहा है और गले में बहुत दर्द है, खांसी भी है।",
  "बुखार कितना रहता है? और कोई दवा ली है?\n101, 102 तक जाता है। कल रात एक paracetamol ली थी। मुझे sugar भी है, metformin लेती हूँ।",
  "ठीक है। गला लाल है और tonsil सूजे हुए हैं। यह गले का infection है। मैं azithromycin 500 mg लिख रहा हूँ, दिन में 1 बार, 3 दिन तक।",
  "बुखार के लिए paracetamol 650, दिन में 3 बार, खाने के बाद। गुनगुने पानी से गरारे कीजिए और ठंडा पानी मत पीजिए।",
];

const NOTE = {
  chief_complaint: "Fever for 3 days with sore throat and cough",
  history_of_present_illness: "Fever for 3 days, reaching 101 to 102. Sore throat and cough. Took one paracetamol last night.",
  past_history: "Diabetes.",
  medications_and_allergies: "Metformin for diabetes.",
  examination: "Throat red, tonsils swollen.",
  investigations_reviewed: "",
  assessment: "Throat infection",
  plan: {
    medications: [
      { name: "Azithromycin", dose: "500 mg", frequency: "once a day", duration: "3 days", instructions: "" },
      { name: "Paracetamol", dose: "650 mg", frequency: "3 times a day", duration: "", instructions: "after food" },
    ],
    investigations: [],
    advice: ["Gargle with warm water", "Avoid cold water", "Return at once if there is no relief in 3 days or breathing becomes difficult"],
    follow_up: "",
    referral: "",
  },
  needs_review: ["Paracetamol duration was not stated."],
};

const SUMMARY_EN = {
  summary: "You have a throat infection with fever and cough for 3 days. The doctor found your throat red and your tonsils swollen.",
  medicines: [
    { name: "Azithromycin 500 mg", how_to_take: "once a day", duration: "3 days", purpose: "for the throat infection" },
    { name: "Paracetamol 650 mg", how_to_take: "3 times a day after food", duration: "", purpose: "for fever" },
  ],
  tests: [],
  do: ["Gargle with warm water"],
  avoid: ["Cold water"],
  warning_signs: ["No relief in 3 days", "Difficulty breathing"],
  follow_up: "",
};

const LOCAL = {
  "hi-IN": {
    labels: {
      title: "आपकी विज़िट का सार", summary: "हमने क्या बात की", medicines: "आपकी दवाइयाँ", how_to_take: "कैसे लें", duration: "कितने दिन",
      purpose: "किस लिए", tests: "जाँचें जो करानी हैं", do: "क्या करें", avoid: "क्या न करें", warning_signs: "ऐसा हो तो तुरंत डॉक्टर को दिखाएँ",
      follow_up: "अगली विज़िट", disclaimer: "यह सार एक AI टूल की मदद से बना है और आपके डॉक्टर ने इसे जाँचा है। कुछ समझ न आए तो डॉक्टर से पूछें।",
    },
    summary: {
      summary: "आपको 3 दिन से गले का इन्फेक्शन, बुखार और खांसी है। डॉक्टर ने देखा कि आपका गला लाल है और टॉन्सिल सूजे हुए हैं।",
      medicines: [
        { name: "Azithromycin 500 mg", how_to_take: "दिन में 1 बार", duration: "3 दिन", purpose: "गले के इन्फेक्शन के लिए" },
        { name: "Paracetamol 650 mg", how_to_take: "दिन में 3 बार, खाने के बाद", duration: "", purpose: "बुखार के लिए" },
      ],
      tests: [], do: ["गुनगुने पानी से गरारे करें"], avoid: ["ठंडा पानी"], warning_signs: ["3 दिन में आराम न हो", "साँस लेने में तकलीफ़ हो"], follow_up: "",
    },
  },
  "ta-IN": {
    labels: {
      title: "உங்கள் வருகையின் சுருக்கம்", summary: "நாம் பேசியது", medicines: "உங்கள் மருந்துகள்", how_to_take: "எப்படி எடுப்பது", duration: "எத்தனை நாள்",
      purpose: "எதற்காக", tests: "செய்ய வேண்டிய பரிசோதனைகள்", do: "செய்ய வேண்டியவை", avoid: "தவிர்க்க வேண்டியவை", warning_signs: "இப்படி இருந்தால் உடனே மருத்துவரைப் பாருங்கள்",
      follow_up: "அடுத்த வருகை", disclaimer: "இந்தச் சுருக்கம் AI கருவியின் உதவியுடன் தயாரிக்கப்பட்டு உங்கள் மருத்துவரால் சரிபார்க்கப்பட்டது.",
    },
    summary: {
      summary: "உங்களுக்கு 3 நாட்களாக தொண்டை தொற்று, காய்ச்சல் மற்றும் இருமல் உள்ளது.",
      medicines: [
        { name: "Azithromycin 500 mg", how_to_take: "ஒரு நாளைக்கு 1 முறை", duration: "3 நாட்கள்", purpose: "தொண்டை தொற்றுக்கு" },
        { name: "Paracetamol 650 mg", how_to_take: "ஒரு நாளைக்கு 3 முறை, சாப்பிட்ட பிறகு", duration: "", purpose: "காய்ச்சலுக்கு" },
      ],
      tests: [], do: ["வெதுவெதுப்பான நீரில் வாய் கொப்பளிக்கவும்"], avoid: ["குளிர்ந்த நீர்"], warning_signs: ["3 நாட்களில் குணமாகவில்லை என்றால்", "மூச்சு விட சிரமம் இருந்தால்"], follow_up: "",
    },
  },
};

const ENGLISH_LABELS = {
  title: "Summary of your consultation with the doctor", summary: "Your health problem", medicines: "Your medicines", how_to_take: "How to take", duration: "For how long",
  purpose: "What it is for", tests: "Tests to get done", do: "What to do", avoid: "What to avoid", warning_signs: "See the doctor at once if this happens",
  follow_up: "When to come back", disclaimer: "This summary was prepared with an AI tool and checked by your doctor. If anything is unclear, ask your doctor.",
};

/** A second of silence as WAV, standing in for read-aloud audio. */
function silentWavBase64() {
  const pcm = Buffer.alloc(8000 * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + pcm.length, 4); head.write("WAVE", 8); head.write("fmt ", 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]).toString("base64");
}

/** Check an uploaded chunk the way the speech service would. Returns a description or throws. */
export function inspectWav(buf) {
  if (buf.length < 44) throw new Error("chunk is smaller than a WAV header");
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("chunk is not a WAV file");
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  if (dataBytes !== buf.length - 44) throw new Error(`WAV header says ${dataBytes} data bytes but ${buf.length - 44} were sent`);
  const seconds = dataBytes / (sampleRate * channels * (bits / 8));
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
  return { channels, sampleRate, bits, seconds, bytes: buf.length, peak: peak / 32768 };
}

export function startMockServer({ port = 0 } = {}) {
  const state = {
    encounters: new Map(),
    segments: new Map(),
    chunks: [],           // every transcribe request, with its inspection result
    failTranscribe: [],   // statuses to return for upcoming transcribe calls, e.g. [503, 503]
    calls: [],            // "METHOD /path" log
    deleted: [],
  };

  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const fail = (res, status, code, message) => json(res, status, { error: { code, message } });
  const body = (req) => new Promise((resolve) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
  });
  const now = () => new Date().toISOString();
  const touch = (e) => { e.updated_at = now(); return e; };
  const segmentsOf = (id) => [...(state.segments.get(id) ?? new Map()).values()].sort((a, b) => a.seq - b.seq);

  async function api(req, res, url) {
    const route = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
    const [head, id, action] = route;
    const method = req.method;
    state.calls.push(`${method} /${route.join("/")}`);

    if (head === "health") return json(res, 200, { ok: true, service: "mock" });
    if (head === "__state") {
      return json(res, 200, {
        chunks: state.chunks, calls: state.calls, deleted: state.deleted,
        encounters: [...state.encounters.values()], segments: Object.fromEntries([...state.segments].map(([k]) => [k, segmentsOf(k)])),
      });
    }
    if (head === "__fail") {
      state.failTranscribe = (url.searchParams.get("statuses") ?? "").split(",").filter(Boolean).map(Number);
      return json(res, 200, { ok: true });
    }

    if ((req.headers["x-access-code"] ?? "").toUpperCase() !== ACCESS_CODE) {
      return fail(res, 401, "bad_access_code", "That access code is not correct.");
    }
    if (head === "login" && method === "POST") return json(res, 200, { ok: true });

    if (head === "consent") {
      const lang = url.searchParams.get("lang");
      if (id === "audio") return json(res, 200, { audio_base64: silentWavBase64(), mime: "audio/wav", cached: true });
      const translated = lang === "hi-IN" || lang === "en-IN";
      return json(res, 200, {
        language: lang, version: "test-v1", content: lang === "hi-IN" ? CONSENT_HI : CONSENT_EN, source: "mock",
        translated, english: CONSENT_EN, can_read_aloud: translated,
      });
    }

    if (head === "tts" && method === "POST") return json(res, 200, { parts: [{ audio_base64: silentWavBase64(), mime: "audio/wav" }] });

    if (head !== "encounters") return fail(res, 404, "not_found", "No such endpoint.");

    if (!id && method === "POST") {
      const b = JSON.parse((await body(req)).toString() || "{}");
      if (b.consent?.given !== true) return fail(res, 403, "consent_required", "A consultation can only be recorded after the patient has agreed.");
      if (!b.patient_label) return fail(res, 400, "bad_request", "Enter the patient's name or ID.");
      const e = {
        id: randomUUID(), created_at: now(), updated_at: now(), clinician_name: b.clinician_name ?? "", patient_label: b.patient_label,
        patient_age: b.patient_age || null, patient_sex: b.patient_sex || null, spoken_language: b.spoken_language ?? "unknown",
        summary_language: b.summary_language ?? b.consent.language, status: "consented", duration_seconds: 0, clinician_note: null,
        patient_summary_en: null, patient_summary_local: null, patient_summary_language: null, consent_given: true, consent_at: now(),
        consent_method: b.consent.method, consent_language: b.consent.language, consent_text_version: "test-v1", finalised_at: null,
      };
      state.encounters.set(e.id, e);
      state.segments.set(e.id, new Map());
      return json(res, 201, { encounter: e });
    }
    if (!id && method === "GET") {
      const list = [...state.encounters.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
      return json(res, 200, { encounters: list });
    }

    const e = state.encounters.get(id);
    if (!e) return fail(res, 404, "not_found", "That consultation does not exist. It may have been deleted.");

    if (!action && method === "GET") {
      const segments = segmentsOf(id);
      return json(res, 200, { encounter: e, segments, transcript: segments.map((s) => s.text).filter(Boolean).join("\n") });
    }
    if (!action && method === "PATCH") {
      const b = JSON.parse((await body(req)).toString() || "{}");
      for (const key of ["clinician_note", "patient_summary_en", "patient_summary_local", "summary_language", "duration_seconds", "status"]) {
        if (key in b) e[key] = b[key];
      }
      if (b.clinician_note) {
        e.clinician_note.plan.advice = e.clinician_note.plan.advice.filter(Boolean);
        e.clinician_note.plan.investigations = e.clinician_note.plan.investigations.filter(Boolean);
      }
      if (b.status) e.finalised_at = b.status === "finalised" ? now() : null;
      return json(res, 200, { encounter: touch(e) });
    }
    if (!action && method === "DELETE") {
      state.encounters.delete(id);
      state.segments.delete(id);
      state.deleted.push({ id, reason: url.searchParams.get("reason") });
      return json(res, 200, { deleted: true });
    }
    if (action === "transcribe" && method === "POST") {
      const audio = await body(req);
      const seq = Number(url.searchParams.get("seq"));
      const record = { encounter: id, seq, start: Number(url.searchParams.get("start")), dur: Number(url.searchParams.get("dur")),
        lang: url.searchParams.get("lang"), contentType: req.headers["content-type"], ok: false };
      try {
        Object.assign(record, inspectWav(audio));
        if (record.seconds > 30) throw new Error(`chunk is ${record.seconds.toFixed(1)} s, over the 30 s limit`);
        record.ok = true;
      } catch (err) {
        record.error = err.message;
      }
      const forced = state.failTranscribe.shift();
      if (forced) {
        record.forcedStatus = forced;
        state.chunks.push(record);
        return fail(res, forced, forced === 402 ? "credits_exhausted" : "upstream_error", forced === 402 ? "The Sarvam AI account has run out of credits." : "Speech-to-text failed.");
      }
      state.chunks.push(record);
      if (!record.ok) return fail(res, 400, "bad_request", record.error);
      const text = SPOKEN[seq % SPOKEN.length];
      state.segments.get(id).set(seq, { seq, text, language_code: "hi-IN", start_seconds: record.start, duration_seconds: record.dur });
      if (e.status === "consented") e.status = "recording";
      e.duration_seconds = Math.max(e.duration_seconds, record.start + record.dur);
      touch(e);
      return json(res, 200, { seq, text, language_code: "hi-IN" });
    }
    if (action === "summarise" && method === "POST") {
      const segments = segmentsOf(id);
      if (!segments.length) return fail(res, 422, "transcript_too_short", "There is not enough speech in this recording to write a note.");
      await new Promise((r) => setTimeout(r, 600));
      Object.assign(e, { clinician_note: structuredClone(NOTE), patient_summary_en: structuredClone(SUMMARY_EN), patient_summary_local: null, status: "summarised" });
      return json(res, 200, { encounter: touch(e), is_consultation: true, transcript: segments.map((s) => s.text).join("\n") });
    }
    if (action === "patient-summary" && method === "POST") {
      const b = JSON.parse((await body(req)).toString() || "{}");
      const lang = b.language ?? e.summary_language;
      if (b.patient_summary_en) e.patient_summary_en = b.patient_summary_en;
      await new Promise((r) => setTimeout(r, 400));
      const canned = LOCAL[lang];
      e.patient_summary_local = canned
        ? { language: lang, labels: canned.labels, summary: structuredClone(canned.summary), warnings: [], model: "mock" }
        : { language: lang, labels: ENGLISH_LABELS, summary: structuredClone(e.patient_summary_en), warnings: lang === "en-IN" ? [] : ['"medicines" check: this is mock data, not a real translation.'], model: "mock" };
      e.patient_summary_language = lang;
      e.summary_language = lang;
      return json(res, 200, { encounter: touch(e) });
    }
    return fail(res, 404, "not_found", "No such endpoint.");
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname.startsWith("/api")) return await api(req, res, url);
      if (url.pathname === "/config.js") {
        // Point the app at this mock instead of the real backend.
        res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" });
        return res.end('export const API_BASE = "/api";\nexport const APP_VERSION = "mock";\n');
      }
      let path = normalize(decodeURIComponent(url.pathname));
      if (path.endsWith("/")) path += "index.html";
      const file = join(PUBLIC, path);
      if (!file.startsWith(PUBLIC)) throw new Error("outside public");
      const data = await readFile(file);
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(data);
    } catch (err) {
      if (!res.headersSent) res.writeHead(err.code === "ENOENT" || err.code === "EISDIR" ? 404 : 500, { "content-type": "text/plain" });
      res.end(String(err.message));
    }
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startMockServer({ port: Number(process.env.PORT) || 4173 });
  console.log(`AI Scribe with a mock backend: ${url}  (access code ${ACCESS_CODE})`);
}
