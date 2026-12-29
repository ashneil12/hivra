do $migration$
declare
  signature text;
  definition text;
  updated text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''f30225bf76749447c3070669f31480875c30b4a29944690db440d4fbaa5abf95'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.17.2'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''5e7d7618d3569f3c26cf7ec0ba9f0b395ff795fce1040e3885048b8ecd65dedc'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.29.1'')';
  prior_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''f30225bf76749447c3070669f31480875c30b4a29944690db440d4fbaa5abf95'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
  next_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''f30225bf76749447c3070669f31480875c30b4a29944690db440d4fbaa5abf95'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91'' when p_identity->''bundle''->>''bundleSha256''=''5e7d7618d3569f3c26cf7ec0ba9f0b395ff795fce1040e3885048b8ecd65dedc'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.17.2''', ',''2026.12.29.1'''),
    ('public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal),
    ('public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal)
  ) as patches(signature, anchor, suffix)
  loop
    definition := pg_get_functiondef(signature::regprocedure);
    if position(anchor || suffix in definition) > 0 then
      if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)'
        and position(next_closure_then in definition) = 0 then
        raise exception 'Provider release admission candidate mismatch: %', signature;
      end if;
      continue;
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'Provider release admission anchor mismatch: %', signature;
    end if;
    updated := replace(definition, anchor, anchor || suffix);
    if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)' then
      if (length(updated) - length(replace(updated, prior_closure_then, ''))) / length(prior_closure_then) <> 1 then
        raise exception 'Provider release admission anchor mismatch: %', signature;
      end if;
      updated := replace(updated, prior_closure_then, next_closure_then);
    end if;
    execute updated;
  end loop;
end;
$migration$;
