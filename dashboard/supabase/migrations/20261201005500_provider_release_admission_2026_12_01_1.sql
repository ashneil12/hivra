do $migration$
declare
  predecessor constant text := '(p_identity->''bundle''->>''bundleSha256''=''558f99c2f61d789283c2704a4f10bfcbcc09d3544c5e98000fee60e25d1f2fce'' and p_identity->''bundle''->>''provisionerVersion''=''2026.11.29.5'')';
  candidate constant text := '(p_identity->''bundle''->>''bundleSha256''=''d6fb4109ae9fcf8698045355de61c979caf3eac969a5a801ce47ee6c061a995d'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.01.1'')';
  version_literal constant text := '''2026.12.01.1''';
  signature text;
  anchor text;
  suffix text;
  definition text;
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.11.27.3'',''2026.11.29.5''', ',' || version_literal),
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
