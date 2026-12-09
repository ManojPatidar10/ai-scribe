-- Headings of the patient handout per language (machine translated once, then cached
-- so they stay the same from visit to visit and can be corrected by hand).
create table if not exists public.label_texts (
  language_code text not null,
  version text not null,
  labels jsonb not null,
  source text not null default 'machine',
  created_at timestamptz not null default now(),
  primary key (language_code, version)
);

alter table public.label_texts enable row level security;
revoke all on public.label_texts from anon, authenticated;
