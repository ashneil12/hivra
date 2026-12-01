-- Command holder tier ($3,000+ hold, 16 vCPU / 32 GB) and predictable
-- 128 GB per-box holder seat release inventory (Pro 5, Power 5, Command 2).
--
-- Service-role only: RLS enabled with no client policies.

do $$
declare
  v_constraint text;
begin
  if to_regclass('public.holder_admissions') is not null then
    select conname
      into v_constraint
      from pg_constraint
     where conrelid = 'public.holder_admissions'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%tier%'
       and pg_get_constraintdef(oid) like '%pro%'
       and pg_get_constraintdef(oid) like '%power%'
     limit 1;

    if v_constraint is not null then
      execute format('alter table public.holder_admissions drop constraint %I', v_constraint);
    end if;

    alter table public.holder_admissions
      add constraint holder_admissions_tier_check
      check (tier in ('pro', 'power', 'command'));
  end if;
end $$;

create or replace function public.holder_admission_tier_resources(p_tier text)
returns table(cpu numeric, ram_mb integer)
language sql immutable strict
as $$
  select case p_tier
           when 'command' then 16::numeric
           when 'power' then 4::numeric
           else 2::numeric
         end,
         case p_tier
           when 'command' then 32768
           when 'power' then 8192
           else 4096
         end;
$$;

create table if not exists public.holder_box_inventory (
  host_id text primary key,
  ram_gb integer not null default 128 check (ram_gb > 0),
  pro_seats integer not null default 5 check (pro_seats >= 0),
  power_seats integer not null default 5 check (power_seats >= 0),
  command_seats integer not null default 2 check (command_seats >= 0),
  active boolean not null default true,
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.holder_box_inventory enable row level security;

comment on table public.holder_box_inventory is
  'Service-only per-box holder seat release inventory. Each fresh 128 GB box predictably adds 5 Pro, 5 Power, and 2 Command holder seats.';

create or replace function public.holder_tier_seat_summary()
returns table(
  tier text,
  total_seats integer,
  admitted_seats integer,
  waitlisted_seats integer,
  open_seats integer
)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  with caps as (
    select 'pro'::text as tier, coalesce(sum(pro_seats), 0)::int as total_seats
      from public.holder_box_inventory where active
    union all
    select 'power'::text as tier, coalesce(sum(power_seats), 0)::int as total_seats
      from public.holder_box_inventory where active
    union all
    select 'command'::text as tier, coalesce(sum(command_seats), 0)::int as total_seats
      from public.holder_box_inventory where active
  ),
  counts as (
    select a.tier,
           count(*) filter (where a.state = 'admitted')::int as admitted_seats,
           count(*) filter (where a.state = 'waitlisted')::int as waitlisted_seats
      from public.holder_admissions a
     group by a.tier
  )
  select caps.tier,
         caps.total_seats,
         coalesce(counts.admitted_seats, 0) as admitted_seats,
         coalesce(counts.waitlisted_seats, 0) as waitlisted_seats,
         greatest(caps.total_seats - coalesce(counts.admitted_seats, 0), 0) as open_seats
    from caps
    left join counts on counts.tier = caps.tier
   order by case caps.tier when 'pro' then 1 when 'power' then 2 else 3 end;
$$;

revoke all on function public.holder_tier_seat_summary() from public, anon, authenticated;
grant execute on function public.holder_tier_seat_summary() to service_role;
