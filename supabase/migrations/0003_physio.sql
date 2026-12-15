-- AI Scribe for Physio: schema.
-- Same rule as the rest of the database: row level security is ON with no policies,
-- so the browser can never read or write these tables. All access goes through the
-- `physio` edge function, which checks who is calling and uses the secret key.
-- Every row belongs to a clinic; the function filters every query by clinic.

create table if not exists public.physio_clinics (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  join_code text not null unique,
  is_test boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.physio_practitioners (
  id uuid primary key references auth.users (id) on delete cascade,
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  email text not null,
  name text not null check (length(btrim(name)) between 1 and 120),
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now()
);
create index if not exists physio_practitioners_clinic on public.physio_practitioners (clinic_id);

create table if not exists public.physio_formats (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  sections jsonb not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists physio_formats_clinic on public.physio_formats (clinic_id);

create table if not exists public.physio_patients (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  dob date,
  sex text,
  phone text,
  email text,
  condition text,
  memory jsonb not null default '{}'::jsonb,
  share_token text unique,
  share_created_at timestamptz,
  archived_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists physio_patients_clinic on public.physio_patients (clinic_id, updated_at desc);

-- A live session records the patient, so it cannot exist without recorded consent.
create table if not exists public.physio_sessions (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  practitioner_id uuid not null,
  mode text not null check (mode in ('live', 'dictation')),
  format_id text not null,
  format jsonb not null,
  status text not null default 'open' check (status in ('open', 'recording', 'recorded', 'drafted', 'signed')),
  consent jsonb,
  session_date date not null default current_date,
  duration_seconds numeric not null default 0,
  note jsonb,
  needs_review jsonb not null default '[]'::jsonb,
  visit_summary text,
  assistant jsonb,
  llm_provider text,
  llm_model text,
  stt_provider text,
  signed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint physio_live_needs_consent
    check (mode <> 'live' or (consent is not null and (consent ->> 'given') = 'true'))
);
create index if not exists physio_sessions_patient on public.physio_sessions (patient_id, session_date desc);
create index if not exists physio_sessions_day on public.physio_sessions (practitioner_id, session_date);
create index if not exists physio_sessions_clinic on public.physio_sessions (clinic_id);

create table if not exists public.physio_segments (
  session_id uuid not null references public.physio_sessions (id) on delete cascade,
  seq integer not null check (seq >= 0),
  start_ms integer not null default 0,
  dur_ms integer not null default 0,
  text text not null default '',
  provider text,
  created_at timestamptz not null default now(),
  primary key (session_id, seq)
);

create table if not exists public.physio_plans (
  patient_id uuid primary key references public.physio_patients (id) on delete cascade,
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  plan jsonb not null default '{}'::jsonb,
  published boolean not null default false,
  published_plan jsonb,
  published_at timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
create index if not exists physio_plans_clinic on public.physio_plans (clinic_id);

create table if not exists public.physio_documents (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  session_id uuid references public.physio_sessions (id) on delete set null,
  type text not null,
  title text not null default '',
  body text not null default '',
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists physio_documents_patient on public.physio_documents (patient_id, created_at desc);
create index if not exists physio_documents_clinic on public.physio_documents (clinic_id);

create table if not exists public.physio_videos (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  exercise_id text not null,
  title text not null default '',
  storage_path text not null,
  content_type text not null,
  size_bytes bigint not null default 0,
  uploaded_by text not null check (uploaded_by in ('practitioner', 'patient')),
  status text not null default 'pending' check (status in ('pending', 'ready')),
  created_at timestamptz not null default now()
);
create index if not exists physio_videos_patient on public.physio_videos (patient_id);
create index if not exists physio_videos_clinic on public.physio_videos (clinic_id);

create table if not exists public.physio_progress (
  id bigint generated always as identity primary key,
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  exercise_id text not null,
  day date not null,
  done boolean not null,
  pain integer check (pain between 0 and 10),
  comment text,
  created_at timestamptz not null default now(),
  unique (patient_id, exercise_id, day)
);
create index if not exists physio_progress_clinic on public.physio_progress (clinic_id);

create table if not exists public.physio_usage (
  practitioner_id uuid not null,
  day date not null,
  audio_seconds numeric not null default 0,
  generations integer not null default 0,
  primary key (practitioner_id, day)
);

create table if not exists public.physio_day_summaries (
  practitioner_id uuid not null,
  day date not null,
  summary jsonb not null,
  created_at timestamptz not null default now(),
  primary key (practitioner_id, day)
);

create table if not exists public.physio_audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  clinic_id uuid,
  practitioner_id uuid,
  action text not null,
  entity text,
  entity_id text,
  meta jsonb
);
create index if not exists physio_audit_clinic on public.physio_audit (clinic_id, at desc);

alter table public.physio_clinics enable row level security;
alter table public.physio_practitioners enable row level security;
alter table public.physio_formats enable row level security;
alter table public.physio_patients enable row level security;
alter table public.physio_sessions enable row level security;
alter table public.physio_segments enable row level security;
alter table public.physio_plans enable row level security;
alter table public.physio_documents enable row level security;
alter table public.physio_videos enable row level security;
alter table public.physio_progress enable row level security;
alter table public.physio_usage enable row level security;
alter table public.physio_day_summaries enable row level security;
alter table public.physio_audit enable row level security;

revoke all on
  public.physio_clinics, public.physio_practitioners, public.physio_formats,
  public.physio_patients, public.physio_sessions, public.physio_segments,
  public.physio_plans, public.physio_documents, public.physio_videos,
  public.physio_progress, public.physio_usage, public.physio_day_summaries,
  public.physio_audit
from anon, authenticated;

create or replace trigger physio_formats_touch before update on public.physio_formats
  for each row execute function public.touch_updated_at();
create or replace trigger physio_patients_touch before update on public.physio_patients
  for each row execute function public.touch_updated_at();
create or replace trigger physio_sessions_touch before update on public.physio_sessions
  for each row execute function public.touch_updated_at();
create or replace trigger physio_documents_touch before update on public.physio_documents
  for each row execute function public.touch_updated_at();

-- Adds to the usage counters for one practitioner and day in a single statement,
-- so two requests arriving together cannot lose an update.
create or replace function public.physio_add_usage(p_practitioner uuid, p_day date, p_audio numeric, p_generations integer)
returns table (audio_seconds numeric, generations integer)
language sql
security definer
set search_path = ''
as $$
  insert into public.physio_usage as u (practitioner_id, day, audio_seconds, generations)
  values (p_practitioner, p_day, greatest(p_audio, 0), greatest(p_generations, 0))
  on conflict (practitioner_id, day) do update
    set audio_seconds = u.audio_seconds + greatest(p_audio, 0),
        generations = u.generations + greatest(p_generations, 0)
  returning u.audio_seconds, u.generations;
$$;

-- Stores a speech or writing key in Supabase Vault. Only these two names are allowed,
-- so this function cannot be used to overwrite any other secret.
create or replace function public.set_app_secret(secret_name text, secret_value text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing uuid;
begin
  if secret_name not in ('soniox_api_key', 'anthropic_api_key') then
    raise exception 'secret name not allowed';
  end if;
  if secret_value is null or length(secret_value) < 8 or length(secret_value) > 400 then
    raise exception 'secret value has an unexpected length';
  end if;
  select id into existing from vault.secrets where name = secret_name limit 1;
  if existing is null then
    perform vault.create_secret(secret_value, secret_name);
  else
    perform vault.update_secret(existing, secret_value);
  end if;
end;
$$;

revoke all on function public.set_app_secret(text, text) from public, anon, authenticated;
grant execute on function public.set_app_secret(text, text) to service_role;
revoke all on function public.physio_add_usage(uuid, date, numeric, integer) from public, anon, authenticated;
grant execute on function public.physio_add_usage(uuid, date, numeric, integer) to service_role;

-- Private bucket for exercise videos. Files are reached only through short-lived
-- signed links that the edge function hands out.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('physio-videos', 'physio-videos', false, 41943040, array['video/mp4', 'video/quicktime', 'video/webm'])
on conflict (id) do nothing;
