-- Bounded CPU overcommit policy & admission receipt support for gVisor sandboxes.
--
-- Keeps RAM strictly 1:1 (memoryOvercommitRatio = 1) and per-sandbox limits as
-- hard cgroup ceilings (reservationEqualsMaximum = true), while permitting
-- explicit bounded host CPU overcommit (cpuOvercommitRatio in [1, 4], 0.25 step)
-- in target capabilities and admission receipts.
--
-- Patches live gVisor RPC definitions in place so both open-source core (hivra)
-- and downstream managed-preset / warm-pool overrides (hivra-cloud) remain intact.

create or replace function public.is_valid_gvisor_cpu_overcommit_ratio(p_value jsonb)
returns boolean language sql immutable strict set search_path = pg_catalog, pg_temp as $$
  select case
    when jsonb_typeof(p_value) = 'number' then
      (p_value #>> '{}')::numeric >= 1
      and (p_value #>> '{}')::numeric <= 4
      and (p_value #>> '{}')::numeric * 4 = trunc((p_value #>> '{}')::numeric * 4)
    else false
  end;
$$;
revoke all on function public.is_valid_gvisor_cpu_overcommit_ratio(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.is_valid_gvisor_cpu_overcommit_ratio(jsonb) to service_role;

do $migration$
declare
  definition text;
  anchor text;
  addition text;
  signature text;
begin
  -- 1. Validate optional resourcePolicy.cpuOvercommitRatio and memoryOvercommitRatio on target preflight.
  --    Uses JSONB equality against '1'::jsonb (no numeric cast hazard on non-numeric values).
  signature := 'public.commit_hivra_gvisor_target_preflight(text,uuid,bigint,timestamptz,uuid,jsonb)';
  definition := pg_get_functiondef(signature::regprocedure);
  anchor := '    or p_target->''capabilities''->''resourcePolicy''->>''aggregateAdmission''<>''serialized-host-headroom-v1''';
  addition := anchor || E'\n'
    || '    or ((p_target->''capabilities''->''resourcePolicy'') ? ''cpuOvercommitRatio''' || E'\n'
    || '      and not public.is_valid_gvisor_cpu_overcommit_ratio(p_target->''capabilities''->''resourcePolicy''->''cpuOvercommitRatio''))' || E'\n'
    || '    or ((p_target->''capabilities''->''resourcePolicy'') ? ''memoryOvercommitRatio''' || E'\n'
    || '      and (p_target->''capabilities''->''resourcePolicy''->''memoryOvercommitRatio'') is distinct from ''1''::jsonb)';
  if position('is_valid_gvisor_cpu_overcommit_ratio' in definition) = 0 then
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'gVisor preflight overcommit anchor mismatch';
    end if;
    execute replace(definition, anchor, addition);
  end if;

  -- 2. Validate optional resourcePolicy.cpuOvercommitRatio and memoryOvercommitRatio on managed target lock.
  signature := 'public.lock_hivra_managed_gvisor_evidence(text,uuid,uuid,bigint,text,text,boolean)';
  definition := pg_get_functiondef(signature::regprocedure);
  anchor := '      and t.capabilities#>>''{adapter,sha256}''=p_adapter_sha and t.capabilities#>>''{runtime,sha256}''=p_runtime_sha';
  addition := anchor || E'\n'
    || '      and (not ((t.capabilities->''resourcePolicy'') ? ''cpuOvercommitRatio'')' || E'\n'
    || '        or public.is_valid_gvisor_cpu_overcommit_ratio(t.capabilities->''resourcePolicy''->''cpuOvercommitRatio''))' || E'\n'
    || '      and (not ((t.capabilities->''resourcePolicy'') ? ''memoryOvercommitRatio'')' || E'\n'
    || '        or (t.capabilities->''resourcePolicy''->''memoryOvercommitRatio'')=''1''::jsonb)';
  if position('is_valid_gvisor_cpu_overcommit_ratio' in definition) = 0 then
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'gVisor lock evidence overcommit anchor mismatch';
    end if;
    execute replace(definition, anchor, addition);
  end if;

  -- 3. Validate optional cpuOvercommitRatio on managed Create ready receipt, and
  --    keep idempotent replay compatible when a status observation omits cpuOvercommitRatio.
  signature := 'public.complete_hivra_managed_gvisor_ready(text,uuid,uuid,uuid,jsonb)';
  definition := pg_get_functiondef(signature::regprocedure);
  if position('is_valid_gvisor_cpu_overcommit_ratio' in definition) = 0 then
    anchor := '''reservationEqualsMaximum'',true)';
    if position(anchor in definition) > 0 then
      addition := anchor || E'\n'
        || '    and jsonb_typeof(p_receipt)=''object''' || E'\n'
        || '    and (not (p_receipt ? ''cpuOvercommitRatio'') or public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio''))';
    else
      anchor := '''reservationEqualsMaximum'', true)';
      addition := anchor || E'\n'
        || '    and jsonb_typeof(p_receipt) = ''object''' || E'\n'
        || '    and (not (p_receipt ? ''cpuOvercommitRatio'') or public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio''))';
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'gVisor ready receipt overcommit anchor mismatch';
    end if;
    definition := replace(definition, anchor, addition);

    if position('array[''bootMs'', ''warmPoolHit'']' in definition) > 0 then
      anchor := 'return coalesce((binding.running_receipt - array[''bootMs'', ''warmPoolHit'']) = (p_receipt - array[''bootMs'', ''warmPoolHit'']), false);';
      addition := 'return coalesce((binding.running_receipt - array[''bootMs'', ''warmPoolHit'', ''cpuOvercommitRatio'']) = (p_receipt - array[''bootMs'', ''warmPoolHit'', ''cpuOvercommitRatio'']), false);';
    else
      anchor := 'if agent.status=''running'' then return coalesce(binding.running_receipt=p_receipt,false); end if;';
      addition := 'if agent.status=''running'' then return coalesce((binding.running_receipt - ''cpuOvercommitRatio'')=(p_receipt - ''cpuOvercommitRatio''),false); end if;';
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'gVisor ready idempotent replay anchor mismatch';
    end if;
    execute replace(definition, anchor, addition);
  end if;

  -- 4. Allow bounded cpuOvercommitRatio on admission lifecycle receipts (Start)
  --    while ignoring host policy changes between Create, Stop, and Start, and
  --    guarding against non-object JSONB scalars.
  signature := 'public.complete_hivra_managed_gvisor_lifecycle(text,uuid,uuid,text,jsonb)';
  definition := pg_get_functiondef(signature::regprocedure);
  if position('is_valid_gvisor_cpu_overcommit_ratio' in definition) = 0 then
    if position('array[''bootMs'', ''warmPoolHit'']' in definition) > 0 then
      anchor := '(binding.running_receipt - array[''bootMs'', ''warmPoolHit'']) || jsonb_build_object(''state'', observed)';
      addition := '(binding.running_receipt - array[''bootMs'', ''warmPoolHit'', ''cpuOvercommitRatio'']) || jsonb_build_object(''state'', observed)';
      if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
        raise exception 'gVisor lifecycle (presets) running_receipt anchor mismatch';
      end if;
      definition := replace(definition, anchor, addition);
      anchor := 'if (p_receipt = expected_receipt) is not true then return null; end if;';
      addition := 'if jsonb_typeof(p_receipt) is distinct from ''object'' then return null; end if;' || E'\n'
        || '  if (observed = ''absent'' and (p_receipt ? ''cpuOvercommitRatio''))'
        || ' or ((p_receipt ? ''cpuOvercommitRatio'') and not public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio''))'
        || ' or ((p_receipt - ''cpuOvercommitRatio'') = expected_receipt) is not true then return null; end if;';
      if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
        raise exception 'gVisor lifecycle (presets) comparison anchor mismatch';
      end if;
      execute replace(definition, anchor, addition);
    else
      anchor := 'if (p_receipt=case when observed=''absent'' then';
      addition := 'if jsonb_typeof(p_receipt) is distinct from ''object'' then return null; end if;' || E'\n'
        || '  if ((observed=''absent'' and (p_receipt ? ''cpuOvercommitRatio''))'
        || ' or ((p_receipt ? ''cpuOvercommitRatio'') and not public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio'')))'
        || ' then return null; end if;' || E'\n'
        || '  if ((case when observed=''absent'' then p_receipt else p_receipt - ''cpuOvercommitRatio'' end)=case when observed=''absent'' then';
      if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
        raise exception 'gVisor lifecycle comparison anchor mismatch';
      end if;
      execute replace(definition, anchor, addition);
    end if;
  end if;

  -- 5. Allow bounded cpuOvercommitRatio on managed Start refusal settlement and
  --    guard against non-object JSONB scalars.
  signature := 'public.reject_hivra_managed_gvisor_start(text,uuid,uuid,jsonb)';
  definition := pg_get_functiondef(signature::regprocedure);
  if position('is_valid_gvisor_cpu_overcommit_ratio' in definition) = 0 then
    if position('array[''bootMs'', ''warmPoolHit'']' in definition) > 0 then
      anchor := 'if (agent.status = ''stopped'' and binding.active_target_id = binding.target_id';
      addition := 'if jsonb_typeof(p_receipt) is distinct from ''object'' then return false; end if;' || E'\n'
        || '  ' || anchor;
      if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
        raise exception 'gVisor reject start (presets) guard anchor mismatch';
      end if;
      definition := replace(definition, anchor, addition);
      anchor := 'and p_receipt = ((binding.running_receipt - array[''bootMs'', ''warmPoolHit'']) || ''{"state":"stopped"}''::jsonb)) is not true';
      addition := 'and (not (p_receipt ? ''cpuOvercommitRatio'') or public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio''))' || E'\n'
        || '      and (p_receipt - ''cpuOvercommitRatio'') = ((binding.running_receipt - array[''bootMs'', ''warmPoolHit'', ''cpuOvercommitRatio'']) || ''{"state":"stopped"}''::jsonb)) is not true';
    else
      anchor := 'if (agent.status=''stopped'' and binding.active_target_id=binding.target_id';
      addition := 'if jsonb_typeof(p_receipt) is distinct from ''object'' then return false; end if;' || E'\n'
        || '  ' || anchor;
      if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
        raise exception 'gVisor reject start guard anchor mismatch';
      end if;
      definition := replace(definition, anchor, addition);
      anchor := 'and p_receipt=(binding.running_receipt || ''{"state":"stopped"}''::jsonb)) is not true';
      addition := 'and (not (p_receipt ? ''cpuOvercommitRatio'') or public.is_valid_gvisor_cpu_overcommit_ratio(p_receipt->''cpuOvercommitRatio''))' || E'\n'
        || '      and (p_receipt - ''cpuOvercommitRatio'')=((binding.running_receipt - ''cpuOvercommitRatio'') || ''{"state":"stopped"}''::jsonb)) is not true';
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'gVisor reject start anchor mismatch';
    end if;
    execute replace(definition, anchor, addition);
  end if;
end;
$migration$;
