-- AI Scribe Physio: outcome measures. A pain score or the patient's own activities, scored
-- 0 to 10, recorded in the clinic or by the patient on their page.
--
-- As before, row level security is on with no policies: only the edge function reaches this.

create table if not exists public.physio_outcomes (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.physio_clinics (id) on delete cascade,
  patient_id uuid not null references public.physio_patients (id) on delete cascade,
  measure text not null check (measure in ('pain', 'activities')),
  items jsonb not null,
  score numeric(4, 1) not null check (score >= 0 and score <= 10),
  recorded_on date not null,
  source text not null check (source in ('clinic', 'patient')),
  recorded_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists physio_outcomes_patient on public.physio_outcomes (patient_id, recorded_on);
create index if not exists physio_outcomes_clinic on public.physio_outcomes (clinic_id);
-- The patient may score once a day for each measure; a second go that day replaces the first.
create unique index if not exists physio_outcomes_patient_day on public.physio_outcomes (patient_id, measure, recorded_on) where source = 'patient';

alter table public.physio_outcomes enable row level security;
revoke all on public.physio_outcomes from anon, authenticated;
