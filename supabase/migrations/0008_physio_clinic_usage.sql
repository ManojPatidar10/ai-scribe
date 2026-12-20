-- AI Scribe Physio: the audio a whole clinic has recorded on one day, for the clinic's own
-- daily ceiling (clinic setting daily_audio_hours).
create or replace function public.physio_clinic_usage(p_clinic uuid, p_day date)
returns numeric
language sql
stable
set search_path = public
as $$
  select coalesce(sum(u.audio_seconds), 0)
    from public.physio_usage u
    join public.physio_practitioners pr on pr.id = u.practitioner_id
   where pr.clinic_id = p_clinic
     and u.day = p_day;
$$;

revoke all on function public.physio_clinic_usage(uuid, date) from public, anon, authenticated;
grant execute on function public.physio_clinic_usage(uuid, date) to service_role;
