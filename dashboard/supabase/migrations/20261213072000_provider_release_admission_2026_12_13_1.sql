do $migration$
declare
  signature text;
  definition text;
  updated text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''3238295a60fe8aba1f3f84109e7ed36a8ab1ff9761c97dfdc8ba0ef15bc2ca46'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.12.1'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''459273afe0874c76ca4c6030e167b5aaf66a6df1d59c5b132abe323fef794ea6'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.13.1'')';
  prior_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''3238295a60fe8aba1f3f84109e7ed36a8ab1ff9761c97dfdc8ba0ef15bc2ca46'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
  next_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''3238295a60fe8aba1f3f84109e7ed36a8ab1ff9761c97dfdc8ba0ef15bc2ca46'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91'' when p_identity->''bundle''->>''bundleSha256''=''459273afe0874c76ca4c6030e167b5aaf66a6df1d59c5b132abe323fef794ea6'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.12.1''', ',''2026.12.13.1'''),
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
