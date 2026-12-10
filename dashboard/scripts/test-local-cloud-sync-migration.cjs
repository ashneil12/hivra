const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const MIGRATIONS_DIR = path.resolve(__dirname, "../supabase/migrations");
const B1_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261008100000_agent_network_identity_policy.sql"), "utf8");
const TIER_A_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261201100000_shared_memory_tier_a.sql"), "utf8");
const WORKFLOWS_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261201110000_shared_memory_workflows_and_apps.sql"), "utf8");
const SYNC_MESH_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261204190000_local_cloud_agent_sync_and_mesh.sql"), "utf8");
const FIX_BIGINT_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261206015000_fix_register_external_client_event_id_bigint.sql"), "utf8");

const BOOTSTRAP_SQL = `
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
  end $$;
create table public.hivra_canonical_agent_identities(
        id uuid primary key, user_id text not null, unique (id, user_id));
  create table if not exists public.hivra_instances (
    id uuid primary key,
    user_id text not null
  );
  create table if not exists public.hivra_account_responsibilities (
    id uuid primary key default gen_random_uuid(),
    user_id text not null,
    category text not null,
    scope text not null,
    summary text not null,
    actor text not null,
    evidence text,
    created_at timestamptz not null default now()
  );
`;

async function main() {
  const db = new PGlite();
  try {
    await db.exec(BOOTSTRAP_SQL);
    await db.exec(B1_SQL);
    await db.exec(TIER_A_SQL);
    await db.exec(WORKFLOWS_SQL);

    // Apply twice to prove idempotency
    await db.exec(SYNC_MESH_SQL);
    await db.exec(SYNC_MESH_SQL);
    await db.exec(FIX_BIGINT_SQL);
    await db.exec(FIX_BIGINT_SQL);

    // 1. RLS & privilege lockdown
    for (const table of ["hivra_mesh_presence", "hivra_mesh_messages", "hivra_session_moves"]) {
      const rls = await db.query("select relrowsecurity from pg_class where relname = $1", [table]);
      assert.equal(rls.rows[0]?.relrowsecurity, true, `RLS must be enabled on ${table}`);

      const privs = await db.query(
        `select
          has_table_privilege('anon', $1, 'SELECT') as anon_sel,
          has_table_privilege('authenticated', $1, 'SELECT') as auth_sel,
          has_table_privilege('service_role', $1, 'SELECT') as sr_sel,
          has_table_privilege('service_role', $1, 'INSERT') as sr_ins`,
        [`public.${table}`],
      );
      assert.deepEqual(privs.rows[0], { anon_sel: false, auth_sel: false, sr_sel: true, sr_ins: false });
    }

    // 2. Opt in personal org & register expanded client kinds
    const optIn = await db.query("select public.hivra_brain_opt_in_personal('user_pglite_1', '2026-12-01-v1', true) as org_id");
    const orgId = optIn.rows[0].org_id;
    assert.ok(orgId);

    const regClaude = await db.query(
      "select * from public.hivra_brain_register_external_client($1, 'user_pglite_1', 'MacBook Claude Code', 'claude_code')",
      [orgId],
    );
    const regCodex = await db.query(
      "select * from public.hivra_brain_register_external_client($1, 'user_pglite_1', 'MacBook Codex', 'codex')",
      [orgId],
    );
    const pClaude = regClaude.rows[0].principal_id;
    const pCodex = regCodex.rows[0].principal_id;
    assert.ok(pClaude && pCodex);

    // 3. Mesh presence upsert & list
    await db.query(
      `select * from public.hivra_mesh_upsert_presence(
        $1, $2, 'local:claude-code:app', 'claude-code', 'local', 'macbook',
        null, 'app', 'main', 'working', 'Building mesh', array['memory','mesh_inbox'], 90
      )`,
      [orgId, pClaude],
    );
    const peers = await db.query("select peer_id, state from public.hivra_mesh_list_presence($1)", [orgId]);
    assert.equal(peers.rows.length, 1);
    assert.deepEqual(peers.rows[0], { peer_id: "local:claude-code:app", state: "working" });

    // 4. Mesh messages enqueue (idempotent), hop_depth guard, inbox & ack
    const msgId = "00000000-0000-4000-8000-000000000101";
    await db.query(
      `select * from public.hivra_mesh_enqueue_message(
        $1, $2, 'thread-1', $3, $4, 'local:claude-code:app', 'local:codex:app',
        'question', 'inbox', 0, 'trace-1', 'Check API routes?', '[]'::jsonb, 900, 2
      )`,
      [orgId, msgId, pClaude, pCodex],
    );
    // Duplicate message_id is idempotent
    await db.query(
      `select * from public.hivra_mesh_enqueue_message(
        $1, $2, 'thread-1', $3, $4, 'local:claude-code:app', 'local:codex:app',
        'question', 'inbox', 0, 'trace-1', 'Check API routes?', '[]'::jsonb, 900, 2
      )`,
      [orgId, msgId, pClaude, pCodex],
    );
    await assert.rejects(
      () =>
        db.query(
          `select * from public.hivra_mesh_enqueue_message(
            $1, '00000000-0000-4000-8000-000000000102', 'thread-1', $2, $3,
            'local:claude-code:app', 'local:codex:app', 'note', 'inbox', 4, 'trace-2', 'too deep'
          )`,
          [orgId, pClaude, pCodex],
        ),
      /hop_depth/,
    );

    const inbox = await db.query(
      "select message_id, status from public.hivra_mesh_list_inbox($1, $2, null, false, 10)",
      [orgId, pCodex],
    );
    assert.equal(inbox.rows.length, 1);
    assert.equal(inbox.rows[0].status, "queued");

    const acked = await db.query(
      "select status, acked_at from public.hivra_mesh_ack_message($1, $2, $3, 'delivered')",
      [orgId, msgId, pCodex],
    );
    assert.equal(acked.rows[0].status, "delivered");
    assert.ok(acked.rows[0].acked_at);

    // 5. Session moves create + update_state auto-purges encrypted_bundle
    const moveId = "00000000-0000-4000-8000-000000000201";
    const createdMove = await db.query(
      `select state, encrypted_bundle from public.hivra_moves_create(
        $1, $2, 'user_pglite_1', $3, 'local_to_cloud', 'transfer', 'claude-code',
        'comp-1', 'git_patch_bundle', 'native_resume', '{}'::jsonb, 'v1.enc.bundle', 'sha256abc', 900
      )`,
      [orgId, moveId, pClaude],
    );
    assert.equal(createdMove.rows[0].state, "preparing");
    assert.equal(createdMove.rows[0].encrypted_bundle, "v1.enc.bundle");

    const activeMove = await db.query(
      "select state, encrypted_bundle, bundle_purged_at from public.hivra_moves_update_state($1, $2, 'active', 'hivra attach comp-1', null, true)",
      [orgId, moveId],
    );
    assert.equal(activeMove.rows[0].state, "active");
    assert.equal(activeMove.rows[0].encrypted_bundle, null);
    assert.ok(activeMove.rows[0].bundle_purged_at);

    const listed = await db.query("select move_id from public.hivra_moves_list($1, 10)", [orgId]);
    assert.equal(listed.rows.length, 1);

    // 6. Cascade erase removes all mesh & move rows cleanly
    await db.query("select public.hivra_net_erase_personal_org('user_pglite_1')");
    for (const table of ["hivra_mesh_presence", "hivra_mesh_messages", "hivra_session_moves"]) {
      const count = await db.query(`select count(*)::text as c from public.${table}`);
      assert.equal(count.rows[0].c, "0", `Expected 0 rows in ${table} after cascade erase`);
    }

    // 7. Verify BIGINT source_event_id path and execute privilege lockdown
    const dbBigint = new PGlite();
    try {
      await dbBigint.exec(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
          if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
          if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
        end $$;
        create table public.hivra_canonical_source_events (
          event_id bigserial primary key,
          source_kind text not null,
          source_id uuid not null,
          source_operation text not null,
          payload jsonb not null,
          processed_at timestamptz
        );
        create table public.hivra_canonical_agent_identities (
          id uuid primary key,
          user_id text not null,
          name text,
          status text,
          source_event_id bigint references public.hivra_canonical_source_events(event_id),
          unique (id, user_id)
        );
        create table if not exists public.hivra_instances (
          id uuid primary key,
          user_id text not null
        );
        create table if not exists public.hivra_account_responsibilities (
          id uuid primary key default gen_random_uuid(),
          user_id text not null,
          category text not null,
          scope text not null,
          summary text not null,
          actor text not null,
          evidence text,
          created_at timestamptz not null default now()
        );
      `);
      await dbBigint.exec(B1_SQL);
      await dbBigint.exec(TIER_A_SQL);
      await dbBigint.exec(WORKFLOWS_SQL);
      await dbBigint.exec(SYNC_MESH_SQL);
      await dbBigint.exec(FIX_BIGINT_SQL);
      await dbBigint.exec(FIX_BIGINT_SQL);

      const fnPrivs = await dbBigint.query(
        `select
          has_function_privilege('anon', 'public.hivra_brain_register_external_client(uuid, text, text, text)', 'EXECUTE') as anon_exec,
          has_function_privilege('authenticated', 'public.hivra_brain_register_external_client(uuid, text, text, text)', 'EXECUTE') as auth_exec,
          has_function_privilege('service_role', 'public.hivra_brain_register_external_client(uuid, text, text, text)', 'EXECUTE') as sr_exec`,
      );
      assert.deepEqual(fnPrivs.rows[0], { anon_exec: false, auth_exec: false, sr_exec: true });

      const optIn2 = await dbBigint.query("select public.hivra_brain_opt_in_personal('user_pglite_bigint', '2026-12-01-v1', true) as org_id");
      const orgId2 = optIn2.rows[0].org_id;
      const regLocal = await dbBigint.query(
        "select * from public.hivra_brain_register_external_client($1, 'user_pglite_bigint', 'Local Machine (hivra)', 'local_cli')",
        [orgId2],
      );
      assert.ok(regLocal.rows[0]?.client_id);
      assert.ok(regLocal.rows[0]?.principal_id);
      assert.ok(regLocal.rows[0]?.nonce);
      assert.ok(regLocal.rows[0]?.expires_at);

      const linked = await dbBigint.query(
        `select i.source_event_id, e.event_id
           from public.hivra_canonical_agent_identities i
           join public.hivra_canonical_source_events e on e.event_id = i.source_event_id
          where i.user_id = 'user_pglite_bigint'`,
      );
      assert.equal(linked.rows.length, 1);
      assert.ok(BigInt(linked.rows[0].source_event_id) >= 1n);
    } finally {
      await dbBigint.close();
    }

    console.log("PASS local-cloud-sync-migration PGlite verification");
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
