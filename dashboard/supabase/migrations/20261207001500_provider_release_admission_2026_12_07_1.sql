do $migration$
declare
  signature text;
  definition text;
  updated text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.03.2'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''84d1c322f151200bb3c83ab5f3fc44cc41f9cbf1f1056cdc5fb8305406552588'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.07.1'')';
  prior_closure_tail text := '''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'',''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'')';
  next_closure_tail text := '''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'',''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'',''84d1c322f151200bb3c83ab5f3fc44cc41f9cbf1f1056cdc5fb8305406552588'')';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.03.2''', ',''2026.12.07.1'''),
    ('public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal),
    ('public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal)
  ) as patches(signature, anchor, suffix)
  loop
    definition := pg_get_functiondef(signature::regprocedure);
    if position(anchor || suffix in definition) > 0 then
      if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)'
        and position(next_closure_tail in definition) = 0 then
        raise exception 'Provider release admission candidate mismatch: %', signature;
      end if;
      continue;
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'Provider release admission anchor mismatch: %', signature;
    end if;
    updated := replace(definition, anchor, anchor || suffix);
    if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)' then
      if (length(updated) - length(replace(updated, prior_closure_tail, ''))) / length(prior_closure_tail) <> 1 then
        raise exception 'Provider release admission anchor mismatch: %', signature;
      end if;
      updated := replace(updated, prior_closure_tail, next_closure_tail);
    end if;
    execute updated;
  end loop;
end;
$migration$;
