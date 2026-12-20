-- AI Scribe Physio: files on a patient's record, password reset links from the owner,
-- and a whole-app total of a day's use.
--
-- As before, row level security is on with no policies: only the edge function reaches these.

create table if not exists public.physio_files (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 160),
  content_type text not null,
  size_bytes bigint not null default 0,
  storage_path text not null,
  uploaded_by uuid,
  status text not null default 'pending' check (status in ('pending', 'ready')),
  created_at timestamptz not null default now()
);
create index if not exists physio_files_patient on public.physio_files (patient_id, created_at);
create index if not exists physio_files_clinic on public.physio_files (clinic_id);

-- One reset link lets one person set a new password once. Only a hash of its token is kept.
create table if not exists public.physio_resets (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  practitioner_id uuid not null references public.physio_practitioners (id) on delete cascade,
  token_hash text not null unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists physio_resets_person on public.physio_resets (practitioner_id);

alter table public.physio_files enable row level security;
alter table public.physio_resets enable row level security;
revoke all on public.physio_files, public.physio_resets from public, anon, authenticated;

-- Everyone's use on one day, for the whole-app ceiling.
create or replace function public.physio_usage_day(p_day date)
returns table (audio_seconds numeric, generations bigint)
language sql
stable
set search_path = public
as $$
  select coalesce(sum(u.audio_seconds), 0), coalesce(sum(u.generations), 0)::bigint
    from public.physio_usage u
   where u.day = p_day;
$$;

revoke all on function public.physio_usage_day(date) from public, anon, authenticated;
grant execute on function public.physio_usage_day(date) to service_role;

-- Private bucket for files added to a patient's record (referrals, imaging reports, forms).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('physio-files', 'physio-files', false, 15728640,
        array['application/pdf', 'image/jpeg', 'image/png', 'image/webp',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document'])
on conflict (id) do nothing;
