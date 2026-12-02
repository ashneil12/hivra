-- Optional per-org BYO small-LLM summarizer configuration for OptMem episodic
-- parent summary upgrades and Dream Curator lesson synthesis.
-- Default provider is 'off' (100% deterministic $0 SQL binary-tree merges).

alter table public.hivra_org_brain_config
  add column if not exists summarizer_provider text not null default 'off'
    check (summarizer_provider in ('off', 'openrouter', 'openai_compatible', 'anthropic')),
  add column if not exists summarizer_model text,
  add column if not exists summarizer_base_url text,
  add column if not exists summarizer_api_key_encrypted text,
  add column if not exists summarizer_updated_at timestamptz;

create or replace function public.hivra_brain_set_summarizer_config(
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
  v_provider text := lower(btrim(coalesce(p_provider, 'off')));
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;

  if v_provider not in ('off', 'openrouter', 'openai_compatible', 'anthropic') then
    raise exception 'hivra_brain: invalid summarizer provider' using errcode = 'HN422';
  end if;

  insert into public.hivra_org_brain_config (
    org_id,
    summarizer_provider,
    summarizer_model,
    summarizer_base_url,
    summarizer_api_key_encrypted,
    summarizer_updated_at,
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
    summarizer_provider = excluded.summarizer_provider,
    summarizer_model = excluded.summarizer_model,
    summarizer_base_url = excluded.summarizer_base_url,
    summarizer_api_key_encrypted = case
      when p_clear_api_key then null
      when nullif(btrim(coalesce(p_api_key_encrypted, '')), '') is not null then excluded.summarizer_api_key_encrypted
      else public.hivra_org_brain_config.summarizer_api_key_encrypted
    end,
    summarizer_updated_at = clock_timestamp(),
    updated_at = clock_timestamp()
  returning * into v_cfg;

  return v_cfg;
end;
$$;

create or replace function public.hivra_brain_update_episode_summary(
  p_org_id uuid,
  p_episode_id uuid,
  p_summary_line text,
  p_metadata_patch jsonb default '{}'::jsonb
)
returns public.hivra_brain_episodes
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_clean text := nullif(btrim(coalesce(p_summary_line, '')), '');
  v_row public.hivra_brain_episodes;
begin
  if v_clean is null then
    raise exception 'hivra_brain: summary_line is required' using errcode = 'HN422';
  end if;

  -- Strictly allow updating parent summary nodes (level >= 1) only;
  -- level = 0 raw leaves remain immutable and lossless.
  update public.hivra_brain_episodes
     set summary_line = left(v_clean, 280),
         metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata_patch, '{}'::jsonb)
   where id = p_episode_id
     and org_id = p_org_id
     and level >= 1
  returning * into v_row;

  if v_row.id is null then
    raise exception 'hivra_brain: parent episode node not found' using errcode = 'HN404';
  end if;

  return v_row;
end;
$$;

revoke all on function public.hivra_brain_set_summarizer_config(uuid, text, text, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_set_summarizer_config(uuid, text, text, text, text, boolean, text) to service_role;

revoke all on function public.hivra_brain_update_episode_summary(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.hivra_brain_update_episode_summary(uuid, uuid, text, jsonb) to service_role;
