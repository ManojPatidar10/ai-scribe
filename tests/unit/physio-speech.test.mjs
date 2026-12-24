// Unit tests for the Sarvam key check (supabase/functions/scribe/sarvam.ts).
// The network is stubbed: nothing leaves this machine.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { checkSarvamKey } from "../../supabase/functions/scribe/sarvam.ts";

let realFetch;
let calls;
beforeEach(() => { realFetch = globalThis.fetch; calls = []; });
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (status) => { globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status }); }; };

test("checkSarvamKey: accepted, rejected, out of credits, unsure", async () => {
  for (const [status, want] of [[200, "accepted"], [402, "accepted"], [401, "rejected"], [403, "rejected"], [429, "unknown"], [500, "unknown"]]) {
    answer(status);
    assert.equal(await checkSarvamKey("test-key-1234"), want, String(status));
  }
  assert.match(calls[0].url, /^https:\/\/api\.sarvam\.ai\//);
  assert.equal(calls[0].init.headers["api-subscription-key"], "test-key-1234");
  assert.equal(JSON.parse(calls[0].init.body).max_tokens, 1);
});

test("checkSarvamKey: a network failure is unsure, not rejected", async () => {
  globalThis.fetch = async () => { throw new Error("offline"); };
  assert.equal(await checkSarvamKey("test-key-1234"), "unknown");
});
