# AI Scribe for Physio: build spec

This file is the contract every part of the physio app is built against. If something
here is wrong or missing, say so in your report rather than quietly doing something else.

## 1. What we are building

An English-only web app for physiotherapists (first market: Australia), sold per
practitioner. It records or takes dictation of a treatment session and writes the
clinical note, then keeps a treatment plan and home exercise programme per patient and
gives the patient a plain-language view through a link that needs no password.

It lives beside the existing multi-language "AI Scribe" app and must not change it:

| | Existing app (do not change) | Physio app (this spec) |
|---|---|---|
| Site path | `/` | `/physio/` |
| Frontend files | `public/` | `public/physio/` |
| Backend function | `supabase/functions/scribe/` | `supabase/functions/physio/` |
| Tables | `encounters`, `segments`, ... | `physio_*` |

Feature list for this build:

1. Accounts and clinic workspaces (a clinic shares patients, notes, plans, note formats).
2. Patients with a running memory of history, goals, precautions and progress.
3. Sessions: live recording (with consent) or dictation after the session.
4. Notes in physio formats (initial assessment, follow-up SOAP, progress review,
   discharge) plus the clinic's own custom formats.
5. Live assistant during a session: questions worth asking and gaps in the note so far.
6. Treatment plan: goals, phases, frequency, exit criteria. Edit in place, regenerate.
7. Home exercise programme: sets, reps, instructions written from just the exercise name.
8. Exercise videos filmed on a phone and attached to an exercise (practitioner or patient).
9. Documents drafted from the record: referral letter, imaging request, letter to a
   surgeon or GP.
10. End-of-day summary with outstanding actions.
11. Patient link: plan in plain language, exercises, timeline of visits, tick off
    exercises and report pain. Nothing reaches the patient until the practitioner publishes.
12. Print or save as PDF for notes, plans and documents (browser print stylesheet).

Not in this build (they need outside accounts): practice-management integrations
(Cliniko, Nookal, Jane), Australian insurance forms, payments, SMS or email reminders.

## 2. Rules that apply to everything

- **Clinical safety.** The model drafts, the practitioner signs. Never invent findings,
  measurements, diagnoses, medicines or doses. Anything the model is unsure of carries
  `[?]` in the text and an entry in `needs_review`. A diagnosis appears only if the
  practitioner said it.
- **Tenancy.** Every row belongs to a clinic. Every query filters by the caller's
  `clinic_id`. A record from another clinic answers 404, never 403 (do not confirm it exists).
- **Privacy.** Audio is passed to the speech service and never stored on the server. (Since version 1.5 a part that could not be sent waits on the recording device until it is; see below.) Logs never contain
  patient names, transcripts, note text, tokens or keys.
- **Consent.** A live session cannot be created without recorded consent
  (`consent.given === true`). Dictation needs none, because only the practitioner speaks.
- **Money.** Speech and model calls cost money. Daily caps per practitioner: 8 hours of
  audio and 400 generations. Over the cap answers 429 `daily_limit`.
- **Secrets** never go in the repository. This repository is public.
- Australian English spelling in everything the user reads ("programme", "practise" as a
  verb, "physiotherapist").

## 3. Data model (already applied: `supabase/migrations/0003_physio.sql`)

All tables have row level security on and no policies. Only the edge function (secret
key) reads or writes them. See the migration for exact columns. Summary:

- `physio_clinics` (id, name, join_code, is_test)
- `physio_practitioners` (id = auth user id, clinic_id, email, name, role `owner|member`)
- `physio_formats` custom note formats per clinic (id, clinic_id, name, sections jsonb)
- `physio_patients` (id, clinic_id, name, dob, sex, phone, email, condition, memory jsonb,
  share_token, archived_at)
- `physio_sessions` (id, clinic_id, patient_id, practitioner_id, mode `live|dictation`,
  format_id, format jsonb snapshot, status `open|recording|recorded|drafted|signed`,
  consent jsonb, session_date, duration_seconds, note jsonb, needs_review jsonb,
  visit_summary, assistant jsonb, llm_provider, llm_model, stt_provider, signed_at)
- `physio_segments` (session_id, seq, start_ms, dur_ms, text, provider)
- `physio_plans` (patient_id pk, clinic_id, plan jsonb, published, published_plan jsonb,
  published_at)
- `physio_documents` (id, clinic_id, patient_id, session_id, type, title, body)
- `physio_videos` (id, clinic_id, patient_id, exercise_id, title, storage_path,
  content_type, size_bytes, uploaded_by `practitioner|patient`, status `pending|ready`)
- `physio_progress` (patient_id, exercise_id, day, done, pain 0-10, comment)
- `physio_usage` (practitioner_id, day, audio_seconds, generations)
- `physio_day_summaries` (practitioner_id, day, summary jsonb)
- `physio_audit` (at, clinic_id, practitioner_id, action, entity, entity_id, meta)
- Storage bucket `physio-videos` (private, 40 MB per file, mp4/quicktime/webm).
- SQL functions (call with `rpc`): `get_app_secret(secret_name)` reads a Vault secret;
  `set_app_secret(secret_name, secret_value)` writes `sarvam_api_key`, `soniox_api_key`
  or `anthropic_api_key` only; `physio_add_usage(p_practitioner, p_day, p_audio, p_generations)` adds to the
  day's counters atomically and returns the new totals `{ audio_seconds, generations }`.

Vault secrets used: `sarvam_api_key`, `soniox_api_key` (may be absent),
`anthropic_api_key` (may be absent), `physio_invite_code`, `selftest_token`.

### JSON shapes

```jsonc
// NoteFormat
{ "id": "followup", "name": "Follow-up (SOAP)", "builtin": true,
  "sections": [ { "key": "subjective", "heading": "Subjective", "guidance": "What the patient reports..." } ] }

// Note  (physio_sessions.note)
{ "format_id": "followup",
  "sections": [ { "key": "subjective", "heading": "Subjective", "lines": ["...", "..."] } ] }
// needs_review: string[]   visit_summary: string (one or two plain sentences, safe for the patient)

// PatientMemory  (physio_patients.memory)
{ "summary": "", "history": [""], "social": [""], "goals": [""], "precautions": [""],
  "progress": [ { "date": "2026-12-16", "note": "" } ] }

// Plan  (physio_plans.plan)
{ "diagnosis": "",                      // only if the practitioner stated one
  "goals": [ { "id": "g1", "text": "", "measure": "", "target_weeks": 6, "status": "active" } ],   // status: active|met|dropped
  "phases": [ { "id": "p1", "name": "", "weeks": "1-2", "focus": "", "treatments": [""], "progress_when": [""] } ],
  "current_phase": "p1",
  "frequency": "",
  "exit_criteria": [""],
  "exercises": [ { "id": "e1", "name": "", "sets": 3, "reps": "10", "hold_seconds": null,
                   "frequency": "Twice a day", "instructions": [""], "cautions": "", "video_id": null } ],
  "patient_view": { "headline": "", "what_is_going_on": "", "what_we_are_doing": [""],
                    "what_you_do": [""], "contact_us_if": [""] },
  "needs_review": [""] }

// Assistant  (physio_sessions.assistant)
{ "questions": [""], "gaps": [""], "goals": [""], "at_seq": 12 }

// DaySummary
{ "headline": "", "sessions": [ { "patient_name": "", "one_line": "" } ], "outstanding": [""] }
```

## 4. Backend

Supabase Edge Function `physio` (Deno). Base URL:
`https://ikqkelvxelclsrsyngez.supabase.co/functions/v1/physio`. Deployed with
`verify_jwt: false`; the function does its own authentication.

It is deployed through a one-line loader that imports
`supabase/functions/physio/index.ts` from raw.githubusercontent.com at a pinned commit.
So: every import must be a relative path with the `.ts` extension, or an `npm:` /
`jsr:` specifier. Shared helpers are imported from `../scribe/util.ts` and
`../scribe/sarvam.ts`. Do not edit anything under `supabase/functions/scribe/`.

### Files and owners

| File | Owner | Contents |
|---|---|---|
| `index.ts` | backend-core | Router and every HTTP handler |
| `db.ts` | backend-core | Supabase clients, `getSecret`, audit, usage caps |
| `auth.ts` | backend-core | signup, login, refresh, token check, GitHub OIDC check |
| `speech.ts` | backend-core | `transcribe(wav)`: Sarvam (`en-IN`); Soniox only with `PHYSIO_SPEECH_PROVIDER=soniox` and a key |
| `formats.ts` | backend-ai | Built-in note formats, format validation |
| `prompts.ts` | backend-ai | System prompts, prompt builders, normalisers (pure, no network) |
| `ai.ts` | backend-ai | Model calls and the functions listed below |
| `fake.ts` | backend-ai | Deterministic canned outputs for test clinics |

### Auth

- Supabase Auth holds the users. `POST /auth/signup` creates the user with the admin API
  (`email_confirm: true`, so no email is sent), then signs in to return a session.
- Never call `signInWithPassword` or `refreshSession` on the admin client; it would switch
  that client to the user's token and break database access. Use a throwaway client made
  with the publishable key (env `SUPABASE_PUBLISHABLE_KEYS` JSON `.default`, else
  `SUPABASE_ANON_KEY`, else the public constant `sb_publishable_Vc7aKhjMFqcucMALu_OGkg_Ul0FZUEj`).
- Signup needs either `invite_code` (matches Vault `physio_invite_code`, creates a new
  clinic with the caller as `owner`) or `join_code` (joins that clinic as `member`).
  Password: at least 10 characters. Compare codes in constant time, delay 400 ms on failure.
- Every other route: `Authorization: Bearer <access_token>`. Verify with
  `admin.auth.getUser(token)`, then load the practitioner row (cache 60 s).
- Admin routes accept a GitHub Actions OIDC token (`Authorization: Bearer <jwt>`, issuer
  `https://token.actions.githubusercontent.com`, verified against its JWKS with `npm:jose`,
  `repository === "ManojPatidar10/ai-scribe"`, `ref === "refs/heads/main"`, audience
  `physio-admin`) or the header `x-selftest-token` equal to Vault `selftest_token`.
  `/admin/keys` and `/admin/keys/check` accept the OIDC token only.

### Test clinics and fake mode

`POST /admin/test-account` creates a clinic with `is_test = true` and one practitioner,
and returns its email and password. For a practitioner of a test clinic, the request
header `x-fake-ai: 1` makes speech and model calls return canned output from `fake.ts`
with no paid call. `x-fake-ai: speech` fakes only the speech step (canned transcript
lines) and lets the real writing model run, so the writing can be tested without audio.
The header is ignored for every other clinic.
`POST /admin/test-cleanup` deletes test clinics (and their auth users and stored videos)
older than `older_than_minutes` (default 60).

### Routes

Errors are always `{ "error": "<code>", "message": "<sentence a user can read>" }`.
Common codes: `bad_request` 400, `unauthorised` 401, `forbidden` 403, `not_found` 404,
`consent_required` 403, `daily_limit` 429, `credits_exhausted` 402, `upstream_error` 502.
CORS: allow any origin, headers `authorization, content-type, x-fake-ai, x-selftest-token`.

Public

| Method and path | Body | Answer |
|---|---|---|
| GET `/health` | | `{ ok, version, speech_provider: "soniox"\|"sarvam", speech_ready, writing_provider: "anthropic"\|"sarvam" }` |
| POST `/auth/signup` | `{ name, email, password, invite_code?, clinic_name?, join_code? }` | `{ session, practitioner }` |
| POST `/auth/login` | `{ email, password }` | `{ session, practitioner }` |
| POST `/auth/refresh` | `{ refresh_token }` | `{ session }` |
| GET `/portal/:token` | | `Portal` (below) |
| POST `/portal/:token/progress` | `{ exercise_id, day, done, pain?, comment? }` | `{ ok: true }` |
| POST `/portal/:token/videos` | `{ exercise_id, title?, content_type, size_bytes }` | `{ video: { id }, upload: { url } }` |
| POST `/portal/:token/videos/:id/ready` | | `{ ok: true }` |

`session` = `{ access_token, refresh_token, expires_at }` (`expires_at` in epoch seconds).
`practitioner` = `{ id, name, email, role, clinic: { id, name, join_code } }`
(`join_code` only for the owner, otherwise null).

Signed in

| Method and path | Body | Answer |
|---|---|---|
| GET `/me` | | `{ practitioner }` |
| PATCH `/me` | `{ name }` | `{ practitioner }` |
| GET `/clinic` | | `{ clinic: { id, name, join_code }, members: [{ id, name, email, role }] }` |
| PATCH `/clinic` (owner) | `{ name }` | `{ clinic }` |
| POST `/clinic/join-code` (owner) | | `{ join_code }` (a new one; the old one stops working) |
| GET `/formats` | | `{ formats: NoteFormat[] }` built-in first, then the clinic's |
| POST `/formats` | `{ name, sections }` | `{ format }` |
| PATCH `/formats/:id` | `{ name?, sections? }` | `{ format }` |
| DELETE `/formats/:id` | | `{ ok: true }` |
| GET `/patients?q=` | | `{ patients: [{ id, name, dob, condition, sessions_count, last_session_date }] }` newest activity first, max 200 |
| POST `/patients` | `{ name, dob?, sex?, phone?, email?, condition? }` | `{ patient }` |
| GET `/patients/:id` | | `PatientDetail` (below) |
| PATCH `/patients/:id` | any of the create fields, `memory?`, `archived?` | `{ patient }` |
| DELETE `/patients/:id` | | `{ ok: true }` (removes sessions, plan, documents, videos) |
| GET `/sessions?date=YYYY-MM-DD` | | `{ sessions: SessionSummary[] }` the caller's sessions that day |
| POST `/sessions` | `{ patient_id, mode, format_id, session_date?, consent? }` | `{ session: SessionDetail }` |
| GET `/sessions/:id` | | `{ session: SessionDetail }` |
| PATCH `/sessions/:id` | `{ note?, needs_review?, visit_summary?, status?, duration_seconds?, format_id? }` | `{ session: SessionDetail }` |
| DELETE `/sessions/:id` | | `{ ok: true }` |
| POST `/sessions/:id/transcribe?seq=&start=&dur=` | raw `audio/wav`, 16 kHz mono, at most 30 s, at most 6 MB | `{ seq, text, provider }` |
| POST `/sessions/:id/assist` | | `{ assistant }` |
| POST `/sessions/:id/note` | `{ format_id? }` | `{ session: SessionDetail }` (status becomes `drafted`) |
| POST `/sessions/:id/sign` | | `{ session: SessionDetail }` (status `signed`, patient memory updated) |
| POST `/patients/:id/plan/generate` | | `{ plan, published, published_at, plan_updated_at }` |
| PUT `/patients/:id/plan` | `{ plan }` | `{ plan, published, published_at }` |
| POST `/patients/:id/plan/publish` | `{ published }` | `{ plan, published, published_at }` |
| POST `/patients/:id/exercises/describe` | `{ name }` | `{ exercise }` (not saved; the client adds it to the plan) |
| POST `/patients/:id/documents` | `{ type, session_id?, instructions? }` | `{ document }` |
| GET `/documents/:id` | | `{ document }` |
| PATCH `/documents/:id` | `{ title?, body? }` | `{ document }` |
| DELETE `/documents/:id` | | `{ ok: true }` |
| POST `/patients/:id/share` | | `{ share_token }` (a new token each call; the old link stops working) |
| DELETE `/patients/:id/share` | | `{ ok: true }` |
| POST `/patients/:id/videos` | `{ exercise_id, title?, content_type, size_bytes }` | `{ video: { id }, upload: { url } }` |
| POST `/videos/:id/ready` | | `{ video }` |
| DELETE `/videos/:id` | | `{ ok: true }` |
| POST `/day-summary` | `{ date }` | `{ date, summary: DaySummary, sessions_count }` |

Admin

| Method and path | Body | Answer |
|---|---|---|
| POST `/admin/keys/check` | `{ sarvam_sha256?, soniox_sha256?, anthropic_sha256? }` | `{ sarvam: ..., soniox: "same"\|"different"\|"missing", anthropic: ... }` compares with the SHA-256 (hex) of what is stored |
| POST `/admin/keys` | `{ sarvam_api_key?, soniox_api_key?, anthropic_api_key? }` | `{ sarvam: ..., soniox: "stored, key accepted"\|"stored, key rejected"\|"not sent", anthropic: ... }` never echo a key |
| POST `/admin/test-account` | | `{ email, password, clinic_id }` |
| POST `/admin/test-cleanup` | `{ older_than_minutes? }` | `{ deleted_clinics }` |

Shapes

```jsonc
// SessionSummary
{ "id": "", "patient": { "id": "", "name": "" }, "mode": "live", "format_id": "followup",
  "format_name": "Follow-up (SOAP)", "status": "drafted", "session_date": "2026-12-16",
  "duration_seconds": 0, "needs_review_count": 0, "visit_summary": "", "created_at": "" }

// SessionDetail = SessionSummary plus
{ "practitioner": { "id": "", "name": "" }, "format": NoteFormat, "consent": { "given": true, "method": "verbal", "at": "" },
  "segments": [ { "seq": 0, "start_ms": 0, "dur_ms": 0, "text": "" } ],
  "note": Note | null, "needs_review": [""], "assistant": Assistant | null,
  "llm_provider": "", "stt_provider": "", "signed_at": null }

// PatientDetail
{ "patient": { "id": "", "name": "", "dob": null, "sex": null, "phone": null, "email": null,
               "condition": null, "memory": PatientMemory, "share_token": null, "archived": false, "created_at": "" },
  "sessions": SessionSummary[],            // newest first
  "plan": Plan | null, "published": false, "published_at": null, "plan_updated_at": null,
  "documents": [ { "id": "", "type": "", "title": "", "created_at": "" } ],
  "videos": [ { "id": "", "exercise_id": "", "title": "", "uploaded_by": "practitioner", "url": "<signed, 1 hour>", "created_at": "" } ],
  "progress": [ { "exercise_id": "", "day": "2026-12-16", "done": true, "pain": 3, "comment": "" } ] }   // last 28 days

// Portal (only what the practitioner published; never clinical notes)
{ "patient_first_name": "", "clinic_name": "", "practitioner_name": "",
  "plan": { "headline": "", "what_is_going_on": "", "what_we_are_doing": [""], "what_you_do": [""], "contact_us_if": [""],
            "goals": [ { "text": "", "status": "active" } ], "phases": [ { "id": "", "name": "", "weeks": "" } ], "current_phase": "" } | null,
  "exercises": [ { "id": "", "name": "", "sets": 3, "reps": "10", "hold_seconds": null, "frequency": "", "instructions": [""], "cautions": "",
                   "videos": [ { "id": "", "url": "", "uploaded_by": "practitioner" } ] } ],
  "timeline": [ { "date": "2026-12-16", "summary": "" } ],     // signed sessions only, visit_summary text
  "progress": [ { "exercise_id": "", "day": "", "done": true, "pain": null } ] }   // last 14 days
```

Document `type`: `referral_letter`, `imaging_request`, `surgeon_letter`, `gp_letter`,
`custom` (`instructions` says what to write).

Videos: at most 40 MB, at most 12 per patient, at most 6 uploaded through the portal.
Upload is a `PUT` of the raw file to `upload.url` with its `content-type` header, then
`.../ready`. Paths: `<clinic_id>/<patient_id>/<video_id>.<ext>`.

### What `ai.ts` exports (backend-ai writes, backend-core calls)

Nothing in `ai.ts`, `prompts.ts`, `formats.ts` or `fake.ts` touches the database.

```ts
export interface AiContext {
  sarvamKey: string;                 // always present, the fallback
  anthropicKey?: string | null;      // when present, Claude writes; Sarvam is the fallback
  anthropicModel?: string;           // one model for every task; default is one per task (see version 1.10)
  fake?: boolean;                    // return canned output, make no network call
}
export interface PatientBrief { name: string; age?: string | null; sex?: string | null; condition?: string | null; memory?: PatientMemory | null }
export interface Generated<T> { value: T; provider: "anthropic" | "sarvam" | "fake"; model: string }

generateNote(ctx, { format, transcript, patient, mode }): Promise<Generated<{ note: Note; needs_review: string[]; visit_summary: string }>>
generatePlan(ctx, { patient, sessions, current_plan }): Promise<Generated<Plan>>          // sessions: { date, note }[] oldest first; keep ids and video_id of exercises that survive
describeExercise(ctx, { name, patient }): Promise<Generated<Exercise>>
generateDocument(ctx, { type, instructions, patient, sessions, plan, practitioner_name, clinic_name, date }): Promise<Generated<{ title: string; body: string }>>
assist(ctx, { transcript, patient, format }): Promise<Generated<{ questions: string[]; gaps: string[]; goals: string[] }>>
summariseDay(ctx, { date, sessions }): Promise<Generated<DaySummary>>                    // sessions: { patient_name, status, note, needs_review }[]
updateMemory(ctx, { memory, note, date, patient }): Promise<Generated<PatientMemory>>
fakeTranscript(seq: number): string                                                      // from fake.ts, for /transcribe in fake mode
```

`formats.ts` exports `BUILTIN_FORMATS: NoteFormat[]`, `findBuiltin(id)`, and
`validateSections(input): Section[]` (throws `HttpError(400, "bad_request", ...)`).
`prompts.ts` exports the normalisers (`normaliseNote`, `normalisePlan`, ...) so they can
be unit tested from Node (`tests/unit/physio-*.test.mjs`, Node 22 runs `.ts` directly).

## 5. Frontend

No build step. Plain ES modules, Preact and htm from `/vendor/preact-htm.js`
(`h, html, render, useState, useEffect, useRef, useMemo, useCallback`). Always use
absolute paths in imports and links (`/physio/js/...`), because the site may be opened
at `/physio` or `/physio/`.

The orchestrator has already written the shared pieces. Read them before you write a
screen, and do not edit them (ask in your report if you need a change):

- `public/physio/index.html`, `public/physio/portal/index.html`
- `public/physio/css/base.css`: design tokens and base components
- `public/physio/js/api.js`: every backend call (`api.*`), `auth`, `ApiError`
- `public/physio/js/ui.js`: `navigate`, `useRoute`, `toast`, `Busy`, `Notice`, `Field`,
  `Dialog`, `AutoText`, `Arc`, `Band`, `Empty`, `useAsync`, date helpers
- `public/physio/js/app.js`: router and app frame

Reuse the existing recorder as it is: `/js/recorder.js` (`Recorder`), `/js/lib/queue.js`
(`UploadQueue`), `/js/lib/audio.js`. See `/js/screens/record.js` for how they fit together.

### Screens and owners

Each screen is a module with a default export `function Screen({ params, query })`.
Each owner also writes one CSS file. Route patterns are in `app.js`.

| Route | File | Owner |
|---|---|---|
| `#/login`, `#/signup` | `js/screens/auth.js` | frontend-clinic |
| `#/` | `js/screens/home.js` (today's sessions, patient search, add patient, end-of-day summary) | frontend-clinic |
| `#/patients/:id` | `js/screens/patient.js` (overview, memory, visits, documents, link sharing, exercise progress) | frontend-clinic |
| `#/clinic` | `js/screens/clinic.js` (team, join code, custom note formats) | frontend-clinic |
| CSS | `css/clinic.css` | frontend-clinic |
| `#/sessions/new` (`?patient=<id>`) | `js/screens/session-new.js` (patient, mode, format, consent) | frontend-session |
| `#/sessions/:id/record` | `js/screens/record.js` (recorder, live transcript, live assistant) | frontend-session |
| `#/sessions/:id` | `js/screens/session.js` (note editor, needs-review, sign, documents, print) | frontend-session |
| `#/documents/:id` | `js/screens/document.js` (edit, copy, print) | frontend-session |
| CSS | `css/session.css` | frontend-session |
| `#/patients/:id/plan` | `js/screens/plan.js` (plan editor, exercise programme, videos, publish, print) | frontend-plan |
| `/physio/portal/#<token>` | `js/portal.js` (patient view, standalone page) | frontend-plan |
| CSS | `css/plan.css`, `css/portal.css` | frontend-plan |

### Design system

Subject: a physiotherapy clinic. Two ideas carry the look; keep everything else quiet.

1. **Resistance bands.** Physios grade exercise bands by colour: yellow, red, green,
   blue, black, lightest to heaviest. Plan phases and progress use that order
   (`--band-1` to `--band-5`, component `Band`). Do not use band colours as decoration.
2. **The arc.** Range of motion is measured in degrees on a goniometer. Progress is drawn
   as a half-circle gauge with degree ticks (component `Arc`). Use it once per screen at most.

- Colour tokens: `--floor` page, `--paper` surfaces, `--ink` text and primary buttons,
  `--ink-2` secondary text, `--line` hairlines, `--mark` highlighter for "check this",
  `--band-1..5`. Red (`--band-2`) also marks destructive actions. No other colours.
- Type: `--display` (Bricolage Grotesque) for headings and big numerals, `--text`
  (Atkinson Hyperlegible Next) for everything else. Sizes only from the scale in `base.css`.
- Surfaces are flat paper with hairline borders. No drop shadows, no gradients.
- Left aligned. One column on a phone; two panes from 900 px where a screen has a list
  and a detail.
- Motion: only where it shows what changed (recording level, the arc drawing once,
  a dialog opening). Respect `prefers-reduced-motion`.
- Every control has a visible focus ring and a tap target of at least 44 px.
- Writing: sentence case, plain verbs, no all-caps labels, no label above a heading, no
  middle-dot strings, no arrows in buttons. A button says what happens ("Sign note"), and
  the toast uses the same word ("Note signed"). Errors say what went wrong and what to
  do. Empty screens invite the next action.
- Print: `@media print` hides the app frame and controls so a note, plan or document
  prints cleanly on A4.

## 6. Tests

- Unit: `tests/unit/physio-*.test.mjs`, run with `cd tests && npm test`.
- Browser: `tests/physio-e2e/` (Playwright, Chrome, mock backend), added after the build.
- Live: GitHub Actions workflow against the deployed app, using a test clinic.

## 7. Working rules for agents

- Edit only the files you own. Do not run `git commit`, `git push` or any deploy.
- Other agents are working in this folder at the same time. If a file you need from
  someone else does not exist yet, code against this spec.
- No new dependencies in the browser. In the backend only `npm:@supabase/supabase-js@2`
  and `npm:jose@5`.
- Finish with a short report: files written, anything in this spec you could not follow
  and why, anything you could not test.

## Organisation layer (version 1.1, 20 December 2026)

Rules live in `supabase/functions/physio/org.ts` and are unit tested in `tests/unit/physio-org.test.mjs`.

**Roles.** `owner`, `member` (a therapist) and `front_desk`.

- The owner sees every patient and manages people, invites, settings and the activity log.
- A therapist sees only patients whose `practitioner_id` is their own, unless the clinic turns `own_patients_only` off. A record they may not open answers `404 not_found`.
- The front desk reaches the schedule and patients' names and contact details. Every clinical route answers `403 forbidden`.
- A person whose access is off gets `403 suspended` on every route and at sign-in. Open sessions end within a minute.

**Clinic settings** (`clinic.settings`, changed with `PATCH /clinic { settings }`): `own_patients_only` (default true), `link_days` (30), `idle_minutes` (30), `join_code_on` (false).

**Routes added**

| Route | Who | What |
|---|---|---|
| `GET /clinic` | all | now also `clinic.settings`, `members[].suspended`; for the owner `patients`, `to_sign`, `last_login_at` |
| `PATCH /clinic/members/:id` `{ role?, suspended? }` | owner | change a role, turn access off or on (`409 own_access`, `409 has_patients`) |
| `POST /clinic/members/:id/handover` `{ to }` | owner | move a person's patients and coming visits to another therapist |
| `GET /clinic/invites`, `POST /clinic/invites` `{ email, role? }`, `DELETE /clinic/invites/:id` | owner | invites for one email address; the token is answered once and stored only as a hash |
| `POST /auth/signup` `{ invite_token }` | open | join by invite (`403 invite_email`, `403 bad_invite`); `join_code` answers `403 join_code_off` unless the clinic turned it on |
| `GET /clinic/activity?before=` | owner | the activity log, 50 entries a page |
| `GET /appointments?from=&to=&practitioner=`, `POST /appointments`, `PATCH /appointments/:id`, `DELETE /appointments/:id` | all | visits; a clash answers `409 slot_taken`; moments carry a time zone |
| `GET /today?from=&to=` | all | the day's visits, counts, notes to sign and a brief on the next patient |
| `POST /sessions` `{ appointment_id? }` | therapist, owner | ties the new session to its visit |

**Also changed.** A patient link ends after `link_days` (`share_expires_at`). Only the app's own site, `localhost`, and origins named in `PHYSIO_ALLOWED_ORIGINS` may call the backend from a browser. Opening a patient record writes `patient.view` to the activity log.

**Mock backend.** Since version 1.6 the mock copies these rules (roles, hand-over, the front desk, the activity log, clash checks), so the organisation API test runs locally as well as against the deployed backend.

## Versions 1.2 to 1.4 (20 December 2026)

**Letters.** `type` also takes `progress_letter`, `work_capacity_letter` (for an employer: no diagnosis, no clinical findings) and `insurer_report`.

**Note formats.** Three more built-ins: `pelvic`, `hand`, `respiratory`.

**Plan.** `patient_view` gains `dos` and `donts` (advice for between visits, only as recorded). The patient page answers them in `plan.dos` and `plan.donts`.

**Routes added**

| Route | Who | What |
|---|---|---|
| `POST /patients/:id/files` `{ name, content_type, size_bytes }`, `POST /files/:id/ready`, `DELETE /files/:id` | therapist, owner | files on a record (PDF, Word, JPEG, PNG, WebP; 15 MB; 30 a patient). `GET /patients/:id` lists them in `files` with one-hour links |
| `GET /patients/:id/export` | therapist, owner | the whole record as one JSON document, transcripts included |
| `POST /clinic/members/:id/reset` | owner | a one-hour, single-use link token for a new password |
| `POST /auth/reset` `{ token, password }` | open | sets the new password (`403 bad_reset`) |
| `PATCH /me/password` `{ current_password, new_password }` | all | change your own password (`403 bad_password`). Every open session of that person ends |
| `POST /me/two-step`, `POST /me/two-step/confirm` `{ factor_id, code }`, `DELETE /me/two-step` | all | set up, confirm and turn off two-step sign-in with an authenticator app |
| `POST /auth/mfa/verify` `{ code }` | the session from the password step | finishes a sign-in. `POST /auth/login` answers `mfa_required: true` when a code is needed; until then every route answers `401 mfa_required` |
| `POST /clinic/members/:id/two-step-off` | owner | turns a person's two-step sign-in off (lost phone) |

**Settings.** `transcript_days` (default 0: keep). When above 0, the transcript of a note signed more than that many days ago is deleted the next time someone of the clinic signs in; the session then carries `transcript_deleted_at`. Signed notes are never deleted.

**Limits.** A whole-app ceiling for one day (1,000 audio hours, 50,000 drafts; `PHYSIO_APP_DAILY_AUDIO_HOURS`, `PHYSIO_APP_DAILY_GENERATIONS`) answers `429 daily_limit`.

**Activity log.** Also records `session.edit` (at most once in ten minutes for each note), `file.create`, `file.delete`, `patient.export`, `password.reset`, `password.change`, `member.reset_link`, `two_step.on`, `two_step.off`.

**Mock backend.** Files, export, password links and two-step sign-in (real TOTP codes) are copied since version 1.6. Transcript retention is not: it is a database routine.

## Versions 1.5 and 1.6 (20 December 2026)

**Two-step sign-in for everyone.** Clinic setting `require_two_step` (default false). The owner must have two-step sign-in on before turning it on (`409 two_step_first`). While it is on, a person without two-step sign-in gets `403 two_step_needed` on every route except `/me…` and `GET /clinic`; the app takes them to set it up and opens nothing else until they have.

**Access turned off.** The app signs the person out and says why on the sign-in screen (`403 suspended`).

**Unsent audio.** `public/physio/js/outbox.js` keeps each recorded part in the browser's IndexedDB (`physio-outbox`) until the server has it. Opening the session again sends what is waiting. Parts are removed when sent, after a week, and on Sign out. An idle sign-out keeps them, so a visit is not lost.

**The clinic's own day.** Setting `timezone` (an IANA name, default `Australia/Sydney`). Daily limits, the date on a letter, the default session date and the default day summary use the clinic's date (`localDay` in `org.ts`), not UTC.

**A clinic's daily recording limit.** Setting `daily_audio_hours` (0 to 2000, default 0: none). When the clinic's practitioners together reach it, `POST /sessions/:id/transcribe` answers `429 daily_limit`. The total comes from `physio_clinic_usage(clinic, day)` (migration 0008) and is read at most once a minute for each clinic.

**Screens.** The patient screen shows the plan at a glance (phases with the current one, short- and long-term goals split at four weeks, do and don't advice, whether the plan is shared) and a count of notes to sign. The note screen has a "Before you sign" card: how the visit was recorded, that the note is an AI draft, and whether anything was flagged.

**Tests.** The organisation tests run against the mock as well. The browser suite adds: schedule (book, clash, did not come, Today's next visit), roles and access (front desk, access off, reset link), settings, activity log, plan summary, files, record download, two-step sign-in for one person and for everyone, and unsent audio surviving a closed page.

## Version 1.7 (20 December 2026)

**Outcome measures.** Rules in `supabase/functions/physio/outcomes.ts`, table `physio_outcomes` (migration 0009). Two measures, in our own wording (no licensed questionnaire is reproduced):

- `pain`: one whole number, 0 to 10. Lower is better.
- `activities`: one to five activities in the patient's words, each 0 (cannot do it) to 10 (as before the problem). The score is their average to one decimal. Higher is better.

| Route | Who | What |
|---|---|---|
| `POST /patients/:id/outcomes` `{ measure, score }` or `{ measure, items: [{ label, score }], recorded_on? }` | therapist, owner | records a measure; answers `{ outcomes }`, the patient's records oldest first |
| `DELETE /outcomes/:id` | therapist, owner | deletes one record |
| `GET /patients/:id` | therapist, owner | now also `outcomes` |
| `GET /patients/:id/export` | therapist, owner | now also `outcomes` |
| `GET /portal/:token` | the patient's link | now also `activities: { labels, history }`: the activities the clinic last recorded, once the plan is shared |
| `POST /portal/:token/outcomes` `{ scores: [..] }` | the patient's link | the patient scores those activities. One record a day; a second go replaces the first. Dated by the clinic's day |

**Home screen.** `public/physio/manifest.webmanifest` and icons make the app installable on a phone or computer. There is no service worker: the app still needs a connection.

**Tests.** `tests/physio/api.test.mjs` asserts session dates against the clinic's day (`clinicToday()` in `lib.mjs`), not UTC.

## Version 1.8 (20 December 2026)

**Google sign-in.** Uses Supabase Auth's Google provider with the PKCE flow. The browser goes to `<project>/auth/v1/authorize?provider=google&redirect_to=<site>/physio/&code_challenge=…&code_challenge_method=s256`, on to Google, and returns to `/physio/?code=…`. The backend exchanges the code and the browser's secret for the session, so no session appears in an address. Code: `public/physio/js/google.js`, `auth.ts` (section "Google sign-in").

| Route | Who | What |
|---|---|---|
| `GET /auth/providers` | open | `{ google, authorize_url }`. `google` is true once the provider is enabled in the Supabase dashboard; the button shows only then |
| `POST /auth/google` `{ code, code_verifier, invite_token? }` | open | signs in; joins at once with an invite link's token; otherwise answers `new_person` for a new address. Answers like `/auth/login` (`mfa_required` when two-step sign-in is on). Errors: `400 google_failed`, `403 google_not_connected`, `403 invite_email`, `403 bad_invite`, `403 suspended` |
| `POST /auth/google/finish` `{ invite_id? \| clinic_name?, name? }` | the session from `/auth/google` | makes the account of a new Google address (`409 email_taken`, `403 bad_invite`, `429 signups_paused`) |
| `POST /me/google` `{ code, code_verifier }` | signed in | connects Google to this account. It must be the Google account of the same email address (`409 google_other_account`) |
| `DELETE /me/google` | signed in | Google no longer signs this person in |

Rules:

- No invite code with Google (version 1.9): Google has checked the address. A Google address with no account gets `{ new_person: true, session, email, name, invites }` from `POST /auth/google` and nothing is made. It then calls `POST /auth/google/finish` with that session: `{ invite_id }` joins a clinic that invited the address, `{ clinic_name?, name? }` starts a clinic of its own. An invite link's token sent to `/auth/google` joins at once; the Google address must be the invited one.
- A brake on open sign-up: at most 25 new clinics in 24 hours (`PHYSIO_NEW_CLINICS_PER_DAY`), answered as `429 signups_paused`.
- Password sign-up keeps its rules (an invite link, or the app's invite code for a new clinic), because a password account's address is not verified.
- An account made with a password accepts Google only after its owner connects Google while signed in (`physio_practitioners.google_at`). Password accounts' addresses are not verified by email, so the first person to choose "Google" for an address must not be handed an account someone else may have made with it.
- Two-step sign-in, a clinic's "everyone must use two-step sign-in" and access turned off apply to Google sign-ins as to passwords.

To switch it on (owner, once): create a Google OAuth client with the redirect address `https://ikqkelvxelclsrsyngez.supabase.co/auth/v1/callback`; enable Google under Authentication, Providers in Supabase with its client ID and secret; add `https://ai-scribe-alpha-nine.vercel.app/physio/` to Authentication, URL Configuration, Redirect URLs.

**Speed.** Measured: every query from the backend to the database took about 220 to 300 ms, because the function ran in the caller's region (United States, India) and the database is in Sydney.

- The app and the tests now add `forceFunctionRegion=ap-southeast-2` to every call, so the function runs next to the database.
- Every request: the token check and the person's row are read together, and the person and their clinic are one query (was three round trips, now one).
- A therapist's access check on a session, letter, video, file or outcome rides in the same query as the record (`loadOne`).
- The patient record is read in one wave (was five steps). The organisation page, starting a session, sign-in bookkeeping and the recording upload run their independent steps together.
- Indexes (migration 0010): three foreign keys had none; the activity log's index now matches how it is read; a therapist's patient list and the notes-to-sign counts have their own indexes.


## Version 1.10 (21 December 2026): running it for paying clinics

Migration `0011_physio_production.sql`.

### Requests that get no answer
- The app sends a request again by itself (after 0.6 s, then 1.8 s) when it got no answer: the connection failed, the answer was cut off part-way, or the hosting platform answered 502, 503, 504 or 546 with no error code of the app's.
- Sent again: every GET, PUT, DELETE and PATCH (except `/me/password`), and the POSTs that give the same result twice (`plan/publish`, `videos/:id/ready`, `files/:id/ready`, `members/:id/handover`).
- Never sent again: any other POST (a second patient, session or letter must not appear), and recordings (they have their own queue).
- A DELETE that finds nothing on its second try counts as done.

### AI cost
- One model for each task (`TASK_MODELS` in `ai.ts`): note, plan and letters use `claude-sonnet-5-5`; live prompts, exercise wording, day summary and patient memory use `claude-haiku-5-5`.
- Settings: `ANTHROPIC_MODEL` sets one model for every task; `PHYSIO_MODEL_NOTE`, `PHYSIO_MODEL_PLAN`, `PHYSIO_MODEL_DOCUMENT`, `PHYSIO_MODEL_ASSIST`, `PHYSIO_MODEL_EXERCISE`, `PHYSIO_MODEL_DAY`, `PHYSIO_MODEL_MEMORY` set one task and win over it.
- Prompt caching: the system prompt is marked for reuse on every call. The live assistant's transcript is sent in blocks cut at fixed marks (every 6,000 characters), so each call repeats the earlier blocks exactly and only the newest lines are new. If Claude refuses a request (400) it is asked once more without the marks.
- Token counts for every paid call go to `physio_ai_usage` (day, clinic, person, task, model). No text is stored.
- No second company by default: when Claude fails, the call fails (the person tries again). Sarvam is asked only with `PHYSIO_WRITING_FALLBACK=sarvam`. The same for speech with `PHYSIO_SPEECH_FALLBACK=sarvam`. Speech runs on Sarvam (decided 24 Dec 2026); without an Anthropic key Sarvam writes too.

### New routes
| Route | Who | What |
|---|---|---|
| `POST /patients/sample` | owner, therapist | Makes (or returns) the caller's practice patient: invented details, one drafted session. `{ patient, session_id, created }`. `patient.sample` is true. |
| `POST /feedback` | anyone signed in | `{ text, page }`. 3 to 4,000 characters, 20 a day for each person. Stored in `physio_feedback`. |
| `GET /clinic/export?offset=` | owner | Everything the clinic holds, 20 patients a page: `{ total, offset, next_offset, patients }`, and on the first page `{ exported_at, exported_by, clinic, people }`. Files and videos are listed, not included. |
| `POST /clinic/close` | owner | `{ confirm: <clinic name> }`. Deletes every record, file, video, invite and sign-in account of the clinic. Keeps one row in `physio_closures`. Cannot be undone. |

`GET /health` also answers `errors_last_hour` (a count, or null).

### For the people who run the service
- `physio_errors`: every 5xx answer (method, route pattern, status, code, version). Never content.
- `physio_ops_daily` (a view): for each clinic and day, people active, sessions, sessions signed, audio hours, AI calls and tokens, and estimated cost in US dollars from `physio_model_prices` and `physio_ops_prices`. Update those two tables when a provider changes its prices.
- `.github/workflows/physio-uptime.yml`: every 15 minutes, checks `/health` and the app's page; fails when the backend is down, the page does not load, or more than 10 server errors were logged in an hour.

### Screens
- Today: a "Getting started" card with the four steps of a visit and "Open the practice patient". It stays hidden once hidden (remembered on the device).
- Under every signed-in screen: Feedback, Where your data goes, Privacy, Terms.
- Organisation (owner): "Your clinic's data" with "Download everything" and "Close the clinic" (the clinic's name must be typed).
- Static pages: `/physio/data`, `/physio/privacy`, `/physio/terms`. They say "stored in Australia, processed overseas"; never "data stays in Australia".
