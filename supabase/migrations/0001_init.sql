-- AI Scribe: core schema.
-- Every table has row level security ON and no policies, so the browser can never
-- read or write patient data directly. All access goes through the `scribe` edge
-- function, which authenticates the clinic access code and uses the secret key.

create extension if not exists http with schema extensions;
create extension if not exists pg_net;

-- One row per consultation. A row cannot exist without recorded consent.
create table if not exists public.encounters (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  clinician_name text not null default '',
  patient_label text not null check (length(btrim(patient_label)) between 1 and 120),
  patient_age text,
  patient_sex text,
  spoken_language text not null default 'unknown',
  summary_language text not null default 'hi-IN',
  status text not null default 'consented'
    check (status in ('consented', 'recording', 'recorded', 'summarised', 'finalised')),
  duration_seconds numeric not null default 0,
  clinician_note jsonb,
  patient_summary_en jsonb,
  patient_summary_local jsonb,
  patient_summary_language text,
  note_edited boolean not null default false,
  llm_provider text,
  llm_model text,
  stt_model text,
  consent_given boolean not null check (consent_given),
  consent_at timestamptz not null,
  consent_method text not null
    check (consent_method in ('patient_tapped', 'verbal_confirmed_by_clinician')),
  consent_language text not null,
  consent_text_version text not null,
  finalised_at timestamptz,
  is_test boolean not null default false
);

create index if not exists encounters_created_at_idx on public.encounters (created_at desc);

-- Transcript pieces, one per ~25 second audio chunk. Audio itself is never stored.
create table if not exists public.segments (
  encounter_id uuid not null references public.encounters (id) on delete cascade,
  seq integer not null check (seq >= 0),
  text text not null default '',
  language_code text,
  start_seconds numeric,
  duration_seconds numeric,
  created_at timestamptz not null default now(),
  primary key (encounter_id, seq)
);

-- Who did what, when. Holds no clinical content, and survives deletion of an encounter.
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  encounter_id uuid,
  event text not null,
  detail jsonb not null default '{}'::jsonb
);

create index if not exists audit_log_encounter_idx on public.audit_log (encounter_id);

-- Consent wording per language (machine translated from the English master, then cached).
create table if not exists public.consent_texts (
  language_code text not null,
  version text not null,
  content jsonb not null,
  audio_mp3_base64 text,
  source text not null default 'machine',
  created_at timestamptz not null default now(),
  primary key (language_code, version)
);

-- Synthetic audio used by the built-in self test, cached so tests do not re-buy speech.
create table if not exists public.test_fixtures (
  name text primary key,
  content text not null,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.encounters enable row level security;
alter table public.segments enable row level security;
alter table public.audit_log enable row level security;
alter table public.consent_texts enable row level security;
alter table public.test_fixtures enable row level security;

revoke all on public.encounters, public.segments, public.audit_log,
  public.consent_texts, public.test_fixtures from anon, authenticated;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace trigger encounters_touch
  before update on public.encounters
  for each row execute function public.touch_updated_at();

-- Secrets (Sarvam key, clinic access code) live in Supabase Vault, encrypted at rest.
-- Only the backend's secret key may read them.
create or replace function public.get_app_secret(secret_name text)
returns text
language sql
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = secret_name limit 1;
$$;

revoke all on function public.get_app_secret(text) from public, anon, authenticated;
grant execute on function public.get_app_secret(text) to service_role;
revoke all on function public.touch_updated_at() from public, anon, authenticated;
