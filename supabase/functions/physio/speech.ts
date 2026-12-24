// Speech to text for one audio chunk (16 kHz mono WAV, at most 30 seconds).
//
//   - Sarvam (`en-IN`), using Vault `sarvam_api_key`. This is the service in use.
//   - Soniox only when the operator sets PHYSIO_SPEECH_PROVIDER=soniox and Vault holds
//     `soniox_api_key`. Storing a Soniox key alone changes nothing. A chunk Soniox fails
//     on is reported as failed (the app keeps it and sends it again); it goes to Sarvam
//     only when PHYSIO_SPEECH_FALLBACK=sarvam, so audio never reaches a second company unasked.
//     Before switching, correct public/physio/data (it names the speech service).
//   - For test clinics in fake mode: a canned line, no paid call.
//
// The audio is passed to the speech service and never stored here. What we upload to
// Soniox is deleted again before this function returns, whether or not it worked.
//
// The Soniox client is written from their API reference and has not been run against
// the live service (no key yet), so it is small and trusts nothing: any surprise throws.

import { HttpError, parseWav } from "../scribe/util.ts";
import { speechToText } from "../scribe/sarvam.ts";
import { getSecret } from "./db.ts";
import { fakeTranscript } from "./fake.ts";

export type SpeechProvider = "soniox" | "sarvam" | "fake";

export interface TranscribeOptions {
  /** Test clinics only: answer with the canned line for chunk `seq`. */
  fake?: boolean;
  seq?: number;
}

const SONIOX_BASE = "https://api.soniox.com";
const SONIOX_BUDGET_MS = 22_000; // whole exchange; after that Sarvam gets the chunk
const SONIOX_POLL_MS = 400;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The Soniox key when the operator has chosen Soniox and stored one; otherwise null (Sarvam is used). */
async function chosenSonioxKey(): Promise<string | null> {
  if ((Deno.env.get("PHYSIO_SPEECH_PROVIDER") ?? "").trim().toLowerCase() !== "soniox") return null;
  return await getSecret("soniox_api_key");
}

/** Which speech service a chunk would go to right now. Used by /health. */
export async function activeSpeechProvider(): Promise<"soniox" | "sarvam"> {
  return (await chosenSonioxKey()) ? "soniox" : "sarvam";
}

/** True when the service in use has a key stored, so recording can work. Used by /health. */
export async function speechReady(): Promise<boolean> {
  return !!((await chosenSonioxKey()) ?? (await getSecret("sarvam_api_key")));
}

/**
 * True when the WAV holds no sound at all (every sample within a hair of zero), for
 * example a muted microphone. Such a chunk has no words, so it is not sent anywhere.
 */
function isDigitalSilence(wav: Uint8Array): boolean {
  try {
    const { pcm, bitsPerSample } = parseWav(wav);
    if (bitsPerSample !== 16) return false;
    const dv = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
      if (Math.abs(dv.getInt16(i, true)) > 48) return false; // about -57 dB of full scale
    }
    return true;
  } catch (_) {
    return false;
  }
}

function sonioxError(status: number, step: string): HttpError {
  // Only the step and the status are kept: an upstream error body could quote the audio's words.
  console.error(`soniox ${step} failed: status ${status}`);
  if (status === 402) return new HttpError(402, "credits_exhausted", "The speech service account has run out of credit. Add credit, then try again.");
  if (status === 429) return new HttpError(429, "rate_limited", "The speech service is busy. Wait a few seconds and try again.");
  return new HttpError(502, "upstream_error", `The speech service could not transcribe this audio (${step}, ${status || "no answer"}).`);
}

async function sonioxCall(key: string, method: string, path: string, deadline: number, step: string, body?: FormData | string): Promise<Record<string, unknown>> {
  const left = deadline - Date.now();
  if (left <= 250) throw sonioxError(0, `${step} timed out`);
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(SONIOX_BASE + path, { method, headers, body, signal: AbortSignal.timeout(left) });
  } catch (_) {
    throw sonioxError(0, step);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw sonioxError(res.status, step);
  }
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw sonioxError(res.status, `${step} reply`);
  return data as Record<string, unknown>;
}

async function sonioxDelete(key: string, path: string): Promise<void> {
  try {
    const res = await fetch(SONIOX_BASE + path, { method: "DELETE", headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
    await res.body?.cancel().catch(() => {});
    if (!res.ok && res.status !== 404) console.error(`soniox cleanup failed: status ${res.status}`);
  } catch (_) {
    console.error("soniox cleanup failed: no answer");
  }
}

/** Upload, transcribe, poll, read the text, then delete what was uploaded. */
async function sonioxTranscribe(key: string, wav: Uint8Array): Promise<string> {
  const deadline = Date.now() + SONIOX_BUDGET_MS;
  let fileId = "";
  let jobId = "";
  try {
    const form = new FormData();
    form.append("file", new Blob([wav as unknown as BlobPart], { type: "audio/wav" }), "chunk.wav");
    const file = await sonioxCall(key, "POST", "/v1/files", deadline, "upload", form);
    if (typeof file.id !== "string" || !file.id) throw sonioxError(0, "upload reply");
    fileId = file.id;

    const job = await sonioxCall(
      key,
      "POST",
      "/v1/transcriptions",
      deadline,
      "start",
      JSON.stringify({
        model: Deno.env.get("SONIOX_MODEL") ?? "stt-async-v6",
        file_id: fileId,
        language_hints: ["en"],
        language_hints_strict: true,
      }),
    );
    if (typeof job.id !== "string" || !job.id) throw sonioxError(0, "start reply");
    jobId = job.id;

    // The uploaded file has to stay until the job is `completed` or `error`.
    let status = job.status;
    while (status !== "completed") {
      if (status === "error") {
        console.error(`soniox job error: ${typeof job.error_type === "string" ? job.error_type.slice(0, 60) : "unknown"}`);
        throw sonioxError(0, "transcription");
      }
      if (status !== "queued" && status !== "processing") throw sonioxError(0, "status reply");
      if (Date.now() + SONIOX_POLL_MS >= deadline) throw sonioxError(0, "transcription timed out");
      await sleep(SONIOX_POLL_MS);
      const now = await sonioxCall(key, "GET", `/v1/transcriptions/${encodeURIComponent(jobId)}`, deadline, "status");
      status = now.status;
      if (status === "error") job.error_type = now.error_type;
    }

    const transcript = await sonioxCall(key, "GET", `/v1/transcriptions/${encodeURIComponent(jobId)}/transcript`, deadline, "transcript");
    return typeof transcript.text === "string" ? transcript.text.replace(/\s+/g, " ").trim() : "";
  } finally {
    const cleanup: Promise<void>[] = [];
    if (jobId) cleanup.push(sonioxDelete(key, `/v1/transcriptions/${encodeURIComponent(jobId)}`));
    if (fileId) cleanup.push(sonioxDelete(key, `/v1/files/${encodeURIComponent(fileId)}`));
    await Promise.allSettled(cleanup);
  }
}

/** One cheap authenticated request to see whether Soniox accepts a key. Used by /admin/keys. */
export async function checkSonioxKey(key: string): Promise<"accepted" | "rejected" | "unknown"> {
  try {
    const res = await fetch(`${SONIOX_BASE}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel().catch(() => {});
    if (res.ok) return "accepted";
    if (res.status === 401 || res.status === 403) return "rejected";
    return "unknown";
  } catch (_) {
    return "unknown";
  }
}

/**
 * Text for one chunk. A chunk with no speech gives an empty string, not an error.
 * Throws HttpError when no speech service could transcribe it.
 */
export async function transcribe(wav: Uint8Array, opts: TranscribeOptions = {}): Promise<{ text: string; provider: SpeechProvider }> {
  if (opts.fake) return { text: fakeTranscript(opts.seq ?? 0), provider: "fake" };

  const sonioxKey = await chosenSonioxKey();
  if (isDigitalSilence(wav)) return { text: "", provider: sonioxKey ? "soniox" : "sarvam" };

  let sonioxFailure: HttpError | null = null;
  if (sonioxKey) {
    try {
      return { text: await sonioxTranscribe(sonioxKey, wav), provider: "soniox" };
    } catch (err) {
      sonioxFailure = err instanceof HttpError ? err : sonioxError(0, "request");
    }
    // A patient's audio goes to a second company only if the operator has chosen that (PHYSIO_SPEECH_FALLBACK=sarvam).
    if ((Deno.env.get("PHYSIO_SPEECH_FALLBACK") ?? "").trim().toLowerCase() !== "sarvam") throw sonioxFailure;
  }

  const sarvamKey = await getSecret("sarvam_api_key");
  if (!sarvamKey) {
    throw sonioxFailure ?? new HttpError(500, "not_configured", "No speech service key is stored for this app.");
  }
  const result = await speechToText(sarvamKey, wav, { language: "en-IN", mode: "transcribe" });
  return { text: (result.transcript ?? "").replace(/\s+/g, " ").trim(), provider: "sarvam" };
}
