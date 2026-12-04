do $migration$
declare
  signature text;
  definition text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''63cfa6ad17a8986571c256585bd78f0ea3419247178e4f14938b94bf0b227bc6'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.29.3'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''050f78ad14e0cc968df7f1d2b57dc0e8a593e3e8659c014436e7622f55a63ac0'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.30.1'')';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.11.29.3''', ',''2026.11.30.1'''),
    ('public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal),
    ('public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal)
  ) as patches(signature, anchor, suffix)
  loop
    definition := pg_get_functiondef(signature::regprocedure);
    if position(anchor || suffix in definition) > 0 then continue; end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'Provider release admission anchor mismatch: %', signature;
    end if;
    execute replace(definition, anchor, anchor || suffix);
  end loop;
end;
$migration$;
