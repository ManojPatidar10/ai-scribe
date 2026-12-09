# Testing

AI Scribe is tested in four layers. Each layer covers what the others cannot.

| Layer | What it proves | Where | Needs |
|---|---|---|---|
| Unit tests | The logic is right: audio chunking, upload queue, prompts, safety checks, formatting | `tests/unit/` | Node 22.18+ |
| Browser test | The app works end to end in a real browser with a (simulated) microphone | `tests/e2e/` | Chrome, Playwright |
| Live self test | The deployed backend, the speech model and the language model work together on scripted consultations | `GET /selftest` on the backend | self-test token |
| Smoke test | A deployed backend answers correctly from any machine | `tests/api/` | access code |

No real patient audio is used anywhere. Speech for the live self test is generated with
synthetic voices from scripts in `supabase/functions/scribe/fixtures.ts`.

## 1. Unit tests

```bash
cd tests && npm test
```

77 tests, all passing (10 December 2026). They run on every push through GitHub Actions
(`.github/workflows/tests.yml`).

- **Audio** (`audio.test.mjs`): resampling keeps duration and loudness; WAV headers are
  valid; no chunk ever exceeds the 30 second service limit; chunks are cut at pauses;
  nothing is lost or duplicated between chunks; silent chunks are flagged; soft speech is
  never dropped.
- **Upload queue** (`queue.test.mjs`): the transcript is assembled in order whatever order
  replies arrive in; temporary failures are retried; permanent failures (wrong code, no
  credits) stop at once and keep the audio; a recording can be continued later.
- **Backend logic** (`backend.test.mjs`): JSON is recovered from messy model replies; notes
  and summaries are forced into a known shape; a medicine or dose that is not in the
  transcript is flagged; every plan medicine reaches the patient summary; translations are
  checked for dropped medicines, changed numbers, lines left in English and words in an
  unrelated script; medicine names can never be changed by translation; consent wording
  contains what a patient must be told and is rejected if a line is missing.
- **Languages** (`languages.test.mjs`): all 23 languages are present and the browser and
  backend lists are identical.
- **Formatting** (`format.test.mjs`): dates, durations, note and summary text, access codes.

## 2. Browser test

```bash
cd tests && npm install --no-save playwright && npm run test:e2e
```

Drives the real app in Chrome at phone size against `tests/e2e/mock-server.mjs`. Chrome's
fake microphone plays a generated sound file with speech-like bursts and pauses. The mock
serves the app under the same security headers as production, and inspects every audio
chunk the browser uploads the way the speech service would.

45 checks, all passing (10 December 2026). Screenshots land in `tests/e2e/artifacts/`.

- **Sign-in:** wrong code refused; right code accepted however it is typed; sign-out
  forgets the code.
- **Consent:** statement shown in the patient's language; no record button before consent;
  refusing saves nothing; consent can be read aloud; consent is stamped and stored with
  its method and language; verbal consent is recorded as confirmed by the doctor.
- **Recording:** timer runs and stops on pause; transcript appears while recording; chunks
  are valid 16 kHz mono WAV, under the limit, numbered from zero, contiguous, cut at
  pauses and carry real audio; failed uploads are retried automatically.
- **Notes:** note opens after recording; items to check are highlighted; draft label
  shown; edits survive a reload; finalising locks the note.
- **Patient summary:** shown in the patient's language; medicine names stay in English
  letters; can be rewritten in another language; can be read aloud.
- **Deletion and withdrawal:** deleting removes the consultation; "the patient changed
  their mind" during recording deletes everything.
- **Failure:** when credits run out the screen says so, the audio is kept, and "Try again"
  finishes the transcript once the problem is fixed.
- **Hygiene:** runs under the production Content-Security-Policy with no console errors; the
  bundled fonts for the Santali and Manipuri scripts load.

## 3. Live self test (deployed backend)

The backend can test itself against the real speech and language models:

```
GET {backend}/selftest?token=<selftest token>&step=loopback&lang=hi-IN&summary=bn-IN
```

`loopback` makes the backend call its own public address exactly as the browser does
(raw WAV uploads, JSON requests, the access-code header, through the API gateway). It
speaks a scripted consultation with two synthetic voices and then checks 15 things:

1. a wrong access code is refused
2. no consultation can be created without consent
3. a consultation is created once consent is given
4. to 5. each audio chunk is transcribed
6. an empty audio chunk is rejected
7. the note is written
8. the note contains every scripted fact (complaint, duration, existing medicines, each
   prescribed medicine and dose, advice, warning signs)
9. the patient summary is written in the requested language
10. the translation keeps every medicine, number and list item
11. edits are saved and the note can be finalised
12. a finalised consultation refuses new audio
13. the consultation can be read back with its transcript
14. deleting removes the consultation and its transcript
15. no transcript segments remain after deletion

Other steps: `status`, `prewarm` (translate and cache consent wording and handout headings
for one language), `fixture`, `stt`, `note`, `local`, `cleanup` (delete test consultations).
The token is the `selftest_token` secret in Supabase Vault. It appears in the URL, so treat
it as a low-value secret and change it if it leaks; it cannot read patient data.

### Results, 10 December 2026

| Spoken | Summary in | Result | Time |
|---|---|---|---|
| Hindi (throat infection, diabetic patient) | Hindi | 15 of 15 | 6 s |
| Hindi | Bengali | 15 of 15 | 9 s |
| Tamil (acidity from painkillers) | Tamil | 15 of 15 | 5 s |
| English (blood pressure follow-up) | Marathi | 15 of 15 | 8 s |

Consent wording and handout headings were generated and cached for all 22 Indian
languages.

### What live testing found, and what was changed

These are worth knowing because they show how the pipeline fails when it does.

- **A medicine name was misheard.** In the English script the speech model wrote
  "restart enalapril" where the script said "amlodipine". Turning on medicine key terms
  (`keyterms.ts`) fixed it. The note model did not flag the mismatch by itself even
  when asked to, so do not rely on it to catch wrong medicine names.
- **A short word was misheard.** Tamil "tea" came out as the letter "D". After the prompt
  was tightened the note now lists it under "Check these before you finalise".
- **The model invented a diagnosis** ("uncontrolled hypertension") the doctor had not
  said. The prompt now requires an empty assessment unless the doctor stated one.
- **One note came back empty** for a good transcript. The backend now retries once.
- **Translations left lines in English** ("3 days") and once inserted a Chinese word into
  a Bengali line. Translation is now line by line; each line is checked and repaired with
  Sarvam's translation model, and a second model pass compares meaning.
- **A medicine's instructions were missing from the patient summary.** The backend now
  fills the handout from the doctor's plan so no prescribed medicine can be left out.
- **Consent text came back untranslated** for some languages. It is now validated line
  by line and only cached when every line is really translated.

Synthetic voices are clearer than a real clinic. Expect more recognition mistakes with
real speech, background noise, and two people talking over each other.

## 4. Smoke test from any machine

```bash
cd tests
SCRIBE_API_BASE=https://tqrzsbzvcqfmpoyqnhlp.supabase.co/functions/v1/scribe \
SCRIBE_ACCESS_CODE=XXXX-XXXX-XXXX npm run test:api
```

Ten checks: health, wrong code, right code, consent wording, consent enforcement, create,
transcribe a two-second tone, reject an empty chunk, read back, delete. It leaves nothing
behind and does not call the language model.

## What has not been tested

- **A real microphone on a real phone.** The browser test uses Chrome's simulated
  microphone on Linux. Safari on iPhone and Chrome on Android handle microphones, screen
  locking and background tabs differently. Try a full consultation on each phone you plan
  to use.
- **Real clinical speech.** Accents, dialects, noise, fast speech, people interrupting.
- **Long consultations.** The longest tested recording is about 45 seconds of speech; the
  design has no length limit, but a 30 minute visit has not been run.
- **The smaller languages.** Speech in Hindi, Tamil and English and translation into
  Hindi, Bengali, Tamil and Marathi were exercised. The other languages rest on Sarvam's
  models and were not checked by speakers.
- **The Claude option.** Using an Anthropic key for note writing is implemented but was
  not run, because no key was provided.
