-- Make Local CLI Subscription Mode ('local_cli' / 'auto') the default for
-- Shared Memory OptMem compression, and add optional BYO embeddings provider
-- columns + RPC (keeping $0 local hybrid embeddings as the default).

alter table public.hivra_org_brain_config
  alter column summarizer_provider set default 'local_cli',
  alter column summarizer_model set default 'auto';

-- Upgrade untouched org configs that never explicitly selected 'off' or a BYO key.
update public.hivra_org_brain_config
   set summarizer_provider = 'local_cli',
       summarizer_model = coalesce(summarizer_model, 'auto')
 where summarizer_provider = 'off'
   and summarizer_updated_at is null;

alter table public.hivra_org_brain_config
  add column if not exists embedding_provider text not null default 'local'
    check (embedding_provider in ('local', 'openrouter', 'openai_compatible')),
  add column if not exists embedding_model text,
  add column if not exists embedding_base_url text,
  add column if not exists embedding_api_key_encrypted text,
  add column if not exists embedding_updated_at timestamptz;

create or replace function public.hivra_brain_set_embedding_config(
  p_org_id uuid,
  p_provider text,
  p_model text default null,
  p_base_url text default null,
  p_api_key_encrypted text default null,
  p_clear_api_key boolean default false,
  p_actor_user_id text default null
)
returns public.hivra_org_brain_config
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_cfg public.hivra_org_brain_config;
  v_provider text := lower(btrim(coalesce(p_provider, 'local')));
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;

  if v_provider not in ('local', 'openrouter', 'openai_compatible') then
    raise exception 'hivra_brain: invalid embedding provider' using errcode = 'HN422';
  end if;

  insert into public.hivra_org_brain_config (
    org_id,
    embedding_provider,
    embedding_model,
    embedding_base_url,
    embedding_api_key_encrypted,
    embedding_updated_at,
    updated_at
  ) values (
    p_org_id,
    v_provider,
    nullif(btrim(coalesce(p_model, '')), ''),
    nullif(btrim(coalesce(p_base_url, '')), ''),
    case when p_clear_api_key then null else nullif(btrim(coalesce(p_api_key_encrypted, '')), '') end,
    clock_timestamp(),
    clock_timestamp()
  )
  on conflict (org_id) do update set
    embedding_provider = excluded.embedding_provider,
    embedding_model = excluded.embedding_model,
    embedding_base_url = excluded.embedding_base_url,
    embedding_api_key_encrypted = case
      when p_clear_api_key then null
      when nullif(btrim(coalesce(p_api_key_encrypted, '')), '') is not null then excluded.embedding_api_key_encrypted
      else public.hivra_org_brain_config.embedding_api_key_encrypted
    end,
    embedding_updated_at = clock_timestamp(),
    updated_at = clock_timestamp()
  returning * into v_cfg;

  return v_cfg;
end;
$$;

revoke all on function public.hivra_brain_set_embedding_config(uuid, text, text, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_set_embedding_config(uuid, text, text, text, text, boolean, text) to service_role;
