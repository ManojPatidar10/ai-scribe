-- AI Scribe Physio: a clinic can have the transcripts of signed notes deleted after a
-- number of days (clinic setting transcript_days). The signed note itself is kept.

alter table public.physio_sessions add column if not exists transcript_deleted_at timestamptz;

-- Deletes the transcript lines of this clinic's notes signed more than p_days ago, up to
-- 500 sessions a call, and marks each session. Answers how many sessions were cleared.
create or replace function public.physio_purge_transcripts(p_clinic uuid, p_days integer)
returns integer
language plpgsql
set search_path = public
as $$
declare
  cleared integer := 0;
begin
  if p_days is null or p_days < 1 then
    return 0;
  end if;
  with old as (
    select s.id
      from public.physio_sessions s
     where s.clinic_id = p_clinic
       and s.status = 'signed'
       and s.transcript_deleted_at is null
       and s.signed_at < now() - make_interval(days => p_days)
     limit 500
  ), gone as (
    delete from public.physio_segments g using old where g.session_id = old.id
  ), marked as (
    update public.physio_sessions s set transcript_deleted_at = now() from old where s.id = old.id returning 1
  )
  select count(*) into cleared from marked;
  return cleared;
end;
$$;

revoke all on function public.physio_purge_transcripts(uuid, integer) from public, anon, authenticated;
grant execute on function public.physio_purge_transcripts(uuid, integer) to service_role;
