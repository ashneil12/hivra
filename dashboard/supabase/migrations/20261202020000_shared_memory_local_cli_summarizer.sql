-- Add 'local_cli' (user's own Claude Code Haiku / Codex subscription on-box)
-- to summarizer_provider and allow merging semantic concept tags onto level >= 1
-- OptMem parent summary nodes while keeping level = 0 raw leaves immutable.

do $$
declare
  v_con text;
begin
  for v_con in
    select conname
      from pg_constraint
     where conrelid = 'public.hivra_org_brain_config'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%summarizer_provider%'
  loop
    execute format('alter table public.hivra_org_brain_config drop constraint %I', v_con);
  end loop;
end;
$$;

alter table public.hivra_org_brain_config
  add constraint hivra_org_brain_config_summarizer_provider_check
  check (summarizer_provider in ('off', 'local_cli', 'openrouter', 'openai_compatible', 'anthropic'));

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

  if v_provider not in ('off', 'local_cli', 'openrouter', 'openai_compatible', 'anthropic') then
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

drop function if exists public.hivra_brain_update_episode_summary(uuid, uuid, text, jsonb);

create or replace function public.hivra_brain_update_episode_summary(
  p_org_id uuid,
  p_episode_id uuid,
  p_summary_line text,
  p_metadata_patch jsonb default '{}'::jsonb,
  p_tags text[] default null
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

  update public.hivra_brain_episodes
     set summary_line = left(v_clean, 280),
         metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata_patch, '{}'::jsonb),
         tags = case
           when p_tags is not null and coalesce(array_length(p_tags, 1), 0) > 0 then (
             select coalesce(array_agg(distinct t), '{}')
               from unnest(coalesce(tags, '{}') || p_tags) t
              where nullif(btrim(t), '') is not null
           )
           else tags
         end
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

revoke all on function public.hivra_brain_update_episode_summary(uuid, uuid, text, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.hivra_brain_update_episode_summary(uuid, uuid, text, jsonb, text[]) to service_role;
