do $migration$
declare
  signature text;
  definition text;
  updated text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''d25e5d793b5d4e58b08eabfbcd550c629ca6a999e9e162e8b65cef43d57972f7'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.29.2'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''0ebba7d3f4c515ab9fb889df7dca04d53f197fa59d4e36e6de211446a86bde7f'' and p_identity->''bundle''->>''provisionerVersion''=''2027.01.02.1'')';
  prior_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''d25e5d793b5d4e58b08eabfbcd550c629ca6a999e9e162e8b65cef43d57972f7'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
  next_closure_then text := 'when p_identity->''bundle''->>''bundleSha256''=''d25e5d793b5d4e58b08eabfbcd550c629ca6a999e9e162e8b65cef43d57972f7'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91'' when p_identity->''bundle''->>''bundleSha256''=''0ebba7d3f4c515ab9fb889df7dca04d53f197fa59d4e36e6de211446a86bde7f'' then ''de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91''';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.29.2''', ',''2027.01.02.1'''),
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
