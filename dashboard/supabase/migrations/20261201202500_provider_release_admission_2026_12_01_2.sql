do $migration$
declare
  signature text;
  definition text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''534f64565b3acc920aad32ff3f724a55bfbfddf47ba30127ce969a10699682e9'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.01.1'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''2bbbdf2fcf5cd053c7087a6c482b475953d78eef943ba10322b1f1d6fae5e6ab'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.01.2'')';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.01.1''', ',''2026.12.01.2'''),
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
