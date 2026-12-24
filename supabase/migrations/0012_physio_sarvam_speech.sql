-- Speech runs on Sarvam (decided 24 December 2026). The key-sync job may now store the
-- Sarvam key as well; every other secret name is still refused.
create or replace function public.set_app_secret(secret_name text, secret_value text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing uuid;
begin
  if secret_name not in ('sarvam_api_key', 'soniox_api_key', 'anthropic_api_key') then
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

-- Rs 29.40 per hour of audio (Sarvam pay-as-you-go, checked 24 December 2026), at about Rs 92 to the dollar.
update public.physio_ops_prices
   set usd = 0.32, note = 'Sarvam, per hour of audio (Rs 29.40 at about Rs 92 to the dollar)', checked_on = date '2026-12-24'
 where item = 'speech_audio_hour' and note like 'Soniox%';
