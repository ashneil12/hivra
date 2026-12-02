-- First-run browser operator setup for standalone self-hosted installations.
-- Adds installation-local credential columns to the existing single-row
-- self_host_operator_settings table and provides an atomic first-claim RPC
-- callable only by service_role.

alter table public.self_host_operator_settings
  add column if not exists email text,
  add column if not exists display_name text,
  add column if not exists password_hash text,
  add column if not exists setup_completed_at timestamptz;

create or replace function public.claim_self_host_operator(
  p_email text,
  p_display_name text,
  p_password_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := btrim(coalesce(p_display_name, ''));
  v_hash text := btrim(coalesce(p_password_hash, ''));
  v_rows integer := 0;
begin
  if v_email = '' or length(v_email) > 254 or position('@' in v_email) < 2 then
    raise exception 'Invalid operator email.';
  end if;

  if v_name = '' or length(v_name) > 80 then
    raise exception 'Invalid operator display name.';
  end if;

  if v_hash = '' or left(v_hash, 7) <> 'scrypt$' then
    raise exception 'Invalid operator password hash.';
  end if;

  insert into public.self_host_operator_settings (
    operator_id,
    email,
    display_name,
    password_hash,
    setup_completed_at,
    updated_at
  )
  values (
    'hivra-local-operator',
    v_email,
    v_name,
    v_hash,
    now(),
    now()
  )
  on conflict (operator_id) do update
    set email = excluded.email,
        display_name = excluded.display_name,
        password_hash = excluded.password_hash,
        setup_completed_at = excluded.setup_completed_at,
        updated_at = now()
  where public.self_host_operator_settings.password_hash is null;

  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

revoke all on function public.claim_self_host_operator(text, text, text) from public, anon, authenticated;
grant execute on function public.claim_self_host_operator(text, text, text) to service_role;

comment on function public.claim_self_host_operator(text, text, text) is
  'Atomically initializes the single self-host operator credentials on first run. Succeeds only when no password_hash is stored yet. service_role only.';
