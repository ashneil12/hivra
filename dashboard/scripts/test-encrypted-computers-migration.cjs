// PGlite RLS, CHECK invariant, crypto-shred, state-machine, and append-only
// proofs for 20261229060000_encrypted_computers_break_glass_audit.sql (#1319).
// Entirely in-memory PostgreSQL/WASM: zero credentials and zero live database.
const assert = require("node:assert/strict");
const { openMigratedDatabase, readMigration } = require("./lib/pglite-all-migrations.cjs");

const MIGRATION = "20261229060000_encrypted_computers_break_glass_audit.sql";

// Hosted Supabase default privileges emulated so missing REVOKEs fail loudly.
const HOSTED_DEFAULTS = `
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

// Deterministic fixture UUIDs and 64-hex hashes (public-tree-hygiene compliant).
const AGENT_PERSISTENT_ID = "00000000-0000-0000-0000-000000001319";
const AGENT_EPHEMERAL_ID = "00000000-0000-0000-0000-00000000131a";
const AGENT_TIER2_ID = "00000000-0000-0000-0000-00000000131b";
const LUKS_UUID_1 = "00000000-0000-0000-0000-000000001321";
const STEP_UP_ID_1 = "00000000-0000-0000-0000-000000001331";
const JTI_1 = "00000000-0000-0000-0000-000000001341";
const JTI_2 = "00000000-0000-0000-0000-000000001342";
const JTI_3 = "00000000-0000-0000-0000-000000001343";
const JTI_4 = "00000000-0000-0000-0000-000000001344";
const JTI_5 = "00000000-0000-0000-0000-000000001345";
const JTI_6 = "00000000-0000-0000-0000-000000001346";

const OWNER_USER = "user_encrypted_owner_01";
const OTHER_USER = "user_encrypted_other_02";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const HEX_D = "d".repeat(64);
const HEX_E = "e".repeat(64);
const HEX_F = "f".repeat(64);
const GENESIS_HASH = "0".repeat(64);

const TABLES = [
  "hivra_instance_encryption_keys",
  "hivra_break_glass_grants",
  "hivra_access_audit_chain",
];

const FUNCTIONS = [
  "public.hivra_shred_instance_encryption_key(uuid)",
  "public.guard_hivra_instance_encryption_key_shred()",
  "public.guard_hivra_break_glass_grant_transition()",
  "public.prevent_hivra_access_audit_chain_mutation()",
  "public.hivra_purge_expired_access_audit_chain(timestamp with time zone,integer)",
];

async function one(db, sql, params) {
  return (await db.query(sql, params)).rows[0];
}

async function asRole(db, role, sub, sql, params) {
  await db.exec(`set role ${role}`);
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    JSON.stringify(sub ? { sub, role } : { role }),
  ]);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claims', '', false)");
  }
}

async function run() {
  const db = await openMigratedDatabase({ setup: HOSTED_DEFAULTS });
  try {
    // 1. Idempotency: re-applying the migration must succeed cleanly.
    await db.exec(readMigration(MIGRATION));

    // Seed parent hivra_agents rows as superuser/service_role.
    for (const [id, name] of [
      [AGENT_PERSISTENT_ID, "enc-vm-1"],
      [AGENT_EPHEMERAL_ID, "enc-ci-sbx-1"],
      [AGENT_TIER2_ID, "enc-cvm-sev-snp-1"],
    ]) {
      await db.query(
        `insert into public.hivra_agents (id, user_id, type, name, status)
         values ($1, $2, 'linux-sandbox', $3, 'running')`,
        [id, OWNER_USER, name]
      );
    }

    // 2. RLS enabled, zero anon/authenticated/PUBLIC privileges, pinned search_path.
    for (const table of TABLES) {
      const rls = await one(
        db,
        `select c.relrowsecurity
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = $1`,
        [table]
      );
      assert.equal(rls?.relrowsecurity, true, `${table} must enable RLS`);

      for (const role of ["anon", "authenticated"]) {
        for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const has = await one(
            db,
            `select has_table_privilege($1, $2, $3) as can`,
            [role, `public.${table}`, priv]
          );
          assert.equal(has.can, false, `${role} must not hold ${priv} on ${table}`);
        }
      }

      const publicHasAny = await one(
        db,
        `select coalesce(bool_or(a.grantee = 0), false) as has_public
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace,
                aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
          where n.nspname = 'public' and c.relname = $1`,
        [table]
      );
      assert.equal(publicHasAny.has_public, false, `PUBLIC must hold zero privileges on ${table}`);

      const svcHasAll = await one(
        db,
        `select has_table_privilege('service_role', $1, 'SELECT')
            and has_table_privilege('service_role', $1, 'INSERT')
            and has_table_privilege('service_role', $1, 'UPDATE')
            and has_table_privilege('service_role', $1, 'DELETE') as ok`,
        [`public.${table}`]
      );
      assert.equal(svcHasAll.ok, true, `service_role must hold CRUD on ${table}`);
    }

    // Sequence privileges on hivra_access_audit_chain_id_seq
    for (const role of ["anon", "authenticated"]) {
      const seqPriv = await one(
        db,
        `select has_sequence_privilege($1, 'public.hivra_access_audit_chain_id_seq', 'USAGE')
             or has_sequence_privilege($1, 'public.hivra_access_audit_chain_id_seq', 'SELECT')
             or has_sequence_privilege($1, 'public.hivra_access_audit_chain_id_seq', 'UPDATE') as can`,
        [role]
      );
      assert.equal(seqPriv.can, false, `${role} must hold zero privileges on audit chain sequence`);
    }

    for (const sig of FUNCTIONS) {
      for (const role of ["anon", "authenticated"]) {
        const can = await one(
          db,
          `select has_function_privilege($1, $2::regprocedure, 'EXECUTE') as can`,
          [role, sig]
        );
        assert.equal(can.can, false, `${role} must not execute ${sig}`);
      }
      const pub = await one(
        db,
        `select coalesce(bool_or(a.grantee = 0 and a.privilege_type = 'EXECUTE'), false) as can
           from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where p.oid = $1::regprocedure`,
        [sig]
      );
      assert.equal(pub.can, false, `PUBLIC must not execute ${sig}`);
      const svc = await one(
        db,
        `select has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') as can`,
        [sig]
      );
      assert.equal(svc.can, true, `service_role must execute ${sig}`);
      const cfg = await one(
        db,
        `select proconfig from pg_proc where oid = $1::regprocedure`,
        [sig]
      );
      assert.ok(
        Array.isArray(cfg.proconfig) && cfg.proconfig.some((c) => c.startsWith("search_path=")),
        `${sig} must pin search_path`
      );
    }

    // 3. hivra_instance_encryption_keys: valid inserts, negative CHECKs, crypto-shred RPC.
    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_instance_encryption_keys
         (instance_id, user_id, encryption_tier, storage_mode, kek_provider, kek_ref, wrapped_dek, luks_uuid, guest_pubkey_sha256, lockdown_receipt_json, lockdown_verified_at)
       values ($1, $2, 'standard-encrypted', 'persistent', 'hivra-openbao', 'transit/keys/kek_owner_01', 'vault:v1:ciphertext_example_payload_001', $3, $4, '{"lockdown_version":1,"qga_exec_disabled":true}'::jsonb, now())`,
      [AGENT_PERSISTENT_ID, OWNER_USER, LUKS_UUID_1, HEX_A]
    );

    // Negative: anon & authenticated (even owner JWT) refused direct read/write.
    for (const table of TABLES) {
      await assert.rejects(
        asRole(db, "anon", null, `select * from public.${table}`),
        /permission denied/,
        `anon SELECT on ${table} must fail`
      );
      await assert.rejects(
        asRole(db, "authenticated", OWNER_USER, `select * from public.${table}`),
        /permission denied/,
        `authenticated owner SELECT on ${table} must fail`
      );
      await assert.rejects(
        asRole(db, "authenticated", OTHER_USER, `delete from public.${table}`),
        /permission denied/,
        `authenticated DELETE on ${table} must fail`
      );
    }

    // Negative: setting shredded_at while wrapped_dek is still non-null must fail.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_instance_encryption_keys set shredded_at = now() where instance_id = $1`,
        [AGENT_PERSISTENT_ID]
      ),
      /hivra_instance_encryption_keys_shred_clears_dek/,
      "shredded_at with non-null wrapped_dek must violate CHECK"
    );

    // Negative: Tier 1 cannot hold Tier 2 attestation_quote_json.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_instance_encryption_keys set attestation_quote_json = '{"hardware":"amd-sev-snp"}'::jsonb where instance_id = $1`,
        [AGENT_PERSISTENT_ID]
      ),
      /hivra_instance_encryption_keys_confidential_attestation/,
      "Tier 1 row must not accept attestation_quote_json"
    );

    // Positive: crypto-shred RPC clears wrapped_dek + kek_ref atomically and is idempotent.
    const shred1 = await asRole(
      db,
      "service_role",
      null,
      `select * from public.hivra_shred_instance_encryption_key($1)`,
      [AGENT_PERSISTENT_ID]
    );
    assert.equal(shred1.rows.length, 1);
    assert.ok(shred1.rows[0].shredded_at);
    const keyAfterShred = await one(
      db,
      `select wrapped_dek, kek_ref, shredded_at from public.hivra_instance_encryption_keys where instance_id = $1`,
      [AGENT_PERSISTENT_ID]
    );
    assert.equal(keyAfterShred.wrapped_dek, null);
    assert.equal(keyAfterShred.kek_ref, null);
    assert.ok(keyAfterShred.shredded_at);

    const shred2 = await asRole(
      db,
      "service_role",
      null,
      `select * from public.hivra_shred_instance_encryption_key($1)`,
      [AGENT_PERSISTENT_ID]
    );
    assert.equal(
      new Date(shred2.rows[0].shredded_at).toISOString(),
      new Date(shred1.rows[0].shredded_at).toISOString(),
      "crypto-shred RPC must preserve initial shredded_at on repeat calls"
    );

    // Negative: crypto-shred is monotonically irreversible (cannot clear shredded_at or restore wrapped_dek).
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_instance_encryption_keys set shredded_at = null, wrapped_dek = 'vault:v1:restored_dek_attempt_001' where instance_id = $1`,
        [AGENT_PERSISTENT_ID]
      ),
      /crypto-shred is irreversible/
    );

    // Negative: ephemeral-shred cannot persist wrapped_dek or non-ephemeral kek_provider.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_instance_encryption_keys
           (instance_id, user_id, encryption_tier, storage_mode, kek_provider, wrapped_dek, guest_pubkey_sha256)
         values ($1, $2, 'standard-encrypted', 'ephemeral-shred', 'hivra-openbao', 'vault:v1:forbidden_ephemeral_dek', $3)`,
        [AGENT_EPHEMERAL_ID, OWNER_USER, HEX_B]
      ),
      /hivra_instance_encryption_keys_ephemeral_no_dek/
    );

    // Positive: valid ephemeral-shred row + valid Tier 2 SEV-SNP row with attestation quote.
    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_instance_encryption_keys
         (instance_id, user_id, encryption_tier, storage_mode, kek_provider, guest_pubkey_sha256)
       values ($1, $2, 'standard-encrypted', 'ephemeral-shred', 'ephemeral-none', $3)`,
      [AGENT_EPHEMERAL_ID, OWNER_USER, HEX_B]
    );
    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_instance_encryption_keys
         (instance_id, user_id, encryption_tier, storage_mode, kek_provider, kek_ref, wrapped_dek, guest_pubkey_sha256, attestation_quote_json)
       values ($1, $2, 'confidential-sev-snp', 'persistent', 'aws-kms', 'arn:aws:kms:eu-west-1:000000000000:key/test', 'kms:v1:ciphertext_payload_002', $3, '{"hardware":"amd-sev-snp","debugDisabled":true}'::jsonb)`,
      [AGENT_TIER2_ID, OWNER_USER, HEX_C]
    );

    // Negative: persistent cannot use ephemeral-none; malformed guest_pubkey_sha256 rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_instance_encryption_keys set kek_provider = 'ephemeral-none' where instance_id = $1`,
        [AGENT_TIER2_ID]
      ),
      /hivra_instance_encryption_keys_persistent_requires_kms/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_instance_encryption_keys set guest_pubkey_sha256 = 'not-a-hex-digest' where instance_id = $1`,
        [AGENT_TIER2_ID]
      ),
      /guest_pubkey_sha256/
    );

    // 4. hivra_break_glass_grants: TTL, scopes, multi-mode auth proof, state machine.
    // Negative: TTL > 4 hours rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, step_up_verification_id, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read'], 'Debug build', $4, $5, 'step_up', 'active', now() + interval '4 hours 1 minute')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A, STEP_UP_ID_1]
      ),
      /hivra_break_glass_grants_ttl_ceiling/
    );

    // Negative: invalid scope or NULL array element rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, step_up_verification_id, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['root:all'], 'Escalation attempt', $4, $5, 'step_up', 'active', now() + interval '30 minutes')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A, STEP_UP_ID_1]
      ),
      /hivra_break_glass_grants_scopes_valid/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, step_up_verification_id, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read', null]::text[], 'Null scope attempt', $4, $5, 'step_up', 'active', now() + interval '30 minutes')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A, STEP_UP_ID_1]
      ),
      /hivra_break_glass_grants_scopes_valid/
    );

    // Negative: active step_up without step_up_verification_id rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read'], 'Missing step-up proof', $4, 'step_up', 'active', now() + interval '30 minutes')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A]
      ),
      /hivra_break_glass_grants_auth_proof/
    );

    // Negative: active owner_key without owner_key_sig_sha256 rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read'], 'Missing owner sig', $4, 'owner_key', 'active', now() + interval '30 minutes')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A]
      ),
      /hivra_break_glass_grants_auth_proof/
    );

    // Negative: active grant with NULL token_sha256 rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, step_up_verification_id, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read'], 'Missing token hash', $4, 'step_up', 'active', now() + interval '30 minutes')`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, STEP_UP_ID_1]
      ),
      /hivra_break_glass_grants_active_requires_token/
    );

    // Positive: active grants across all 3 auth modes (step_up, owner_key, local_reauth).
    const activeStepUp = (
      await asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, step_up_verification_id, auth_mode, status, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Hivra Support', array['logs:read', 'network:diag'], 'Investigate networking', $4, $5, 'step_up', 'active', now() + interval '30 minutes')
         returning id, expires_at`,
        [JTI_1, AGENT_PERSISTENT_ID, OWNER_USER, HEX_A, STEP_UP_ID_1]
      )
    ).rows[0];

    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_break_glass_grants
         (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, owner_key_sig_sha256, auth_mode, status, expires_at)
       values ($1, $2, $3, 'external_auditor', 'External Auditor', array['files:read'], 'Audit inspection', $4, $5, 'owner_key', 'active', now() + interval '1 hour')`,
      [JTI_2, AGENT_TIER2_ID, OWNER_USER, HEX_B, HEX_C]
    );

    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_break_glass_grants
         (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, auth_mode, status, expires_at)
       values ($1, $2, $3, 'owner_debug', 'Local Admin', array['shell:interactive'], 'Self-host local debug', $4, 'local_reauth', 'active', now() + interval '15 minutes')`,
      [JTI_3, AGENT_PERSISTENT_ID, OWNER_USER, HEX_D]
    );

    // Positive + Negative: pending_approval (15m max window, null token) -> active -> revoked.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, auth_mode, status, approval_expires_at, expires_at)
         values ($1, $2, $3, 'hivra_support', 'CLI Request', array['logs:read'], 'Too long pending', 'step_up', 'pending_approval', now() + interval '20 minutes', now() + interval '30 minutes')`,
        [JTI_4, AGENT_PERSISTENT_ID, OWNER_USER]
      ),
      /hivra_break_glass_grants_pending_window/
    );

    const pendingGrant = (
      await asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, auth_mode, status, approval_expires_at, expires_at)
         values ($1, $2, $3, 'hivra_support', 'MCP Request', array['logs:read'], 'Pending browser step-up', 'step_up', 'pending_approval', now() + interval '15 minutes', now() + interval '30 minutes')
         returning id`,
        [JTI_4, AGENT_PERSISTENT_ID, OWNER_USER]
      )
    ).rows[0];

    await asRole(
      db,
      "service_role",
      null,
      `update public.hivra_break_glass_grants
          set status = 'active',
              token_sha256 = $2,
              step_up_verification_id = $3
        where id = $1`,
      [pendingGrant.id, HEX_E, STEP_UP_ID_1]
    );

    // Also verify denied pending_approval can be marked revoked without minting a token.
    const deniedPending = (
      await asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, auth_mode, status, approval_expires_at, expires_at)
         values ($1, $2, $3, 'hivra_support', 'Denied MCP Request', array['exec:bounded'], 'Owner denied', 'step_up', 'pending_approval', now() + interval '15 minutes', now() + interval '30 minutes')
         returning id`,
        [JTI_5, AGENT_PERSISTENT_ID, OWNER_USER]
      )
    ).rows[0];
    await asRole(
      db,
      "service_role",
      null,
      `update public.hivra_break_glass_grants
          set status = 'revoked', revoked_at = now(), revoked_by = $2
        where id = $1`,
      [deniedPending.id, OWNER_USER]
    );

    // Negative state-machine transitions on activeStepUp:
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set scopes = array['shell:interactive'] where id = $1`,
        [activeStepUp.id]
      ),
      /immutable grant identity or scope fields/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set require_session_recording = false where id = $1`,
        [activeStepUp.id]
      ),
      /immutable grant identity or scope fields/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set max_concurrent_sessions = 4 where id = $1`,
        [activeStepUp.id]
      ),
      /immutable grant identity or scope fields/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set expires_at = expires_at + interval '10 minutes' where id = $1`,
        [activeStepUp.id]
      ),
      /expires_at cannot be extended/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set token_sha256 = $2 where id = $1`,
        [activeStepUp.id, HEX_F]
      ),
      /token hash and auth proof are immutable/
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set status = 'revoked' where id = $1`,
        [activeStepUp.id]
      ),
      /hivra_break_glass_grants_revoked_metadata/
    );

    // Positive revoke + negative re-activation.
    await asRole(
      db,
      "service_role",
      null,
      `update public.hivra_break_glass_grants
          set status = 'revoked', revoked_at = now(), revoked_by = $2
        where id = $1`,
      [activeStepUp.id, OWNER_USER]
    );
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set status = 'active' where id = $1`,
        [activeStepUp.id]
      ),
      /terminal status revoked cannot transition to active/
    );

    // Negative: expired cannot re-activate.
    const expiringGrant = (
      await asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_break_glass_grants
           (jti, instance_id, user_id, grantee_type, grantee_label, scopes, reason, token_sha256, auth_mode, status, expires_at)
         values ($1, $2, $3, 'owner_debug', 'Short', array['logs:read'], 'Expire test', $4, 'local_reauth', 'expired', now() + interval '10 minutes')
         returning id`,
        [JTI_6, AGENT_PERSISTENT_ID, OWNER_USER, HEX_F]
      )
    ).rows[0];
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_break_glass_grants set status = 'active' where id = $1`,
        [expiringGrant.id]
      ),
      /terminal status expired cannot transition to active/
    );

    // 5. hivra_access_audit_chain: append-only trigger + controlled service_role retention RPC.
    await asRole(
      db,
      "service_role",
      null,
      `insert into public.hivra_access_audit_chain
         (instance_id, user_id, seq, event_at, actor_class, grant_id, channel, summary_json, prev_hash, entry_hash, guest_sig)
       values
         ($1, $2, 0, now() - interval '120 days', 'system', null, 'lockdown', '{"event":"boot_locked"}'::jsonb, $3, $4, 'ed25519:sig_entry_00000001'),
         ($1, $2, 1, now() - interval '10 days', 'break_glass', $5, 'exec', '{"event":"cmd_run"}'::jsonb, $4, $6, 'ed25519:sig_entry_00000002')`,
      [AGENT_PERSISTENT_ID, OWNER_USER, GENESIS_HASH, HEX_A, activeStepUp.id, HEX_B]
    );

    // Negative: duplicate (instance_id, seq) rejected.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `insert into public.hivra_access_audit_chain
           (instance_id, user_id, seq, event_at, actor_class, channel, prev_hash, entry_hash, guest_sig)
         values ($1, $2, 1, now(), 'denied', 'exec', $3, $4, 'ed25519:sig_duplicate_seq_01')`,
        [AGENT_PERSISTENT_ID, OWNER_USER, HEX_B, HEX_C]
      ),
      /hivra_access_audit_chain_instance_seq_uniq/
    );

    // Negative: UPDATE unconditionally forbidden even for service_role AND even with GUC set!
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `update public.hivra_access_audit_chain set actor_class = 'system' where instance_id = $1 and seq = 1`,
        [AGENT_PERSISTENT_ID]
      ),
      /append-only \(UPDATE forbidden\)/
    );
    await db.exec("begin");
    try {
      await db.exec("set local role service_role");
      await db.exec("select set_config('hivra.audit_chain_retention_sweep', 'on', true)");
      await assert.rejects(
        db.query(
          `update public.hivra_access_audit_chain set channel = 'tampered' where instance_id = $1 and seq = 1`,
          [AGENT_PERSISTENT_ID]
        ),
        /append-only \(UPDATE forbidden\)/,
        "UPDATE must stay unconditionally forbidden even during retention sweep GUC"
      );
    } finally {
      await db.exec("rollback");
    }

    // Negative: ad-hoc DELETE forbidden even for service_role!
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `delete from public.hivra_access_audit_chain where instance_id = $1 and seq = 0`,
        [AGENT_PERSISTENT_ID]
      ),
      /append-only \(use hivra_purge_expired_access_audit_chain/
    );

    // Negative: retention RPC enforces 30-day floor and denies anon/authenticated.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `select public.hivra_purge_expired_access_audit_chain(now() - interval '7 days', 100)`
      ),
      /older than 30 days/
    );
    await assert.rejects(
      asRole(
        db,
        "authenticated",
        OWNER_USER,
        `select public.hivra_purge_expired_access_audit_chain(now() - interval '90 days', 100)`
      ),
      /permission denied/
    );

    // Positive: retention RPC sweeps ONLY rows older than cutoff and resets GUC afterwards.
    const swept = await asRole(
      db,
      "service_role",
      null,
      `select public.hivra_purge_expired_access_audit_chain(now() - interval '90 days', 100) as deleted`
    );
    assert.equal(swept.rows[0].deleted, 1, "retention sweep must delete only the 120-day-old row");

    const remaining = await asRole(
      db,
      "service_role",
      null,
      `select seq from public.hivra_access_audit_chain where instance_id = $1 order by seq`,
      [AGENT_PERSISTENT_ID]
    );
    assert.deepEqual(
      remaining.rows.map((r) => Number(r.seq)),
      [1],
      "recent audit row must survive retention sweep"
    );

    // Ad-hoc DELETE must still fail after retention RPC returns.
    await assert.rejects(
      asRole(
        db,
        "service_role",
        null,
        `delete from public.hivra_access_audit_chain where instance_id = $1 and seq = 1`,
        [AGENT_PERSISTENT_ID]
      ),
      /append-only/
    );

    console.log("PASS encrypted computers, break-glass grants, and append-only audit chain migration");
  } finally {
    await db.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
