-- AI Scribe Physio: Google sign-in, and indexes for the queries the app runs most.

-- When a person may sign in with Google: their account was made with Google, or they
-- connected Google while signed in. Null means Google does not sign this person in.
alter table public.physio_practitioners add column if not exists google_at timestamptz;

-- Foreign keys that had no index (deleting a session or a clinic scanned these tables).
create index if not exists physio_appointments_session on public.physio_appointments (session_id);
create index if not exists physio_documents_session on public.physio_documents (session_id);
create index if not exists physio_resets_clinic on public.physio_resets (clinic_id);

-- The activity log is read newest first by id within a clinic; the old index was on the time and went unused.
drop index if exists public.physio_audit_clinic;
create index if not exists physio_audit_clinic on public.physio_audit (clinic_id, id desc);

-- A therapist's own patients, newest activity first: the patient list.
drop index if exists public.physio_patients_therapist;
create index if not exists physio_patients_therapist on public.physio_patients (practitioner_id, updated_at desc);

-- Notes waiting to be signed: Today, and the owner's table of people.
create index if not exists physio_sessions_unsigned on public.physio_sessions (practitioner_id, session_date) where status in ('recorded', 'drafted');
