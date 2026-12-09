// The browser and the backend each carry the language list. They must not drift apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LANGUAGES as backend } from "../../supabase/functions/scribe/languages.ts";
import { LANGUAGES as browser, getLanguage, languageLabel } from "../../public/js/lib/languages.js";

test("browser and backend language lists are identical", () => {
  assert.deepEqual(browser, backend);
});

test("languageLabel", () => {
  assert.equal(languageLabel("hi-IN"), "हिन्दी (Hindi)");
  assert.equal(languageLabel("en-IN"), "English");
  assert.equal(languageLabel("unknown"), "Detect automatically");
  assert.equal(getLanguage("ta-IN").name, "Tamil");
});
