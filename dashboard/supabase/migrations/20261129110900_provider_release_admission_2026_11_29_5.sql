do $migration$
declare
  predecessor constant text := '(p_identity->''bundle''->>''bundleSha256''=''db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.27.3'')';
  candidate constant text := '(p_identity->''bundle''->>''bundleSha256''=''558f99c2f61d789283c2704a4f10bfcbcc09d3544c5e98000fee60e25d1f2fce'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.29.5'')';
  version_literal constant text := '''2026.11.29.5''';
  signature text;
  anchor text;
  suffix text;
  definition text;
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.11.27.2'',''2026.11.27.3''', ',' || version_literal),
    ('public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)', predecessor, ' or ' || candidate),
    ('public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)', predecessor, ' or ' || candidate)
  ) as patches(signature, anchor, suffix)
  loop
    definition := pg_get_functiondef(signature::regprocedure);
    if length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
      raise exception 'Provider release admission anchor mismatch: %', signature;
    end if;
    if position(version_literal in definition) > 0 then
      if position(anchor || suffix in definition) = 0
        or length(definition) - length(replace(definition, version_literal, '')) <> length(version_literal) then
        raise exception 'Provider release admission candidate mismatch: %', signature;
      end if;
      continue;
    end if;
    execute replace(definition, anchor, anchor || suffix);
  end loop;
end;
$migration$;
