// Thin client for the Sarvam AI APIs used by the scribe:
//   speech-to-text (Saaras), chat completions (sarvam-105b) and text-to-speech (Bulbul).

import { HttpError } from "./util.ts";

const BASE = "https://api.sarvam.ai";

export const STT_MODELS = ["saaras:v4", "saaras:v3"];
export const CHAT_MODEL = "sarvam-105b";
export const TTS_MODEL = "bulbul:v3";

/** Turn a failed Sarvam response into an error the app can explain to the doctor. */
async function toHttpError(res: Response, what: string): Promise<HttpError> {
  let detail = "";
  try {
    const body = await res.json();
    detail = body?.error?.message ?? body?.detail ?? JSON.stringify(body).slice(0, 300);
  } catch (_) {
    detail = (await res.text().catch(() => "")).slice(0, 300);
  }
  if (res.status === 402) {
    return new HttpError(402, "credits_exhausted", "The Sarvam AI account has run out of credits. Add credits in the Sarvam dashboard, then try again.");
  }
  if (res.status === 401 || res.status === 403) {
    return new HttpError(502, "speech_key_rejected", "Sarvam AI rejected the API key. Check the key stored for this app.");
  }
  if (res.status === 429) {
    return new HttpError(429, "rate_limited", "Sarvam AI is receiving too many requests. Wait a few seconds and try again.");
  }
  return new HttpError(502, "upstream_error", `${what} failed (${res.status}). ${detail}`);
}

export interface SttResult {
  transcript: string;
  language_code: string | null;
  language_probability: number | null;
  model: string;
  request_id: string | null;
}

/** Transcribe one audio chunk of at most 30 seconds. */
export async function speechToText(
  key: string,
  audio: Uint8Array,
  opts: { language?: string; mode?: string; mime?: string; keyterms?: string[] } = {},
): Promise<SttResult> {
  const mime = opts.mime || "audio/wav";
  const ext = mime.includes("webm") ? "webm" : mime.includes("mp4") || mime.includes("m4a") ? "m4a" : mime.includes("mpeg") ? "mp3" : mime.includes("ogg") ? "ogg" : "wav";
  let lastError: HttpError | null = null;
  for (const model of STT_MODELS) {
    const form = new FormData();
    form.append("file", new Blob([audio as unknown as BlobPart], { type: mime }), `chunk.${ext}`);
    form.append("model", model);
    form.append("mode", opts.mode || "transcribe");
    form.append("language_code", opts.language && opts.language !== "unknown" ? opts.language : "unknown");
    // Key terms are only understood by saaras:v4.
    if (opts.keyterms?.length && model === "saaras:v4") form.append("keyterms", JSON.stringify(opts.keyterms.slice(0, 50)));
    const res = await fetch(`${BASE}/speech-to-text`, {
      method: "POST",
      headers: { "api-subscription-key": key },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (res.ok) {
      const data = await res.json();
      return {
        transcript: typeof data.transcript === "string" ? data.transcript.trim() : "",
        language_code: data.language_code ?? null,
        language_probability: typeof data.language_probability === "number" ? data.language_probability : null,
        model,
        request_id: data.request_id ?? null,
      };
    }
    lastError = await toHttpError(res, "Speech-to-text");
    // Only a 400 that complains about the model is worth retrying on the older model.
    if (!(res.status === 400 && /model/i.test(lastError.message))) break;
  }
  throw lastError ?? new HttpError(502, "upstream_error", "Speech-to-text failed.");
}

export interface ChatResult {
  content: string;
  model: string;
  usage: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export async function chat(
  key: string,
  system: string,
  user: string,
  opts: { maxTokens?: number; temperature?: number; json?: boolean } = {},
): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: CHAT_MODEL,
    temperature: opts.temperature ?? 0.1,
    max_tokens: opts.maxTokens ?? 4000,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (opts.json) body.response_format = { type: "json_object" };
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw await toHttpError(res, "Note generation");
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new HttpError(502, "empty_model_reply", "The language model returned an empty reply.");
  }
  return { content, model: data.model ?? CHAT_MODEL, usage: data.usage ?? null };
}

/** Read text aloud. Returns base64 audio (mp3 by default). Text must be 2,500 characters or fewer. */
export async function textToSpeech(
  key: string,
  text: string,
  language: string,
  opts: { speaker?: string; codec?: "mp3" | "wav"; sampleRate?: number; pace?: number } = {},
): Promise<{ audioBase64: string; mime: string }> {
  const codec = opts.codec ?? "mp3";
  const body: Record<string, unknown> = {
    text,
    target_language_code: language,
    model: TTS_MODEL,
    speaker: opts.speaker ?? "priya",
    speech_sample_rate: opts.sampleRate ?? 22050,
  };
  if (codec !== "wav") body.output_audio_codec = codec;
  if (opts.pace) body.pace = opts.pace;
  const res = await fetch(`${BASE}/text-to-speech`, {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw await toHttpError(res, "Text-to-speech");
  const data = await res.json();
  const audios: unknown = data?.audios;
  if (!Array.isArray(audios) || !audios.length) {
    throw new HttpError(502, "empty_audio", "Text-to-speech returned no audio.");
  }
  return { audioBase64: audios.join(""), mime: codec === "wav" ? "audio/wav" : "audio/mpeg" };
}

/** Translate one short English line (<= 2,000 characters) with Sarvam's translation model. */
export async function translateText(
  key: string,
  input: string,
  target: string,
  opts: { speakerGender?: "Male" | "Female" } = {},
): Promise<string> {
  const body: Record<string, unknown> = {
    input,
    source_language_code: "en-IN",
    target_language_code: target,
    model: "sarvam-translate:v1",
    mode: "formal",
    numerals_format: "international",
  };
  if (opts.speakerGender) body.speaker_gender = opts.speakerGender;
  const res = await fetch(`${BASE}/translate`, {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw await toHttpError(res, "Translation");
  const data = await res.json();
  return typeof data?.translated_text === "string" ? data.translated_text.trim() : "";
}

/** One tiny request (a single output token) to see whether Sarvam accepts a key. Used by /admin/keys. */
export async function checkSarvamKey(key: string): Promise<"accepted" | "rejected" | "unknown"> {
  try {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "api-subscription-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: CHAT_MODEL, max_tokens: 1, messages: [{ role: "user", content: "Hi" }] }),
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) return "rejected";
    // 402 means the key is good but the account has no credits.
    if (res.ok || res.status === 402) return "accepted";
    return "unknown";
  } catch (_) {
    return "unknown";
  }
}
