-- AI Scribe Physio: the organisation layer.
--
-- Adds a front-desk role, the ability to turn a person's access off, a therapist for each
-- patient (so a therapist can be limited to their own patients), clinic settings, invites
-- that are tied to an email address, visits in a schedule, and an end date on patient links.
--
-- As in 0003, row level security is on with no policies: only the edge function, which
-- uses the service key, reaches these tables.

-- People --------------------------------------------------------------------------------

alter table public.physio_practitioners drop constraint if exists physio_practitioners_role_check;
alter table public.physio_practitioners
  add constraint physio_practitioners_role_check check (role in ('owner', 'member', 'front_desk'));
alter table public.physio_practitioners add column if not exists suspended_at timestamptz;
alter table public.physio_practitioners add column if not exists last_login_at timestamptz;

-- Clinic settings: own_patients_only, link_days, idle_minutes, join_code_on.
-- Missing keys take the defaults in supabase/functions/physio/org.ts.
alter table public.physio_clinics add column if not exists settings jsonb not null default '{}'::jsonb;

-- Patients ------------------------------------------------------------------------------

-- The patient's therapist. Null when that person has left; the owner then hands the patient on.
alter table public.physio_patients
  add column if not exists practitioner_id uuid references public.physio_practitioners (id) on delete set null;
alter table public.physio_patients add column if not exists share_expires_at timestamptz;

update public.physio_patients
   set practitioner_id = created_by
 where practitioner_id is null
   and created_by in (select id from public.physio_practitioners);

create index if not exists physio_patients_therapist on public.physio_patients (practitioner_id);

-- Invites -------------------------------------------------------------------------------

-- One invite lets one email address join one clinic in one role. Only a hash of the
-- link's token is kept, so reading this table does not give anyone a working link.
create table if not exists public.physio_invites (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  email text not null,
  role text not null check (role in ('owner', 'member', 'front_desk')),
  token_hash text not null unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists physio_invites_clinic on public.physio_invites (clinic_id, created_at desc);

-- Schedule ------------------------------------------------------------------------------

create table if not exists public.physio_appointments (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  practitioner_id uuid not null references public.physio_practitioners (id) on delete cascade,
  starts_at timestamptz not null,
  minutes integer not null default 30 check (minutes between 5 and 480),
  kind text not null default 'follow_up' check (kind in ('first', 'follow_up', 'review')),
  note text,
  status text not null default 'booked' check (status in ('booked', 'cancelled', 'no_show')),
  session_id uuid references public.physio_sessions (id) on delete set null,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists physio_appointments_clinic on public.physio_appointments (clinic_id, starts_at);
create index if not exists physio_appointments_therapist on public.physio_appointments (practitioner_id, starts_at);
create index if not exists physio_appointments_patient on public.physio_appointments (patient_id, starts_at desc);

drop trigger if exists physio_appointments_touch on public.physio_appointments;
create trigger physio_appointments_touch before update on public.physio_appointments
  for each row execute function public.touch_updated_at();

-- Activity log: reading one person's or one record's history.
create index if not exists physio_audit_entity on public.physio_audit (clinic_id, entity, entity_id);

-- Access --------------------------------------------------------------------------------

alter table public.physio_invites enable row level security;
alter table public.physio_appointments enable row level security;
revoke all on public.physio_invites, public.physio_appointments from public, anon, authenticated;

-- People screen -------------------------------------------------------------------------

-- For each person of a clinic: how many patients are theirs and how many of their notes wait to be signed.
create or replace function public.physio_member_stats(p_clinic uuid)
returns table (practitioner_id uuid, patients bigint, to_sign bigint)
language sql
stable
set search_path = public
as $$
  select pr.id,
         (select count(*) from public.physio_patients pa
           where pa.clinic_id = p_clinic and pa.practitioner_id = pr.id and pa.archived_at is null),
         (select count(*) from public.physio_sessions s
           where s.clinic_id = p_clinic and s.practitioner_id = pr.id and s.status in ('recorded', 'drafted'))
    from public.physio_practitioners pr
   where pr.clinic_id = p_clinic;
$$;

revoke all on function public.physio_member_stats(uuid) from public, anon, authenticated;
grant execute on function public.physio_member_stats(uuid) to service_role;
