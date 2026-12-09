// Chooses the language model for note writing.
//   - Default: Sarvam's sarvam-105b (same key as speech-to-text).
//   - If an ANTHROPIC_API_KEY secret is set on the edge function, Claude is used
//     instead, and Sarvam remains the automatic fallback if the Claude call fails.

import { chat as sarvamChat } from "./sarvam.ts";
import { extractJson, HttpError } from "./util.ts";

export interface JsonResult {
  data: unknown;
  provider: "sarvam" | "anthropic";
  model: string;
}

const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";

export function activeProvider(): "sarvam" | "anthropic" {
  return Deno.env.get("ANTHROPIC_API_KEY") ? "anthropic" : "sarvam";
}

async function anthropicChat(system: string, user: string, maxTokens: number): Promise<{ content: string; model: string }> {
  const key = Deno.env.get("ANTHROPIC_API_KEY")!;
  const model = Deno.env.get("ANTHROPIC_MODEL") || DEFAULT_ANTHROPIC_MODEL;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new HttpError(502, "upstream_error", `Claude request failed (${res.status}). ${detail}`);
  }
  const data = await res.json();
  const content = Array.isArray(data?.content)
    ? data.content.filter((b: { type?: string }) => b?.type === "text").map((b: { text?: string }) => b.text ?? "").join("")
    : "";
  if (!content.trim()) throw new HttpError(502, "empty_model_reply", "Claude returned an empty reply.");
  return { content, model: data.model ?? model };
}

/**
 * Ask the model for a JSON object. If the reply cannot be parsed, ask once more.
 * `sarvamKey` is always required because Sarvam is the fallback.
 */
export async function generateJson(
  sarvamKey: string,
  system: string,
  user: string,
  opts: { maxTokens?: number } = {},
): Promise<JsonResult> {
  const maxTokens = opts.maxTokens ?? 4000;
  const attempts: Array<"anthropic" | "sarvam"> = activeProvider() === "anthropic" ? ["anthropic", "sarvam"] : ["sarvam", "sarvam"];
  let lastError: unknown = null;
  for (let i = 0; i < attempts.length; i++) {
    const provider = attempts[i];
    const nudge = i > 0 && attempts[0] === provider ? "\n\nReturn valid JSON only, with no text before or after it." : "";
    try {
      if (provider === "anthropic") {
        const r = await anthropicChat(system, user + nudge, maxTokens);
        return { data: extractJson(r.content), provider, model: r.model };
      }
      const r = await sarvamChat(sarvamKey, system, user + nudge, { maxTokens, json: true });
      return { data: extractJson(r.content), provider, model: r.model };
    } catch (err) {
      lastError = err;
      // Out of credits or a rejected key will not be fixed by trying again.
      if (err instanceof HttpError && ["credits_exhausted", "speech_key_rejected"].includes(err.code) && provider === "sarvam") throw err;
      console.error(`generateJson attempt ${i + 1} (${provider}) failed:`, err instanceof Error ? err.message : err);
    }
  }
  if (lastError instanceof HttpError) throw lastError;
  throw new HttpError(502, "bad_model_reply", "The language model did not return a usable reply. Try again.");
}
