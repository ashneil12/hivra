do $migration$
declare
  signature text;
  definition text;
  updated text;
  anchor text;
  suffix text;
  prior_seal text := '(p_identity->''bundle''->>''bundleSha256''=''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.03.1'')';
  next_seal text := '(p_identity->''bundle''->>''bundleSha256''=''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'' and p_identity->''bundle''->>''provisionerVersion''=''2026.12.03.2'')';
  prior_closure_guard text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256'' in (''ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344'',''b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab'',''146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008'',''9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676'',''be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6'',''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'') then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
  next_closure_guard text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256'' in (''ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344'',''b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab'',''146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008'',''9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676'',''be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6'',''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'',''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'') then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
  main_prior_closure_guard text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256'' in (''6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a'',''61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595'',''ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344'',''b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab'',''146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008'',''9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676'',''be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6'',''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'') then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
  main_next_closure_guard text := 'and p_identity->''nativeCleanup''->>''closureSha256''=case when p_identity->''bundle''->>''bundleSha256'' in (''6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a'',''61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595'',''ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344'',''b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab'',''146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008'',''9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676'',''be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6'',''d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe'',''3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9'') then ''225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'' else ''ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'' end';
begin
  for signature, anchor, suffix in select * from (values
    ('public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)',
     '''2026.12.03.1''', ',''2026.12.03.2'''),
    ('public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal),
    ('public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)', prior_seal, ' or ' || next_seal)
  ) as patches(signature, anchor, suffix)
  loop
    definition := pg_get_functiondef(signature::regprocedure);
    if position(anchor || suffix in definition) > 0 then
      if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)'
        and position(next_closure_guard in definition) = 0
        and position(main_next_closure_guard in definition) = 0 then
        raise exception 'Provider release admission candidate mismatch: %', signature;
      end if;
      continue;
    end if;
    if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
      raise exception 'Provider release admission anchor mismatch: %', signature;
    end if;
    updated := replace(definition, anchor, anchor || suffix);
    if signature = 'public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)' then
      if (length(updated) - length(replace(updated, prior_closure_guard, ''))) / length(prior_closure_guard) = 1 then
        updated := replace(updated, prior_closure_guard, next_closure_guard);
      elsif (length(updated) - length(replace(updated, main_prior_closure_guard, ''))) / length(main_prior_closure_guard) = 1 then
        updated := replace(updated, main_prior_closure_guard, main_next_closure_guard);
      else
        raise exception 'Provider release admission anchor mismatch: %', signature;
      end if;
    end if;
    execute updated;
  end loop;
end;
$migration$;
