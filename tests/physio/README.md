# Physio backend tests

Tooling that checks the physio backend against its contract (`docs/physio/SPEC.md`,
sections 2 to 4) and under load. Plain Node 22.18 or later, no dependencies.

| File | What it is |
|---|---|
| `mock-backend.mjs` | An in-memory backend that follows the contract, for browser tests and for running the suites locally |
| `lib.mjs` | Shared helpers: API client, admin credentials, test accounts, cleanup, test WAV and video, percentiles |
| `api.test.mjs` | Feature and security tests (`node --test`) against any deployment |
| `load.mjs` | Load test |
| `../../.github/workflows/physio-live-tests.yml` | Runs both against the deployed backend |

```sh
cd tests
npm run mock:physio          # the mock on http://localhost:4720 (API and app on one origin)
npm run test:physio-api      # the API suite; starts its own mock when PHYSIO_API_BASE is unset
npm run test:physio-load     # the load test; starts its own mock when no base URL is given
npm run test:physio-load -- --vus 10 --duration 15
```

## The sign-in rate limit (read this before changing a test)

The backend signs every user in from its own IP address, and Supabase Auth allows
roughly **30 sign-ups plus sign-ins per 5 minutes per IP**. Every test run shares that
budget with real users.

- `api.test.mjs` makes at most **12** (two test accounts, two sign-ins, one wrong
  password, two refreshes and, only with `PHYSIO_INVITE_CODE`, three sign-ups). It
  signs each clinic in once and reuses the tokens in every test. Its last test fails if
  the count goes over 12.
- `load.mjs` makes at most **5** test accounts, signs each in once (10 calls), and
  shares each token among several virtual practitioners (25 = 5 accounts x 5). Nobody
  signs in inside the loop; a token is refreshed only if the run outlasts it.
- A 429 on a sign-in is reported as **"auth rate limit"**, never as a failed route. Wait
  five minutes and run again.
- The mock can play this limit: `--auth-limit 30` (or `startMock({ authLimit: { max: 30, windowSeconds: 300 } })`).
  Both suites start their own mock with it on.

## Environment

| Variable | Used by | Meaning |
|---|---|---|
| `PHYSIO_API_BASE` | both | Backend, e.g. `https://tqrzsbzvcqfmpoyqnhlp.supabase.co/functions/v1/physio`. Unset: a mock is started. |
| `PHYSIO_SELFTEST_TOKEN` | both | Admin token for `/admin/test-account` and `/admin/test-cleanup` outside GitHub Actions. The mock's is `mock-selftest-token`. |
| `ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN` | both | Set by GitHub Actions with `id-token: write`. Then `adminAuthHeaders()` asks for a fresh identity token (audience `physio-admin`) on every call instead. |
| `PHYSIO_INVITE_CODE` | API | Runs the sign-up cases. They create real, non-test clinics that test cleanup cannot remove, so leave it unset on production. On the mock it is `TEST-INVITE-0001` and always on. |
| `PHYSIO_REAL_AI=1` | API | One extra flow with `x-fake-ai: speech`: 12 canned transcript chunks, then a real note, plan and GP letter (3 paid model calls). |
| `PHYSIO_RESULTS_FILE` | API | Write the run's base URL and auth-call count as JSON. |
| `PHYSIO_LOAD_*` | load | Every load option, see below. |
| `PHYSIO_MOCK_FAULTS` | mock | Deliberate bugs, see below. |

## API suite (`api.test.mjs`)

35 tests, run in order as one story. It creates test clinics A and B, sends
`x-fake-ai: 1`, and deletes test clinics at the end. Every assertion message states what
the contract requires, so a failure reads as a bug report. Covered: health, CORS,
unknown route, malformed and oversized bodies; auth (missing and garbage tokens, login,
wrong password, refresh, sign-up with invite and join codes and their refusals);
clinic and owner-only routes; formats; patients (PatientDetail key by key, search,
memory, archive, delete cascade); sessions (consent, transcription out of order and
repeated, bad audio, `nothing_recorded`, `no_note`, note, edit, illegal status, sign,
signed is immutable, custom format, list by date); plan (generate, normalised save,
publish semantics, unpublish, describe exercise); documents; portal (no clinical data
in the serialised answer, progress, link rotation and removal); videos (two-step upload,
URL returns bytes, 6 portal and 12 per patient limits); day summary; tenancy (clinic B
gets 404 on every route of clinic A's patient, session, document, plan, video and
format, and A's records are unchanged); admin route refusals.

Cleanup calls `/admin/test-cleanup` with `older_than_minutes: 0`, which removes every
test clinic on that backend, including those of another run in progress. Do not run two
suites against one deployment at once (the workflow has a concurrency group for this).

## Load test (`load.mjs`)

Each virtual practitioner loops: today's sessions, patient search, new patient, open
patient, live session with consent, six 20-second chunks 300 ms apart (assistant once in
the middle), note, edit and save, sign, generate, save and publish the plan, share link,
patient page, progress tick.

| Flag | Variable | Default |
|---|---|---|
| `--base` | `PHYSIO_API_BASE` | mock |
| `--vus` | `PHYSIO_LOAD_VUS` | 25 |
| `--duration` (s) | `PHYSIO_LOAD_DURATION` | 60 |
| `--ramp-up` (s) | `PHYSIO_LOAD_RAMP_UP` | a sixth of the duration, at most 10 |
| `--think-ms` | `PHYSIO_LOAD_THINK_MS` | 400 (randomised 0.5x to 1.5x) |
| `--accounts` | `PHYSIO_LOAD_ACCOUNTS` | 5 (the maximum) |
| `--concurrency` | `PHYSIO_LOAD_CONCURRENCY` | 32 requests in flight at most |
| `--chunks`, `--chunk-seconds`, `--chunk-gap-ms` | `PHYSIO_LOAD_CHUNKS` ... | 6, 20, 300 |
| `--max-error-rate` | `PHYSIO_LOAD_MAX_ERROR_RATE` | 0.01 |
| `--max-p95-ms` | `PHYSIO_LOAD_MAX_P95_MS` | 2000 (non-model routes only) |
| `--out` | `PHYSIO_LOAD_OUT` | `load-results.json` |
| `--no-cleanup` | `PHYSIO_LOAD_CLEANUP=0` | cleanup on |

It records count, errors by status, p50, p95, p99 and max per route, and throughput;
prints a table, writes the JSON file and, when `GITHUB_STEP_SUMMARY` is set, appends a
Markdown table. It exits 1 when the error rate or a non-model route's p95 is over its
threshold (routes that call speech or the writing model on a real clinic are marked and
reported but not held to the p95). It answers a 429 or 503 by waiting as long as
`retry-after` says (or backing off) and retrying twice, and always runs test cleanup at
the end, also after Ctrl-C (press twice to quit at once) or an error.

## Mock backend (`mock-backend.mjs`)

```js
import { startMock } from "./physio/mock-backend.mjs";
const mock = await startMock({ port: 4720 });   // { url, apiBase, port, state, close }
// mock.apiBase === "http://127.0.0.1:4720/functions/v1/physio"
```

- API under `/functions/v1/physio/...`. Every other GET serves `public/` (or
  `staticDir`; `false` for none), with `index.html` for folders and the production
  security headers from `vercel.json`. Pages under `/physio/` get one extra script,
  `/__physio-mock.js`, that sets `window.__PHYSIO_API_BASE__` to the mock, so the app
  and the API share one origin in browser tests. Set `window.__PHYSIO_FAKE_AI__` yourself
  if you want the app to send `x-fake-ai`; the mock is always canned either way.
- Canned speech and writing come from the real `supabase/functions/physio/fake.ts`, and
  the built-in formats, format validation and normalisers from `formats.ts` and
  `prompts.ts`, so the mock shows what the deployed fake mode shows. `GET /__state`
  reports which were used (`canned`).
- Rules enforced as in the backend: opaque bearer tokens with `expires_at`, refresh
  tokens that work once, tenancy (another clinic's record is 404), invite code
  `TEST-INVITE-0001` and join codes, password length, consent for live sessions,
  `already_signed`, `nothing_recorded`, `no_note`, `no_notes`, UUID ids (malformed is
  404), WAV checks (RIFF/WAVE, 16 kHz mono 16-bit, at most 31 s, at most 6 MB), publish
  semantics, share token rotation, the `Portal` shape only, video limits, the two-step
  upload (it accepts the `PUT` at the upload URL it hands out and plays a tiny WebM at
  the playback URL; a real MP4 or WebM upload is played back as sent), the progress day
  window, owner-only clinic routes, admin routes (`x-selftest-token:
  mock-selftest-token`; `/admin/keys*` always 401, since the mock cannot check a GitHub
  token). Usage caps are off, as in fake mode; `startMock({ caps: { generations: 3 } })`
  turns them on to stage `daily_limit`.

### Test hooks

All hooks live under the API prefix (or at the root) and need no auth.

| Hook | Effect |
|---|---|
| `GET /__state` | Counts of every record, calls per route, the last 50 requests, the last 20 audio chunks, usage, armed hooks, canned sources |
| `GET /__latency?route=POST%20/sessions/:id/note&ms=1500[&times=3]` | Delay matching requests. `route` is `METHOD /pattern`, `/pattern`, a literal path, or `*`. `ms=0` removes it. |
| `GET /__fail?route=POST%20/sessions/:id/transcribe&status=402&code=credits_exhausted[&message=...][&times=2][&retry_after=5]` | Make the next matching call(s) fail with that status and code (default code from the status). |
| `GET /__reset[?data=1]` | Clear hooks; with `data=1` also every record. |
| header `x-mock-latency: 800` or query `__latency=800` | Delay this one request. |
| header `x-mock-fail: 503:upstream_error` or query `__fail=503` | Fail this one request. |

### Deliberate faults

`--faults a,b` (or `PHYSIO_MOCK_FAULTS`, or `startMock({ faults })`) switches on a bug,
to prove a suite catches it: `tenancy` (other clinics' records visible), `consent`
(live sessions without consent), `portal-leak` (notes, needs_review and memory on the
portal), `publish` (portal shows the unpublished draft), `share-rotation` (a new link
keeps the old token), `signed` (signed notes can change). Each one fails at least one
API test.

## Workflow (`physio-live-tests.yml`)

Runs against `https://tqrzsbzvcqfmpoyqnhlp.supabase.co/functions/v1/physio`, on main only
(the backend accepts GitHub identity tokens from main only). Start it from the Actions
tab (options: load test yes/no, virtual practitioners, duration, real AI yes/no), or by
committing a change to `tests/physio/RUN-LIVE` on main, whose `key=value` lines set the
same options (`load=yes`, `vus=25`, `duration=60`, `real_ai=no`; missing keys take
these defaults). Jobs: options, API tests, load test (after the API tests, unless
turned off), and a final cleanup that always runs. Results are uploaded as artifacts
and summarised on the run page. No secrets are needed.
