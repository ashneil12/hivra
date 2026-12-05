-- Union of production and canary provider release admissions through 2026.12.03.2
-- Preserves all active production host seals alongside all canary release seals.

create or replace function public.hivra_provider_desktop_identity_valid(
  p_identity jsonb,
  p_agent_id uuid,
  p_operation_id uuid
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $function$
  select (
    jsonb_typeof(p_identity) = 'object'
    and p_identity - array['version','agentId','operationId','bundle','desktopCleanup'] = '{}'::jsonb
    and p_identity->'version' = '3'::jsonb
    and p_identity->>'agentId' = p_agent_id::text
    and p_identity->>'operationId' = p_operation_id::text
    and jsonb_typeof(p_identity->'bundle') = 'object'
    and (p_identity->'bundle') - array['version','state','scopeSha256','bundleSha256','provisionerVersion'] = '{}'::jsonb
    and p_identity->'bundle'->'version' = '1'::jsonb
    and p_identity->'bundle'->>'state' = 'bundle_installed'
    and jsonb_typeof(p_identity->'bundle'->'scopeSha256') = 'string'
    and p_identity->'bundle'->>'scopeSha256' ~ '^[0-9a-f]{64}$'
    and (
      (p_identity->'bundle'->>'bundleSha256'='1226dfc97e54f745b84b934e89246adc4453f85b3bdad1e14fc892d9ff5d1da4' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.6')
      or       (p_identity->'bundle'->>'bundleSha256'='d3631ea66b7d74084e1f29e7795f2459e6e215c4f97a6e231ccf480f3cb9ba9b' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.7')
      or       (p_identity->'bundle'->>'bundleSha256'='007b9fcf9b667da3264875682d0d72feabff5729b4d7adcc168f6a2dbbcdc545' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.8')
      or       (p_identity->'bundle'->>'bundleSha256'='89b5e64591d3cff0f2a4f28460ee9075221946ed37694ec5eb566c5a40af4127' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.9')
      or       (p_identity->'bundle'->>'bundleSha256'='c48b6f0df47743e4fd4978b3a886e1fb68ee5cc163d51781cd8c7a4a539b7860' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.10')
      or       (p_identity->'bundle'->>'bundleSha256'='61ab17bececd79e77464acc2653bb549d811628544a36942302b597473d2900c' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.1')
      or       (p_identity->'bundle'->>'bundleSha256'='9ace71d709cb9aabd27f188c3a6f6ca98fe906d619f156a1b47928fa22c54aee' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.2')
      or       (p_identity->'bundle'->>'bundleSha256'='5ea99797e6a1f7b105d1af07c191585c386df5590bd65a3389f045a41466dbef' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.3')
      or       (p_identity->'bundle'->>'bundleSha256'='a832ddf64c1d7f35bf80f2886d00579580befd03d8c025e9f638cc5fff1761db' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.4')
      or       (p_identity->'bundle'->>'bundleSha256'='73ba80eb4007cdba90046637af0efc4712b395532a3fe890cc6a2bbb6dc322cb' and p_identity->'bundle'->>'provisionerVersion'='2026.09.07.1')
      or       (p_identity->'bundle'->>'bundleSha256'='734f446f832cce01d9218c2500ab7fd294148076711c1fd104b46fe2e28eb72e' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.1')
      or       (p_identity->'bundle'->>'bundleSha256'='1660674e4927585463122666f3471de1ce7e6bc391f476c83f2fb96548f9672e' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9f7d173d1912dc3001770ecbb5fc31b601660b331591b0526311f666057318f9' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.3')
      or       (p_identity->'bundle'->>'bundleSha256'='8c78992766b7f6f5aa499556342e3ff4e340bd5f8718850b488b4ce09e8dcf49' and p_identity->'bundle'->>'provisionerVersion'='2026.09.15.1')
      or       (p_identity->'bundle'->>'bundleSha256'='17f367fbffbda1212fd61e4aab5e45f0646528de388b0667d0e4dc33c011711f' and p_identity->'bundle'->>'provisionerVersion'='2026.09.15.2')
      or       (p_identity->'bundle'->>'bundleSha256'='ff60ff578397dbb49f3405762b4733adc0187b9912e8340671678351295a1469' and p_identity->'bundle'->>'provisionerVersion'='2026.09.21.1')
      or       (p_identity->'bundle'->>'bundleSha256'='bff286ca0eb95e56f27ff1c8f5ee26e0f759032f892d46a1106c57296e4e4850' and p_identity->'bundle'->>'provisionerVersion'='2026.09.22.1')
      or       (p_identity->'bundle'->>'bundleSha256'='1569888d0f18186e8291c9752a3b2823028afb044c8596e129924ce05dfc147a' and p_identity->'bundle'->>'provisionerVersion'='2026.09.22.2')
      or       (p_identity->'bundle'->>'bundleSha256'='23214684196ddc161e76df3b49501c2239c4843e751497b332d81088802e5e04' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.1')
      or       (p_identity->'bundle'->>'bundleSha256'='bd19950142f7c8e76f615b2ed1de075f76372a3b49bedd5291fa2242c540ce73' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.3')
      or       (p_identity->'bundle'->>'bundleSha256'='3bc4df89f60582b8f9505e3ab9ee6b5a4a751a2633b2d709a1f4b12549fd3b49' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.4')
      or       (p_identity->'bundle'->>'bundleSha256'='bbebf7e4d12adbb75069b86f6eb9681d173066437d2b29ce49cff1250159a3d3' and p_identity->'bundle'->>'provisionerVersion'='2026.10.07.1')
      or       (p_identity->'bundle'->>'bundleSha256'='a2fc56f1a4cf4a1d66f17654c441b70c27cc18960c3e48c570b7032976cdde2e' and p_identity->'bundle'->>'provisionerVersion'='2026.10.20.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e89fbe1b10c5ed4c365a0d300b79c4b8f836a6c4811e7eb8b579defb0cd67f42' and p_identity->'bundle'->>'provisionerVersion'='2026.10.20.2')
      or       (p_identity->'bundle'->>'bundleSha256'='7d2d002b3e312c953930a6c18a5dc4c03632d6b55d4877d944d8c52084050b86' and p_identity->'bundle'->>'provisionerVersion'='2026.11.03.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e57d625db5e9f9b79d99f8a245a7f743ece2f7f1359d1a0a667a0d2918044c84' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.1')
      or       (p_identity->'bundle'->>'bundleSha256'='0236e50ffda2ef8f88c1334a6088f8e673c751263dc6184ab70ba37c9365b827' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.2')
      or       (p_identity->'bundle'->>'bundleSha256'='37a30a87d5ed9ff618242d741daecd389ca32ab34716eeb7936849f686e9f87e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.3')
      or       (p_identity->'bundle'->>'bundleSha256'='83662174a473651d09b535b4deeca3e8342d6294eaa7efa17d18b3592ccc283e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.4')
      or       (p_identity->'bundle'->>'bundleSha256'='152d4137a9f509b4461dd444c43dff214dab3cdf6fc2c6affcf699c77588f993' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.5')
      or       (p_identity->'bundle'->>'bundleSha256'='977de3d5d95252312cd75847d9b7762aa25b738153c12b09f5797fc8a35c9bb7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.1')
      or       (p_identity->'bundle'->>'bundleSha256'='21d6f9aaed7820ef3c80c5fecc2c237ebe9fdc63bcd7b819dae0b341de81a15f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.2')
      or       (p_identity->'bundle'->>'bundleSha256'='b0a1ff631ab30fdda0c4ec5016a8c7d22888064134a82ae88594679c107b78e8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.3')
      or       (p_identity->'bundle'->>'bundleSha256'='f5e0c408e47f9c1950da3e228bf4234be877ab613de966bfea7540da35daee45' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.4')
      or       (p_identity->'bundle'->>'bundleSha256'='e4c439b7e1590de448c204232543a1a9e2b0ca695efd652d79f934e38e97c5cf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.5')
      or       (p_identity->'bundle'->>'bundleSha256'='f2148144fee2ab681d36c584d882198c8bded295c3f6375780919e113ad0ef86' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.6')
      or       (p_identity->'bundle'->>'bundleSha256'='880754711e2f8bd3d57eaa11b8dc1be47780de107214f610d2fbbe261d32eb0e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.7')
      or       (p_identity->'bundle'->>'bundleSha256'='d79a91eccf3d7aacc65efe2fdbe55e00f564caabc24f0ff4c0a5a324985d8e1c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.1')
      or       (p_identity->'bundle'->>'bundleSha256'='b42e5c39bbc4f7ce155816e8db4944a951a8040b1c4b80238df00ff575cd6737' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.2')
      or       (p_identity->'bundle'->>'bundleSha256'='12ea5f0465a901a5b27a6b780fa3f497bf26006346209f7a7028d2b413d1e1a9' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.3')
      or       (p_identity->'bundle'->>'bundleSha256'='65e603d9fa6930b1625be3bc89396286fa511f00df539eb99bc1a51554ffbba9' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.4')
      or       (p_identity->'bundle'->>'bundleSha256'='2732136b7f6a94d42356c295f5414c90127e35d0608ee8bc2f74c2e3f4188f71' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.5')
      or       (p_identity->'bundle'->>'bundleSha256'='19696e4692b2139538a76b2f2fbc5b78b15e83a8fa11cb271299183f9e9ca25d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.1')
      or       (p_identity->'bundle'->>'bundleSha256'='c89d66209b3f2019a1f0fab017b8e8631c2e6426ec1bd66c22ada361ea8bc72b' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.2')
      or       (p_identity->'bundle'->>'bundleSha256'='f0e86fbe69ab3a44378010da7058df2bcdfe4375ad49cd7921325c2602c7b6c3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.3')
      or       (p_identity->'bundle'->>'bundleSha256'='b5266ae6dc98bef2f4134be25ac540703d3a8e641e8129ddd02caaaa747e3716' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.4')
      or       (p_identity->'bundle'->>'bundleSha256'='c7c400fdd3009867c86ed21610c765f077b03e038f1ddcbec75966304ac5bd9f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.5')
      or       (p_identity->'bundle'->>'bundleSha256'='e402a4a3b2359852034c43354eac986014db92f354f204ea13728edcbf073f25' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.6')
      or       (p_identity->'bundle'->>'bundleSha256'='03f424cd434b5142c8f482c67ad5b2a61787a5404a2cb8ec6a2ecd4fec72fd04' and p_identity->'bundle'->>'provisionerVersion'='2026.11.14.1')
      or       (p_identity->'bundle'->>'bundleSha256'='4729a8faca0ab45d854ad48423ee6d87bfb94e818ce27599817998fdf2ababd8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.1')
      or       (p_identity->'bundle'->>'bundleSha256'='49a8f66e3fca1577e7932a2338de16e9c04d77bc9eb130ae81ccb7ac3a692cef' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.2')
      or       (p_identity->'bundle'->>'bundleSha256'='a96d8c478acb7d8a2d97cc86e23515a7968cdf0e298307ca200b6d8512a0f5d8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.3')
      or       (p_identity->'bundle'->>'bundleSha256'='763ce9f86132cd5051819f3a4fe35cfd296ec2551f68000818a85ad980f22c58' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.5')
      or       (p_identity->'bundle'->>'bundleSha256'='3063e0f8e3f0fbd3d256d9b6ae635bf02d129c049c99849ae376e03082896973' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.6')
      or       (p_identity->'bundle'->>'bundleSha256'='28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.7')
      or       (p_identity->'bundle'->>'bundleSha256'='992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.1')
      or       (p_identity->'bundle'->>'bundleSha256'='9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.2')
      or       (p_identity->'bundle'->>'bundleSha256'='1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.3')
      or       (p_identity->'bundle'->>'bundleSha256'='001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.4')
      or       (p_identity->'bundle'->>'bundleSha256'='8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.5')
      or       (p_identity->'bundle'->>'bundleSha256'='32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.6')
      or       (p_identity->'bundle'->>'bundleSha256'='2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.7')
      or       (p_identity->'bundle'->>'bundleSha256'='35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.8')
      or       (p_identity->'bundle'->>'bundleSha256'='1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.9')
      or       (p_identity->'bundle'->>'bundleSha256'='18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.1')
      or       (p_identity->'bundle'->>'bundleSha256'='fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.2')
      or       (p_identity->'bundle'->>'bundleSha256'='87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.3')
      or       (p_identity->'bundle'->>'bundleSha256'='4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.4')
      or       (p_identity->'bundle'->>'bundleSha256'='7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.5')
      or       (p_identity->'bundle'->>'bundleSha256'='c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03' and p_identity->'bundle'->>'provisionerVersion'='2026.11.19.1')
      or       (p_identity->'bundle'->>'bundleSha256'='4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.1')
      or       (p_identity->'bundle'->>'bundleSha256'='8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.2')
      or       (p_identity->'bundle'->>'bundleSha256'='83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.3')
      or       (p_identity->'bundle'->>'bundleSha256'='06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.4')
      or       (p_identity->'bundle'->>'bundleSha256'='4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.5')
      or       (p_identity->'bundle'->>'bundleSha256'='0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.21.1')
      or       (p_identity->'bundle'->>'bundleSha256'='d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.1')
      or       (p_identity->'bundle'->>'bundleSha256'='75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.3')
      or       (p_identity->'bundle'->>'bundleSha256'='f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821' and p_identity->'bundle'->>'provisionerVersion'='2026.11.23.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.25.1')
      or       (p_identity->'bundle'->>'bundleSha256'='666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587' and p_identity->'bundle'->>'provisionerVersion'='2026.11.25.2')
      or       (p_identity->'bundle'->>'bundleSha256'='85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17' and p_identity->'bundle'->>'provisionerVersion'='2026.11.26.1')
      or       (p_identity->'bundle'->>'bundleSha256'='db5ca976e20d73ba2f310023a68d1e56d6abf8a249feff36900ebc7b574ea591' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.1')
      or       (p_identity->'bundle'->>'bundleSha256'='3f361fe908aa51fa02a6e9de07ffdc881acc25bd60a9f001559915d4f4b48ee3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.2')
      or       (p_identity->'bundle'->>'bundleSha256'='db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.3')
      or       (p_identity->'bundle'->>'bundleSha256'='558f99c2f61d789283c2704a4f10bfcbcc09d3544c5e98000fee60e25d1f2fce' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.5')
      or       (p_identity->'bundle'->>'bundleSha256'='d6fb4109ae9fcf8698045355de61c979caf3eac969a5a801ce47ee6c061a995d' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.1')
      or       (p_identity->'bundle'->>'bundleSha256'='6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.2')
      or       (p_identity->'bundle'->>'bundleSha256'='61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.3')
      or       (p_identity->'bundle'->>'bundleSha256'='697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.8')
      or       (p_identity->'bundle'->>'bundleSha256'='54898f145b981d4933bb32f09cdfa06e2e75a5c4916fe9a204f86fce6d8d5624' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.2')
      or       (p_identity->'bundle'->>'bundleSha256'='56def4d17b574b992598d498b46a586e2c23dd5594281f23c7bb661ec3fa21a0' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.4')
      or       (p_identity->'bundle'->>'bundleSha256'='40de40a1e33ba311586714bb715937eb6a2f6c6c2388ccdf5e4e31d359d2263c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.5')
      or       (p_identity->'bundle'->>'bundleSha256'='986a7c12edf98a7b4d01e73007c3753345bcd33480bd7674ec8449bfbb17486a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.6')
      or       (p_identity->'bundle'->>'bundleSha256'='0a3685f32aee9af2852c79b13f00eb5f5e7e983dbd105d94b038e905e3f8173d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.7')
      or       (p_identity->'bundle'->>'bundleSha256'='0b8a869f7690b010cf92033f8947ee625f311883677f9e8a63690e4733511b50' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.1')
      or       (p_identity->'bundle'->>'bundleSha256'='dd1edf73e6bb8d5344ac8ef8e385e8cdbdb0efccdd32760ae99a9cdf502e0b27' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.2')
      or       (p_identity->'bundle'->>'bundleSha256'='fb582b188711110cf9f4c966574550297dc59fccc191619bebe2dde2f305eba2' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.3')
      or       (p_identity->'bundle'->>'bundleSha256'='e04615247144a53c11d22c2eca484ed69fbe5b8c636d59f527c8c8660d205879' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.1')
      or       (p_identity->'bundle'->>'bundleSha256'='03e5dafec33febccf7578fab0026918f8ddd6e72d901cb31711a141df3da2f5b' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.2')
      or       (p_identity->'bundle'->>'bundleSha256'='63cfa6ad17a8986571c256585bd78f0ea3419247178e4f14938b94bf0b227bc6' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.3')
      or       (p_identity->'bundle'->>'bundleSha256'='050f78ad14e0cc968df7f1d2b57dc0e8a593e3e8659c014436e7622f55a63ac0' and p_identity->'bundle'->>'provisionerVersion'='2026.11.30.1')
      or       (p_identity->'bundle'->>'bundleSha256'='534f64565b3acc920aad32ff3f724a55bfbfddf47ba30127ce969a10699682e9' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.1')
      or       (p_identity->'bundle'->>'bundleSha256'='ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.2')
      or       (p_identity->'bundle'->>'bundleSha256'='b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.1')
      or       (p_identity->'bundle'->>'bundleSha256'='146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.3')
      or       (p_identity->'bundle'->>'bundleSha256'='be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.4')
      or       (p_identity->'bundle'->>'bundleSha256'='d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe' and p_identity->'bundle'->>'provisionerVersion'='2026.12.03.1')
      or       (p_identity->'bundle'->>'bundleSha256'='3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9' and p_identity->'bundle'->>'provisionerVersion'='2026.12.03.2')
    )
    and jsonb_typeof(p_identity->'desktopCleanup') = 'object'
    and (p_identity->'desktopCleanup') - array['profile','closureSha256'] = '{}'::jsonb
    and p_identity->'desktopCleanup'->>'profile' = 'desktop-owned-services-v1'
    and p_identity->'desktopCleanup'->>'closureSha256' = 'd3dd454b6f386deadb0d3f45f0eee3cb21999f5229c0a831b5dc62f82a578225'
  ) is true;
$function$;

create or replace function public.hivra_provider_native_identity_valid(
  p_identity jsonb,
  p_agent_id uuid,
  p_operation_id uuid
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $function$
  select (
    jsonb_typeof(p_identity) = 'object'
    and p_identity - array['version','agentId','operationId','bundle','nativeCleanup'] = '{}'::jsonb
    and p_identity->'version' = '2'::jsonb
    and p_identity->>'agentId' = p_agent_id::text
    and p_identity->>'operationId' = p_operation_id::text
    and jsonb_typeof(p_identity->'bundle') = 'object'
    and (p_identity->'bundle') - array['version','state','scopeSha256','bundleSha256','provisionerVersion'] = '{}'::jsonb
    and p_identity->'bundle'->'version' = '1'::jsonb
    and p_identity->'bundle'->>'state' = 'bundle_installed'
    and jsonb_typeof(p_identity->'bundle'->'scopeSha256') = 'string'
    and p_identity->'bundle'->>'scopeSha256' ~ '^[0-9a-f]{64}$'
    and (
      (p_identity->'bundle'->>'bundleSha256'='8f74ff4ce921d21c84784fdff6885f2ff60b1e83b9c1f3609a95422982bc16ec' and p_identity->'bundle'->>'provisionerVersion'='2026.08.31.3')
      or       (p_identity->'bundle'->>'bundleSha256'='bb67d66049af310db6f91b9627bd6e0bc25543e9629c9fc264d816b7ffb7b3aa' and p_identity->'bundle'->>'provisionerVersion'='2026.08.31.4')
      or       (p_identity->'bundle'->>'bundleSha256'='efa15f664808c3afa5b1a36a0763d39338d20cbe03acc5c15dc8f82f8e2957b9' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.1')
      or       (p_identity->'bundle'->>'bundleSha256'='a0a1504fa588332adf3b5a43a88164d61f138f0de61a0d10426f5321cd81b06f' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.2')
      or       (p_identity->'bundle'->>'bundleSha256'='1d42b30677175bdd07939a98d219321f503b8180934df70e8d633c9243c38f67' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.3')
      or       (p_identity->'bundle'->>'bundleSha256'='d5b7864c3d1e02bea13ea2d129de289b82cde59389d284eaba56b64e34e1f620' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.4')
      or       (p_identity->'bundle'->>'bundleSha256'='986bcf1fcd3f6b0f1d7d3e6fdeec795431ec959b7540e02ce6c6b7f3a7c47cc5' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.5')
      or       (p_identity->'bundle'->>'bundleSha256'='96fd54d3001f8dffbe2419c55ad5669a18b0f3d6ff90bc5dab74e699e9cf8cd1' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.6')
      or       (p_identity->'bundle'->>'bundleSha256'='88c0c157e03a0e6f70ccd7a3d3b7e6e4ea890638210cdde53a7b39f878994314' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.7')
      or       (p_identity->'bundle'->>'bundleSha256'='d641a55cb724a59abf5f5453b44bd00a4078be923956b5b82f11a0fd2fbcb4e0' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.8')
      or       (p_identity->'bundle'->>'bundleSha256'='d2666888d06a02ec75a8edb771e32487e57f54588d527e004bfe134dedb5d246' and p_identity->'bundle'->>'provisionerVersion'='2026.09.01.9')
      or       (p_identity->'bundle'->>'bundleSha256'='7122d4a6b6c0ce4e498841800ad0b372a76e57ca6d67f24245f070df7a61787c' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.1')
      or       (p_identity->'bundle'->>'bundleSha256'='8897b6ffe01a8182536546834f2025e738435893969ea98aa9b2aff3b2f49730' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.2')
      or       (p_identity->'bundle'->>'bundleSha256'='78fcc31893fe1837dff872d3feb05f374532e35c568a6d99477d19f276c39374' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.3')
      or       (p_identity->'bundle'->>'bundleSha256'='72df19a49b746d09b73d8569512707d406c08ccf847a6896991a256a741642e3' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.4')
      or       (p_identity->'bundle'->>'bundleSha256'='7e91cd275b0af9c7cefe7be8345a288d503873e06858460cb7ef0be14c009944' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.5')
      or       (p_identity->'bundle'->>'bundleSha256'='98a08c2806a359533a7fdd9768b238bdb4c6647aaa46f48fd939aef00a02f2d2' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.6')
      or       (p_identity->'bundle'->>'bundleSha256'='4651a9d5d96cbc43b32462c1ff4c149db22a547e5c571f25feeb1f2c761b35c0' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.7')
      or       (p_identity->'bundle'->>'bundleSha256'='1b76e0a91dc9191319c8bfd519114d12934e75b89378a84113cb12d49667b999' and p_identity->'bundle'->>'provisionerVersion'='2026.09.02.8')
      or       (p_identity->'bundle'->>'bundleSha256'='465b0c04f930f1a33a231cb1473df3333c3344c849c561aebbef2c5ff502b499' and p_identity->'bundle'->>'provisionerVersion'='2026.09.03.1')
      or       (p_identity->'bundle'->>'bundleSha256'='381ba2ebcd9e47aa9f16df134a090f5268caee93972c1704c7be5e9086d22215' and p_identity->'bundle'->>'provisionerVersion'='2026.09.03.2')
      or       (p_identity->'bundle'->>'bundleSha256'='947ade5139187a4dc4116378b16387c5cda847639900cd397388ea62a0930778' and p_identity->'bundle'->>'provisionerVersion'='2026.09.04.1')
      or       (p_identity->'bundle'->>'bundleSha256'='b758765fd8de28fe3fc2c0b6aa4029579c4616ab110686778e4a814bc646ce87' and p_identity->'bundle'->>'provisionerVersion'='2026.09.04.2')
      or       (p_identity->'bundle'->>'bundleSha256'='5d91ff037a175eefedc0ed6def31ebe51f43cc212789e6720576356edd6527b4' and p_identity->'bundle'->>'provisionerVersion'='2026.09.04.3')
      or       (p_identity->'bundle'->>'bundleSha256'='b9ae70bf6469b3c0c726616f7103d7ab809730ab84726a0b7a4a37b2680622a6' and p_identity->'bundle'->>'provisionerVersion'='2026.09.04.4')
      or       (p_identity->'bundle'->>'bundleSha256'='38d91e8f2077f0044beaec57d1846943379a1291225cc2992e71064f63364c93' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.1')
      or       (p_identity->'bundle'->>'bundleSha256'='391a7ea9b299c01b65b2765824760af3d6a813aa2ae44f129dd9ffb660041b41' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.2')
      or       (p_identity->'bundle'->>'bundleSha256'='523d59b6e8f89a490558bedd229125e949119b4969b5233e0e12408156fdd269' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.3')
      or       (p_identity->'bundle'->>'bundleSha256'='cbae304443716f6677a68d398628f2f7296be5f155af8b64b1cb99b84bde250d' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.4')
      or       (p_identity->'bundle'->>'bundleSha256'='64f86f200ee20aa06e4ff2a56369daddd7b85a723a1688a5e113b8f16f98e596' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.5')
      or       (p_identity->'bundle'->>'bundleSha256'='1226dfc97e54f745b84b934e89246adc4453f85b3bdad1e14fc892d9ff5d1da4' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.6')
      or       (p_identity->'bundle'->>'bundleSha256'='d3631ea66b7d74084e1f29e7795f2459e6e215c4f97a6e231ccf480f3cb9ba9b' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.7')
      or       (p_identity->'bundle'->>'bundleSha256'='007b9fcf9b667da3264875682d0d72feabff5729b4d7adcc168f6a2dbbcdc545' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.8')
      or       (p_identity->'bundle'->>'bundleSha256'='89b5e64591d3cff0f2a4f28460ee9075221946ed37694ec5eb566c5a40af4127' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.9')
      or       (p_identity->'bundle'->>'bundleSha256'='c48b6f0df47743e4fd4978b3a886e1fb68ee5cc163d51781cd8c7a4a539b7860' and p_identity->'bundle'->>'provisionerVersion'='2026.09.05.10')
      or       (p_identity->'bundle'->>'bundleSha256'='61ab17bececd79e77464acc2653bb549d811628544a36942302b597473d2900c' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.1')
      or       (p_identity->'bundle'->>'bundleSha256'='9ace71d709cb9aabd27f188c3a6f6ca98fe906d619f156a1b47928fa22c54aee' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.2')
      or       (p_identity->'bundle'->>'bundleSha256'='5ea99797e6a1f7b105d1af07c191585c386df5590bd65a3389f045a41466dbef' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.3')
      or       (p_identity->'bundle'->>'bundleSha256'='a832ddf64c1d7f35bf80f2886d00579580befd03d8c025e9f638cc5fff1761db' and p_identity->'bundle'->>'provisionerVersion'='2026.09.06.4')
      or       (p_identity->'bundle'->>'bundleSha256'='73ba80eb4007cdba90046637af0efc4712b395532a3fe890cc6a2bbb6dc322cb' and p_identity->'bundle'->>'provisionerVersion'='2026.09.07.1')
      or       (p_identity->'bundle'->>'bundleSha256'='734f446f832cce01d9218c2500ab7fd294148076711c1fd104b46fe2e28eb72e' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.1')
      or       (p_identity->'bundle'->>'bundleSha256'='1660674e4927585463122666f3471de1ce7e6bc391f476c83f2fb96548f9672e' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9f7d173d1912dc3001770ecbb5fc31b601660b331591b0526311f666057318f9' and p_identity->'bundle'->>'provisionerVersion'='2026.09.08.3')
      or       (p_identity->'bundle'->>'bundleSha256'='8c78992766b7f6f5aa499556342e3ff4e340bd5f8718850b488b4ce09e8dcf49' and p_identity->'bundle'->>'provisionerVersion'='2026.09.15.1')
      or       (p_identity->'bundle'->>'bundleSha256'='17f367fbffbda1212fd61e4aab5e45f0646528de388b0667d0e4dc33c011711f' and p_identity->'bundle'->>'provisionerVersion'='2026.09.15.2')
      or       (p_identity->'bundle'->>'bundleSha256'='ff60ff578397dbb49f3405762b4733adc0187b9912e8340671678351295a1469' and p_identity->'bundle'->>'provisionerVersion'='2026.09.21.1')
      or       (p_identity->'bundle'->>'bundleSha256'='bff286ca0eb95e56f27ff1c8f5ee26e0f759032f892d46a1106c57296e4e4850' and p_identity->'bundle'->>'provisionerVersion'='2026.09.22.1')
      or       (p_identity->'bundle'->>'bundleSha256'='1569888d0f18186e8291c9752a3b2823028afb044c8596e129924ce05dfc147a' and p_identity->'bundle'->>'provisionerVersion'='2026.09.22.2')
      or       (p_identity->'bundle'->>'bundleSha256'='23214684196ddc161e76df3b49501c2239c4843e751497b332d81088802e5e04' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.1')
      or       (p_identity->'bundle'->>'bundleSha256'='bd19950142f7c8e76f615b2ed1de075f76372a3b49bedd5291fa2242c540ce73' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.3')
      or       (p_identity->'bundle'->>'bundleSha256'='3bc4df89f60582b8f9505e3ab9ee6b5a4a751a2633b2d709a1f4b12549fd3b49' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.4')
      or       (p_identity->'bundle'->>'bundleSha256'='bbebf7e4d12adbb75069b86f6eb9681d173066437d2b29ce49cff1250159a3d3' and p_identity->'bundle'->>'provisionerVersion'='2026.10.07.1')
      or       (p_identity->'bundle'->>'bundleSha256'='a2fc56f1a4cf4a1d66f17654c441b70c27cc18960c3e48c570b7032976cdde2e' and p_identity->'bundle'->>'provisionerVersion'='2026.10.20.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e89fbe1b10c5ed4c365a0d300b79c4b8f836a6c4811e7eb8b579defb0cd67f42' and p_identity->'bundle'->>'provisionerVersion'='2026.10.20.2')
      or       (p_identity->'bundle'->>'bundleSha256'='7d2d002b3e312c953930a6c18a5dc4c03632d6b55d4877d944d8c52084050b86' and p_identity->'bundle'->>'provisionerVersion'='2026.11.03.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e57d625db5e9f9b79d99f8a245a7f743ece2f7f1359d1a0a667a0d2918044c84' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.1')
      or       (p_identity->'bundle'->>'bundleSha256'='0236e50ffda2ef8f88c1334a6088f8e673c751263dc6184ab70ba37c9365b827' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.2')
      or       (p_identity->'bundle'->>'bundleSha256'='37a30a87d5ed9ff618242d741daecd389ca32ab34716eeb7936849f686e9f87e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.3')
      or       (p_identity->'bundle'->>'bundleSha256'='83662174a473651d09b535b4deeca3e8342d6294eaa7efa17d18b3592ccc283e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.4')
      or       (p_identity->'bundle'->>'bundleSha256'='152d4137a9f509b4461dd444c43dff214dab3cdf6fc2c6affcf699c77588f993' and p_identity->'bundle'->>'provisionerVersion'='2026.11.10.5')
      or       (p_identity->'bundle'->>'bundleSha256'='977de3d5d95252312cd75847d9b7762aa25b738153c12b09f5797fc8a35c9bb7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.1')
      or       (p_identity->'bundle'->>'bundleSha256'='21d6f9aaed7820ef3c80c5fecc2c237ebe9fdc63bcd7b819dae0b341de81a15f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.2')
      or       (p_identity->'bundle'->>'bundleSha256'='b0a1ff631ab30fdda0c4ec5016a8c7d22888064134a82ae88594679c107b78e8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.3')
      or       (p_identity->'bundle'->>'bundleSha256'='f5e0c408e47f9c1950da3e228bf4234be877ab613de966bfea7540da35daee45' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.4')
      or       (p_identity->'bundle'->>'bundleSha256'='e4c439b7e1590de448c204232543a1a9e2b0ca695efd652d79f934e38e97c5cf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.5')
      or       (p_identity->'bundle'->>'bundleSha256'='f2148144fee2ab681d36c584d882198c8bded295c3f6375780919e113ad0ef86' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.6')
      or       (p_identity->'bundle'->>'bundleSha256'='880754711e2f8bd3d57eaa11b8dc1be47780de107214f610d2fbbe261d32eb0e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.11.7')
      or       (p_identity->'bundle'->>'bundleSha256'='d79a91eccf3d7aacc65efe2fdbe55e00f564caabc24f0ff4c0a5a324985d8e1c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.1')
      or       (p_identity->'bundle'->>'bundleSha256'='b42e5c39bbc4f7ce155816e8db4944a951a8040b1c4b80238df00ff575cd6737' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.2')
      or       (p_identity->'bundle'->>'bundleSha256'='12ea5f0465a901a5b27a6b780fa3f497bf26006346209f7a7028d2b413d1e1a9' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.3')
      or       (p_identity->'bundle'->>'bundleSha256'='65e603d9fa6930b1625be3bc89396286fa511f00df539eb99bc1a51554ffbba9' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.4')
      or       (p_identity->'bundle'->>'bundleSha256'='2732136b7f6a94d42356c295f5414c90127e35d0608ee8bc2f74c2e3f4188f71' and p_identity->'bundle'->>'provisionerVersion'='2026.11.12.5')
      or       (p_identity->'bundle'->>'bundleSha256'='19696e4692b2139538a76b2f2fbc5b78b15e83a8fa11cb271299183f9e9ca25d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.1')
      or       (p_identity->'bundle'->>'bundleSha256'='c89d66209b3f2019a1f0fab017b8e8631c2e6426ec1bd66c22ada361ea8bc72b' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.2')
      or       (p_identity->'bundle'->>'bundleSha256'='f0e86fbe69ab3a44378010da7058df2bcdfe4375ad49cd7921325c2602c7b6c3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.3')
      or       (p_identity->'bundle'->>'bundleSha256'='b5266ae6dc98bef2f4134be25ac540703d3a8e641e8129ddd02caaaa747e3716' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.4')
      or       (p_identity->'bundle'->>'bundleSha256'='c7c400fdd3009867c86ed21610c765f077b03e038f1ddcbec75966304ac5bd9f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.5')
      or       (p_identity->'bundle'->>'bundleSha256'='e402a4a3b2359852034c43354eac986014db92f354f204ea13728edcbf073f25' and p_identity->'bundle'->>'provisionerVersion'='2026.11.13.6')
      or       (p_identity->'bundle'->>'bundleSha256'='03f424cd434b5142c8f482c67ad5b2a61787a5404a2cb8ec6a2ecd4fec72fd04' and p_identity->'bundle'->>'provisionerVersion'='2026.11.14.1')
      or       (p_identity->'bundle'->>'bundleSha256'='4729a8faca0ab45d854ad48423ee6d87bfb94e818ce27599817998fdf2ababd8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.1')
      or       (p_identity->'bundle'->>'bundleSha256'='49a8f66e3fca1577e7932a2338de16e9c04d77bc9eb130ae81ccb7ac3a692cef' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.2')
      or       (p_identity->'bundle'->>'bundleSha256'='a96d8c478acb7d8a2d97cc86e23515a7968cdf0e298307ca200b6d8512a0f5d8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.3')
      or       (p_identity->'bundle'->>'bundleSha256'='763ce9f86132cd5051819f3a4fe35cfd296ec2551f68000818a85ad980f22c58' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.5')
      or       (p_identity->'bundle'->>'bundleSha256'='3063e0f8e3f0fbd3d256d9b6ae635bf02d129c049c99849ae376e03082896973' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.6')
      or       (p_identity->'bundle'->>'bundleSha256'='28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.7')
      or       (p_identity->'bundle'->>'bundleSha256'='992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.1')
      or       (p_identity->'bundle'->>'bundleSha256'='9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.2')
      or       (p_identity->'bundle'->>'bundleSha256'='1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.3')
      or       (p_identity->'bundle'->>'bundleSha256'='001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.4')
      or       (p_identity->'bundle'->>'bundleSha256'='8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.5')
      or       (p_identity->'bundle'->>'bundleSha256'='32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.6')
      or       (p_identity->'bundle'->>'bundleSha256'='2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.7')
      or       (p_identity->'bundle'->>'bundleSha256'='35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.8')
      or       (p_identity->'bundle'->>'bundleSha256'='1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.17.9')
      or       (p_identity->'bundle'->>'bundleSha256'='18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.1')
      or       (p_identity->'bundle'->>'bundleSha256'='fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.2')
      or       (p_identity->'bundle'->>'bundleSha256'='87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.3')
      or       (p_identity->'bundle'->>'bundleSha256'='4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.4')
      or       (p_identity->'bundle'->>'bundleSha256'='7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.18.5')
      or       (p_identity->'bundle'->>'bundleSha256'='c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03' and p_identity->'bundle'->>'provisionerVersion'='2026.11.19.1')
      or       (p_identity->'bundle'->>'bundleSha256'='4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.1')
      or       (p_identity->'bundle'->>'bundleSha256'='8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.2')
      or       (p_identity->'bundle'->>'bundleSha256'='83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.3')
      or       (p_identity->'bundle'->>'bundleSha256'='06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.4')
      or       (p_identity->'bundle'->>'bundleSha256'='4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f' and p_identity->'bundle'->>'provisionerVersion'='2026.11.20.5')
      or       (p_identity->'bundle'->>'bundleSha256'='0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf' and p_identity->'bundle'->>'provisionerVersion'='2026.11.21.1')
      or       (p_identity->'bundle'->>'bundleSha256'='d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.1')
      or       (p_identity->'bundle'->>'bundleSha256'='75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7' and p_identity->'bundle'->>'provisionerVersion'='2026.11.22.3')
      or       (p_identity->'bundle'->>'bundleSha256'='f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821' and p_identity->'bundle'->>'provisionerVersion'='2026.11.23.1')
      or       (p_identity->'bundle'->>'bundleSha256'='e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.25.1')
      or       (p_identity->'bundle'->>'bundleSha256'='666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587' and p_identity->'bundle'->>'provisionerVersion'='2026.11.25.2')
      or       (p_identity->'bundle'->>'bundleSha256'='85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17' and p_identity->'bundle'->>'provisionerVersion'='2026.11.26.1')
      or       (p_identity->'bundle'->>'bundleSha256'='db5ca976e20d73ba2f310023a68d1e56d6abf8a249feff36900ebc7b574ea591' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.1')
      or       (p_identity->'bundle'->>'bundleSha256'='3f361fe908aa51fa02a6e9de07ffdc881acc25bd60a9f001559915d4f4b48ee3' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.2')
      or       (p_identity->'bundle'->>'bundleSha256'='db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.3')
      or       (p_identity->'bundle'->>'bundleSha256'='558f99c2f61d789283c2704a4f10bfcbcc09d3544c5e98000fee60e25d1f2fce' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.5')
      or       (p_identity->'bundle'->>'bundleSha256'='d6fb4109ae9fcf8698045355de61c979caf3eac969a5a801ce47ee6c061a995d' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.1')
      or       (p_identity->'bundle'->>'bundleSha256'='6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.2')
      or       (p_identity->'bundle'->>'bundleSha256'='61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.3')
      or       (p_identity->'bundle'->>'bundleSha256'='697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499' and p_identity->'bundle'->>'provisionerVersion'='2026.11.15.8')
      or       (p_identity->'bundle'->>'bundleSha256'='54898f145b981d4933bb32f09cdfa06e2e75a5c4916fe9a204f86fce6d8d5624' and p_identity->'bundle'->>'provisionerVersion'='2026.09.24.2')
      or       (p_identity->'bundle'->>'bundleSha256'='56def4d17b574b992598d498b46a586e2c23dd5594281f23c7bb661ec3fa21a0' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.4')
      or       (p_identity->'bundle'->>'bundleSha256'='40de40a1e33ba311586714bb715937eb6a2f6c6c2388ccdf5e4e31d359d2263c' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.5')
      or       (p_identity->'bundle'->>'bundleSha256'='986a7c12edf98a7b4d01e73007c3753345bcd33480bd7674ec8449bfbb17486a' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.6')
      or       (p_identity->'bundle'->>'bundleSha256'='0a3685f32aee9af2852c79b13f00eb5f5e7e983dbd105d94b038e905e3f8173d' and p_identity->'bundle'->>'provisionerVersion'='2026.11.27.7')
      or       (p_identity->'bundle'->>'bundleSha256'='0b8a869f7690b010cf92033f8947ee625f311883677f9e8a63690e4733511b50' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.1')
      or       (p_identity->'bundle'->>'bundleSha256'='dd1edf73e6bb8d5344ac8ef8e385e8cdbdb0efccdd32760ae99a9cdf502e0b27' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.2')
      or       (p_identity->'bundle'->>'bundleSha256'='fb582b188711110cf9f4c966574550297dc59fccc191619bebe2dde2f305eba2' and p_identity->'bundle'->>'provisionerVersion'='2026.11.28.3')
      or       (p_identity->'bundle'->>'bundleSha256'='e04615247144a53c11d22c2eca484ed69fbe5b8c636d59f527c8c8660d205879' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.1')
      or       (p_identity->'bundle'->>'bundleSha256'='03e5dafec33febccf7578fab0026918f8ddd6e72d901cb31711a141df3da2f5b' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.2')
      or       (p_identity->'bundle'->>'bundleSha256'='63cfa6ad17a8986571c256585bd78f0ea3419247178e4f14938b94bf0b227bc6' and p_identity->'bundle'->>'provisionerVersion'='2026.11.29.3')
      or       (p_identity->'bundle'->>'bundleSha256'='050f78ad14e0cc968df7f1d2b57dc0e8a593e3e8659c014436e7622f55a63ac0' and p_identity->'bundle'->>'provisionerVersion'='2026.11.30.1')
      or       (p_identity->'bundle'->>'bundleSha256'='534f64565b3acc920aad32ff3f724a55bfbfddf47ba30127ce969a10699682e9' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.1')
      or       (p_identity->'bundle'->>'bundleSha256'='ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344' and p_identity->'bundle'->>'provisionerVersion'='2026.12.01.2')
      or       (p_identity->'bundle'->>'bundleSha256'='b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.1')
      or       (p_identity->'bundle'->>'bundleSha256'='146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.2')
      or       (p_identity->'bundle'->>'bundleSha256'='9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.3')
      or       (p_identity->'bundle'->>'bundleSha256'='be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6' and p_identity->'bundle'->>'provisionerVersion'='2026.12.02.4')
      or       (p_identity->'bundle'->>'bundleSha256'='d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe' and p_identity->'bundle'->>'provisionerVersion'='2026.12.03.1')
      or       (p_identity->'bundle'->>'bundleSha256'='3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9' and p_identity->'bundle'->>'provisionerVersion'='2026.12.03.2')
    )
    and jsonb_typeof(p_identity->'nativeCleanup') = 'object'
    and (p_identity->'nativeCleanup') - array['profile','closureSha256'] = '{}'::jsonb
    and p_identity->'nativeCleanup'->>'profile' = 'deepseek-owned-service-v1'
    and p_identity->'nativeCleanup'->>'closureSha256' = case
      when p_identity->'bundle'->>'bundleSha256' in ('6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a','61add83c1097b8f877508854501178abe0dac98ed8b0a8d8bddb72cf0717c595','ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344','b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab','146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008','9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676','be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6','d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe','3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9')
      then '225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe'
      else 'ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91'
    end
  ) is true;
$function$;

revoke all on function public.hivra_provider_desktop_identity_valid(jsonb, uuid, uuid) from public, anon, authenticated;
grant execute on function public.hivra_provider_desktop_identity_valid(jsonb, uuid, uuid) to service_role;
revoke all on function public.hivra_provider_native_identity_valid(jsonb, uuid, uuid) from public, anon, authenticated;
grant execute on function public.hivra_provider_native_identity_valid(jsonb, uuid, uuid) to service_role;
