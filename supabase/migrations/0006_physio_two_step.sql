-- AI Scribe Physio: two-step sign-in. The authenticator itself is kept by the sign-in
-- service; this column only says who has it on, for the clinic owner's People screen.
alter table public.physio_practitioners add column if not exists two_step_at timestamptz;
