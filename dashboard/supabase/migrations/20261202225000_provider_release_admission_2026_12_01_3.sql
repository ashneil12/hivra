do $migration$
declare
  predecessor constant text := '(p_identity->''bundle''->>''bundleSha256''=''6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.01.2'')';
  candidate constant text := '(p_identity->''bundle''->>''bundleSha256''=''61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.01.3'')';
  version_literal constant text := '''2026.12.01.3''';
  prior_closure_guard constant text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256''=''6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a'' then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
  next_closure_guard constant text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256'' in (''6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a'',''61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595'') then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
  signature text;
  anchor text;
  suffix text;
  definition text;
  updated text;
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.01.1'',''2026.12.01.2''', ',' || version_literal),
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
      if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)'
        and position(next_closure_guard in definition) = 0 then
        raise exception 'Provider release admission candidate mismatch: %', signature;
      end if;
      continue;
    end if;
    updated := replace(definition, anchor, anchor || suffix);
    if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)' then
      if length(updated) - length(replace(updated, prior_closure_guard, '')) <> length(prior_closure_guard) then
        raise exception 'Provider release admission anchor mismatch: %', signature;
      end if;
      updated := replace(updated, prior_closure_guard, next_closure_guard);
    end if;
    execute updated;
  end loop;
end;
$migration$;
