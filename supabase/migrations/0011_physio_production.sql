-- AI Scribe Physio: what running the app for paying clinics needs.
--   1. AI use counted by task and model, so cost can be seen and prompt reuse checked.
--   2. A log of server errors (route pattern and code only, never content).
--   3. Feedback from people using the app.
--   4. A record of clinics that closed their account.
--   5. A practice patient made of invented data.
--   6. A daily view of use and estimated cost for the people who run the service.
-- Every table is locked (row level security on, no policies): only the backend's service key reads or writes.

-- 1. AI use ------------------------------------------------------------------------------------
-- No foreign keys on purpose: these counts are the operator's cost record and outlive a closed clinic.
create table if not exists public.physio_ai_usage (
  day date not null,
  clinic_id uuid not null,
  practitioner_id uuid not null,
  task text not null,
  model text not null,
  calls integer not null default 0,
  input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  cache_read_tokens bigint not null default 0,
  cache_write_tokens bigint not null default 0,
  primary key (day, practitioner_id, task, model)
);
alter table public.physio_ai_usage enable row level security;
create index if not exists physio_ai_usage_clinic on public.physio_ai_usage (clinic_id, day);

create or replace function public.physio_add_ai_usage(
  p_day date, p_clinic uuid, p_practitioner uuid, p_task text, p_model text,
  p_in bigint, p_out bigint, p_cache_read bigint, p_cache_write bigint
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.physio_ai_usage as u
    (day, clinic_id, practitioner_id, task, model, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
  values
    (p_day, p_clinic, p_practitioner, left(p_task, 24), left(p_model, 80), 1,
     greatest(p_in, 0), greatest(p_out, 0), greatest(p_cache_read, 0), greatest(p_cache_write, 0))
  on conflict (day, practitioner_id, task, model) do update
    set calls = u.calls + 1,
        input_tokens = u.input_tokens + greatest(p_in, 0),
        output_tokens = u.output_tokens + greatest(p_out, 0),
        cache_read_tokens = u.cache_read_tokens + greatest(p_cache_read, 0),
        cache_write_tokens = u.cache_write_tokens + greatest(p_cache_write, 0);
$$;
revoke all on function public.physio_add_ai_usage(date, uuid, uuid, text, text, bigint, bigint, bigint, bigint) from public, anon, authenticated;
grant execute on function public.physio_add_ai_usage(date, uuid, uuid, text, text, bigint, bigint, bigint, bigint) to service_role;

-- 2. Server errors -----------------------------------------------------------------------------
create table if not exists public.physio_errors (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  method text not null,
  route text not null,
  status integer not null,
  code text not null,
  version text
);
alter table public.physio_errors enable row level security;
create index if not exists physio_errors_at on public.physio_errors (at desc);

-- 3. Feedback ----------------------------------------------------------------------------------
create table if not exists public.physio_feedback (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  clinic_id uuid,
  practitioner_id uuid,
  role text,
  page text,
  body text not null,
  version text,
  handled_at timestamptz
);
alter table public.physio_feedback enable row level security;
create index if not exists physio_feedback_recent on public.physio_feedback (created_at desc);
create index if not exists physio_feedback_person on public.physio_feedback (practitioner_id, created_at desc);

-- 4. Closed clinics ----------------------------------------------------------------------------
-- Kept after everything else of the clinic is deleted: that it existed, and when its owner closed it.
create table if not exists public.physio_closures (
  id uuid primary key default gen_random_uuid(),
  closed_at timestamptz not null default now(),
  clinic_id uuid not null,
  clinic_name text,
  people integer not null default 0,
  patients integer not null default 0,
  users_left integer not null default 0
);
alter table public.physio_closures enable row level security;

-- 5. Practice patient --------------------------------------------------------------------------
alter table public.physio_patients add column if not exists is_sample boolean not null default false;

-- 6. Use and estimated cost ----------------------------------------------------------------------
-- Prices are entered by hand (US dollars). Update them when a provider changes its prices.
create table if not exists public.physio_model_prices (
  model_prefix text primary key,
  input_usd_per_m numeric not null,
  output_usd_per_m numeric not null,
  cache_read_usd_per_m numeric not null,
  cache_write_usd_per_m numeric not null,
  checked_on date not null
);
alter table public.physio_model_prices enable row level security;
insert into public.physio_model_prices (model_prefix, input_usd_per_m, output_usd_per_m, cache_read_usd_per_m, cache_write_usd_per_m, checked_on)
values
  ('claude-sonnet-5-5', 2.00, 10.00, 0.10, 2.50, date '2026-12-21'),
  ('claude-haiku-5-5', 0.10, 0.50, 0.01, 0.125, date '2026-12-21')
on conflict (model_prefix) do nothing;

create table if not exists public.physio_ops_prices (
  item text primary key,
  usd numeric not null,
  note text,
  checked_on date not null
);
alter table public.physio_ops_prices enable row level security;
insert into public.physio_ops_prices (item, usd, note, checked_on)
values ('speech_audio_hour', 0.10, 'Soniox, per hour of audio', date '2026-12-21')
on conflict (item) do nothing;

-- One row for each clinic and day. Read it in the Supabase dashboard (Table editor) or with SQL.
create or replace view public.physio_ops_daily
with (security_invoker = true)
as
with audio as (
  select u.day, pr.clinic_id,
         count(*) filter (where u.audio_seconds > 0 or u.generations > 0) as people_active,
         sum(u.audio_seconds) / 3600.0 as audio_hours,
         sum(u.generations) as generations
    from public.physio_usage u
    join public.physio_practitioners pr on pr.id = u.practitioner_id
   group by u.day, pr.clinic_id
),
ai as (
  select a.day, a.clinic_id,
         sum(a.calls) as ai_calls,
         sum(a.input_tokens) as input_tokens,
         sum(a.output_tokens) as output_tokens,
         sum(a.cache_read_tokens) as cache_read_tokens,
         sum(a.cache_write_tokens) as cache_write_tokens,
         sum(
           (a.input_tokens * coalesce(p.input_usd_per_m, 0)
            + a.output_tokens * coalesce(p.output_usd_per_m, 0)
            + a.cache_read_tokens * coalesce(p.cache_read_usd_per_m, 0)
            + a.cache_write_tokens * coalesce(p.cache_write_usd_per_m, 0)) / 1000000.0
         ) as ai_usd,
         count(*) filter (where p.model_prefix is null) as unpriced_rows
    from public.physio_ai_usage a
    left join lateral (
      select mp.* from public.physio_model_prices mp
       where a.model like mp.model_prefix || '%'
       order by length(mp.model_prefix) desc
       limit 1
    ) p on true
   group by a.day, a.clinic_id
),
sessions as (
  select s.session_date as day, s.clinic_id,
         count(*) as sessions,
         count(*) filter (where s.signed_at is not null) as sessions_signed
    from public.physio_sessions s
   group by s.session_date, s.clinic_id
),
days as (
  select day, clinic_id from audio
  union select day, clinic_id from ai
  union select day, clinic_id from sessions
)
select d.day,
       d.clinic_id,
       c.name as clinic,
       coalesce(c.is_test, false) as is_test,
       coalesce(au.people_active, 0) as people_active,
       coalesce(se.sessions, 0) as sessions,
       coalesce(se.sessions_signed, 0) as sessions_signed,
       round(coalesce(au.audio_hours, 0)::numeric, 2) as audio_hours,
       coalesce(au.generations, 0) as generations,
       coalesce(ai.ai_calls, 0) as ai_calls,
       coalesce(ai.input_tokens, 0) as input_tokens,
       coalesce(ai.output_tokens, 0) as output_tokens,
       coalesce(ai.cache_read_tokens, 0) as cache_read_tokens,
       coalesce(ai.cache_write_tokens, 0) as cache_write_tokens,
       round(coalesce(ai.ai_usd, 0)::numeric, 4) as ai_usd,
       round((coalesce(au.audio_hours, 0) * (select usd from public.physio_ops_prices where item = 'speech_audio_hour'))::numeric, 4) as speech_usd,
       coalesce(ai.unpriced_rows, 0) as unpriced_rows
  from days d
  left join public.physio_clinics c on c.id = d.clinic_id
  left join audio au on au.day = d.day and au.clinic_id = d.clinic_id
  left join ai on ai.day = d.day and ai.clinic_id = d.clinic_id
  left join sessions se on se.day = d.day and se.clinic_id = d.clinic_id;

revoke all on public.physio_ops_daily from public, anon, authenticated;
grant select on public.physio_ops_daily to service_role;
