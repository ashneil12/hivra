do $migration$
declare
  signature text;
  definition text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''e04615247144a53c11d22c2eca484ed69fbe5b8c636d59f527c8c8660d205879'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.29.1'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''03e5dafec33febccf7578fab0026918f8ddd6e72d901cb31711a141df3da2f5b'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.29.2'')';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.11.29.1''', ',''2026.11.29.2'''),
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
