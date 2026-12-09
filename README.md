# AI Scribe

Records a doctor and patient consultation **with the patient's consent**, writes the
doctor's note in English, and writes a summary the patient can read (or listen to) in
their own language. Works in the 22 scheduled Indian languages and English.

**Live prototype:** https://ai-scribe-alpha-nine.vercel.app (needs the clinic access code)

| Sign in | Consent | Stamped | Recording | Doctor's note | Patient summary |
|---|---|---|---|---|---|
| ![](docs/screenshots/01-sign-in.png) | ![](docs/screenshots/03-consent-hindi.png) | ![](docs/screenshots/05-consent-stamped.png) | ![](docs/screenshots/07-recording-live.png) | ![](docs/screenshots/10-note.png) | ![](docs/screenshots/11-patient-summary-hindi.png) |

> **Prototype, not a medical device.** Notes are AI drafts that a doctor must check.
> Use test conversations until the clinic has reviewed privacy, consent and data
> protection requirements (see [Before real patients](#before-real-patients)).

## What a consultation looks like

1. **Patient details.** Name or ID, age, sex, and the patient's language.
2. **Consent.** The patient reads the consent statement in their language, or has it
   read aloud. Recording is locked until they tap "Yes, I agree" (or the doctor confirms
   they agreed aloud). Refusing saves nothing at all.
3. **Recording.** The phone or laptop listens. The transcript appears a few seconds
   behind the conversation. Pause, resume, or stop and delete if the patient changes
   their mind.
4. **Doctor's note.** A structured draft in English: complaint, history, examination,
   assessment, medicines, investigations, advice, follow-up. Anything the AI was unsure
   of is highlighted for checking. Every field is editable. "Mark as checked and final"
   locks it.
5. **Patient summary.** Plain-language summary in the patient's language with medicines,
   what to do, what to avoid and warning signs. Read aloud, share on WhatsApp, copy or
   print. Switch to any other language in one tap.

## How it works

```
 Browser (public/)                Supabase edge function              Sarvam AI
 ─────────────────                (supabase/functions/scribe)         ─────────
 microphone
   │ 16 kHz mono, cut at pauses
   │ into chunks of ≤ 27 s
   ├── WAV chunk ───────────────▶ check access code ───────────────▶ speech-to-text
   │                              save text (never the audio) ◀───── (saaras:v4, code-mixed)
   ◀── text of that chunk ───────
   │
   ├── "write the note" ────────▶ transcript ──────────────────────▶ sarvam-105b
   │                              validate + save ◀────────────────── note + summary (JSON)
   ├── "summary in Tamil" ──────▶ English summary ─────────────────▶ sarvam-105b
   ◀── note, summary ────────────  check nothing was lost in translation
```

- **Frontend:** plain HTML, CSS and JavaScript modules in `public/`. No build step. Hosted
  on Vercel; every push to `main` deploys.
- **Backend:** one Supabase Edge Function (`supabase/functions/scribe`). It is the only
  thing that can touch the database or the Sarvam key.
- **Database:** Supabase Postgres in Mumbai (`ap-south-1`). Row level security is on for
  every table with no policies, so nothing is readable from a browser.
- **Speech and language models:** [Sarvam AI](https://www.sarvam.ai). Speech-to-text is
  `saaras:v4` in code-mixed mode, which keeps English medical words such as
  "azithromycin 500 mg" in English letters inside Indian-language text. Notes are written
  by `sarvam-105b`. If an `ANTHROPIC_API_KEY` secret is added to the edge function, notes
  are written by Claude instead and Sarvam becomes the fallback.

## Privacy and consent, by design

- **No consent, no record.** The database refuses a consultation row without consent
  (`check (consent_given)`), the backend refuses to create one, and the app has no
  record button until consent is given. Each consultation stores when consent was given,
  how (patient tapped, or verbal and confirmed by the doctor), in which language and
  which version of the wording.
- **Audio is never stored.** Each chunk goes to the speech service and is dropped. Only
  the text is kept.
- **Withdrawal.** "The patient changed their mind" stops the recording and deletes the
  consultation and transcript. Any consultation can be deleted later too. An audit log
  keeps the event (not the content).
- **Secrets stay on the server.** The Sarvam key and the access code are in Supabase
  Vault (encrypted). The browser holds only the access code the doctor typed.
- **The AI is told not to invent.** The prompt forbids adding symptoms, diagnoses,
  medicines or doses that were not said, and asks for `[?]` plus a "check this" line
  whenever a word is unclear.
- **Translations are checked mechanically.** After translating the patient summary the
  backend verifies that every medicine name, every number and every list item survived,
  and shows a warning to the doctor if not.

## Languages

Hindi, Bengali, Tamil, Telugu, Marathi, Gujarati, Kannada, Malayalam, Punjabi, Odia,
Assamese, Urdu, Nepali, Konkani, Kashmiri, Sindhi, Sanskrit, Santali, Manipuri, Bodo,
Maithili, Dogri and English. Read-aloud is available for the first ten and English.

Consent wording in each language is machine translated from the English master in
`supabase/functions/scribe/consent.ts` the first time it is needed, then cached. Have a
native speaker review each language before using it with patients.

## Repository layout

```
public/                     the web app (deployed by Vercel as-is)
  js/lib/                   pure logic: audio chunking, upload queue, formatting
  js/screens/               sign-in, home, patient details, consent, recording, visit
  js/recorder.js            microphone capture
supabase/functions/scribe/  the backend
  index.ts                  routes
  prompts.ts                prompts, output shapes, translation safety checks
  consent.ts                consent wording (English master) and version
  sarvam.ts, llm.ts         speech, language model and text-to-speech clients
  fixtures.ts               scripted consultations for the self test
supabase/migrations/        database schema
tests/                      unit, browser and backend tests (see docs/TESTING.md)
vercel.json                 hosting settings and security headers
```

## Tests

```bash
cd tests
npm test                 # 77 unit tests, needs only Node 22.18 or newer
npm install --no-save playwright && npm run test:e2e   # Chrome with a fake microphone
SCRIBE_API_BASE=... SCRIBE_ACCESS_CODE=... npm run test:api   # smoke test a live backend
```

The backend also has a built-in self test that speaks scripted Hindi, Tamil and English
consultations with synthetic voices and pushes them through the real pipeline. See
[docs/TESTING.md](docs/TESTING.md) for what each layer covers and the latest results.

To click around locally without spending credits:

```bash
node tests/e2e/mock-server.mjs     # http://127.0.0.1:4173, access code TEST-CODE-0001
```

## Changing and deploying

- **App:** edit files in `public/`, push to `main`. Vercel deploys in under a minute.
- **Backend:** edit `supabase/functions/scribe/`, push, then deploy with the Supabase CLI
  (`supabase functions deploy scribe --no-verify-jwt --project-ref tqrzsbzvcqfmpoyqnhlp`).
  The currently deployed function is a one-line loader that imports `index.ts` from this
  repository at a pinned commit, so what runs is exactly what is in git.
- **Database:** add a file to `supabase/migrations/` and apply it.

### Settings

| Where | Name | What |
|---|---|---|
| Supabase Vault | `sarvam_api_key` | Sarvam AI key. Replace with `select vault.update_secret(id, 'new key')`. |
| Supabase Vault | `access_code` | Clinic access code typed at sign-in. Change it the same way. |
| Supabase Vault | `selftest_token` | Token for the `/selftest` endpoint. |
| Edge function secret (optional) | `ANTHROPIC_API_KEY` | Use Claude to write notes. `ANTHROPIC_MODEL` overrides the model. |

## Costs

At Sarvam's published pay-as-you-go prices in December 2026, speech-to-text is about
₹0.49 per minute of audio and the language-model calls for one consultation cost a few
paise. A ten-minute consultation is roughly ₹5. Read-aloud costs about ₹3 per 1,000
characters and is only spent when someone taps the button. If credits run out, the app
says so on the recording screen and keeps the audio on the device until it can be sent.

## Known limits

- **Speakers are not labelled.** The transcript is one stream; the model works out who
  said what from context. Sarvam's batch API can label speakers and could be added for
  long recordings.
- **One shared access code.** Everyone with the code sees every consultation. Real use
  needs individual accounts and per-doctor access.
- **The screen must stay on.** Phone browsers stop the microphone when the screen locks
  or the app goes to the background. The app keeps the screen awake and warns about this.
- **Quality varies by language.** Hindi, Tamil and English were tested end to end. The
  smaller languages depend on Sarvam's models and have not been checked by speakers.
- **Machine-translated consent text** needs review by native speakers.

## Before real patients

This prototype was built to show the idea working. Before it hears a real consultation:

1. Get the consent wording and flow reviewed against the Digital Personal Data Protection
   Act, 2023 and your state medical council's guidance, and translated by people.
2. Sign data processing terms with Sarvam AI and Supabase, and confirm where audio and
   text are processed and how long Sarvam retains them.
3. Replace the shared access code with individual logins and an access log.
4. Decide a retention period and delete consultations automatically after it.
5. Have clinicians compare notes with recordings across your common languages and
   specialties, and measure what the model gets wrong.

## Prior art

Open-source scribes reviewed before building: [OpenScribe](https://github.com/Pl4tt/OpenScribe)
(Whisper plus Claude, MIT), [FreeScribe](https://github.com/ClinicianFOCUS/FreeScribe) and
[AI-Scribe](https://github.com/1984Doc/AI-Scribe) (local Whisper plus a local model),
Berta (Alberta Health Services), [Open Medical Scribe](https://github.com/BirgerMoell/open-medical-scribe)
and [scribe](https://github.com/jfgonsalves/scribe). All follow the same pattern (record,
transcribe, summarise) and all are built around English. For Indian languages the open
option is [AI4Bharat IndicConformer](https://github.com/AI4Bharat/IndicConformerASR), which
needs a GPU server; this prototype uses Sarvam's hosted models instead so that it can run
on free hosting.

## Third-party pieces

Preact and htm (MIT and Apache-2.0) and the Atkinson Hyperlegible Next typeface (SIL Open
Font License) are bundled in `public/vendor` and `public/fonts`. Details are in
`public/vendor/THIRD-PARTY.txt`.
