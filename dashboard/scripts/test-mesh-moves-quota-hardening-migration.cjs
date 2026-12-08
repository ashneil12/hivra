const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const MIGRATIONS_DIR = path.resolve(__dirname, "../supabase/migrations");
const B1_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261008100000_agent_network_identity_policy.sql"), "utf8");
const TIER_A_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261201100000_shared_memory_tier_a.sql"), "utf8");
const WORKFLOWS_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261201110000_shared_memory_workflows_and_apps.sql"), "utf8");
const SYNC_MESH_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261204190000_local_cloud_agent_sync_and_mesh.sql"), "utf8");
const QUOTA_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261204081500_launch_quota_advisory_lock.sql"), "utf8");
const HARDENING_SQL = fs.readFileSync(path.join(MIGRATIONS_DIR, "20261208162000_mesh_moves_quota_and_search_path_hardening.sql"), "utf8");

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
      end $$;
      create table public.hivra_canonical_agent_identities (
        id uuid primary key,
        user_id text not null,
        unique (id, user_id)
      );
      create table public.hivra_instances (
        id uuid primary key,
        user_id text not null
      );
      create table public.hivra_account_responsibilities (
        id uuid primary key default gen_random_uuid(),
        user_id text not null,
        category text not null,
        scope text not null,
        summary text not null,
        actor text not null,
        evidence text,
        created_at timestamptz not null default now()
      );
      create table public.hermes_subscriptions (
        id uuid primary key default gen_random_uuid(),
        user_id text not null,
        plan text not null,
        status text not null,
        instance_limit integer not null,
        grace_period_ends_at timestamptz
      );
      create table public.token_tier_qualifications (
        user_id text not null,
        tier text not null,
        currently_eligible boolean not null
      );
      create table public.hermes_instances (
        id uuid primary key default gen_random_uuid(),
        user_id text not null,
        product_surface text default 'hermesos',
        status text default 'provisioning',
        lifecycle_state text default 'active',
        deleted_at timestamptz
      );
      -- Synthetic SECURITY DEFINER function with bare search_path = public
      create function public.test_bare_search_path_fn() returns int
      language sql security definer set search_path = public as 'select 1';
    `);

    await db.exec(B1_SQL);
    await db.exec(TIER_A_SQL);
    await db.exec(WORKFLOWS_SQL);
    await db.exec(SYNC_MESH_SQL);
    await db.exec(QUOTA_SQL);

    // Apply hardening migration twice to verify idempotency
    await db.exec(HARDENING_SQL);
    await db.exec(HARDENING_SQL);

    // 1. Verify bare search_path = public was upgraded to include pg_temp
    const sp = await db.query(
      "select proconfig from pg_proc where proname = 'test_bare_search_path_fn'"
    );
    assert.ok(
      (sp.rows[0]?.proconfig || []).some((c) => c.toLowerCase().includes("pg_temp")),
      "Expected test_bare_search_path_fn to have pg_temp in search_path"
    );

    // 2. Register 3 principals in an org
    const orgId = (await db.query("select public.hivra_brain_opt_in_personal('user_hard_1', '2026-12-01-v1', true) as org_id")).rows[0].org_id;
    const pA = (await db.query("select principal_id from public.hivra_brain_register_external_client($1, 'user_hard_1', 'Agent A', 'claude_code')", [orgId])).rows[0].principal_id;
    const pB = (await db.query("select principal_id from public.hivra_brain_register_external_client($1, 'user_hard_1', 'Agent B', 'codex')", [orgId])).rows[0].principal_id;
    const pC = (await db.query("select principal_id from public.hivra_brain_register_external_client($1, 'user_hard_1', 'Agent C', 'cursor')", [orgId])).rows[0].principal_id;

    // 3. Cross-principal message_id replay must raise HN409 instead of leaking Agent A's message
    const msgId = "00000000-0000-4000-8000-000000000901";
    await db.query(
      `select * from public.hivra_mesh_enqueue_message(
        $1, $2, 'thread-secret', $3, $4, 'peer:a', 'peer:b',
        'note', 'inbox', 0, 'trace-a', 'top secret note', '[]'::jsonb, 900, 60
      )`,
      [orgId, msgId, pA, pB]
    );
    // Same sender & recipient is still idempotent
    const sameEdge = await db.query(
      `select body_md from public.hivra_mesh_enqueue_message(
        $1, $2, 'thread-secret', $3, $4, 'peer:a', 'peer:b',
        'note', 'inbox', 0, 'trace-a', 'top secret note', '[]'::jsonb, 900, 60
      )`,
      [orgId, msgId, pA, pB]
    );
    assert.equal(sameEdge.rows[0].body_md, "top secret note");

    // Different sender trying to probe msgId is rejected with HN409
    await assert.rejects(
      () =>
        db.query(
          `select * from public.hivra_mesh_enqueue_message(
            $1, $2, 'thread-probe', $3, $4, 'peer:c', 'peer:b',
            'note', 'inbox', 0, 'trace-c', 'probe', '[]'::jsonb, 900, 60
          )`,
          [orgId, msgId, pC, pB]
        ),
      /another peer edge/
    );

    // 4. Acking terminal answered message back to delivered must reject with HN409
    await db.query("select * from public.hivra_mesh_ack_message($1, $2, $3, 'answered')", [orgId, msgId, pB]);
    // Same terminal status is idempotent
    const idemAck = await db.query("select status from public.hivra_mesh_ack_message($1, $2, $3, 'answered')", [orgId, msgId, pB]);
    assert.equal(idemAck.rows[0].status, "answered");
    await assert.rejects(
      () => db.query("select * from public.hivra_mesh_ack_message($1, $2, $3, 'delivered')", [orgId, msgId, pB]),
      /terminal message status/
    );

    // 5. Moves cannot regress from active back to preparing, nor resurrect from failed
    const moveId = "00000000-0000-4000-8000-000000000902";
    await db.query(
      `select * from public.hivra_moves_create(
        $1, $2, 'user_hard_1', $3, 'local_to_cloud', 'transfer', 'claude-code',
        'comp-1', 'git_patch_bundle', 'native_resume', '{}'::jsonb, null, null, 900
      )`,
      [orgId, moveId, pA]
    );
    await db.query("select * from public.hivra_moves_update_state($1, $2, 'active')", [orgId, moveId]);
    await assert.rejects(
      () => db.query("select * from public.hivra_moves_update_state($1, $2, 'preparing')", [orgId, moveId]),
      /cannot regress active move/
    );
    await db.query("select * from public.hivra_moves_update_state($1, $2, 'rolled_back')", [orgId, moveId]);
    await assert.rejects(
      () => db.query("select * from public.hivra_moves_update_state($1, $2, 'active')", [orgId, moveId]),
      /cannot transition terminal move/
    );

    // 6. Command holder tier (40) is honored when hermes_subscriptions has a free fallback row
    await db.query("insert into public.hermes_subscriptions (user_id, plan, status, instance_limit) values ('user_cmd', 'free', 'active', 1)");
    await db.query("insert into public.token_tier_qualifications (user_id, tier, currently_eligible) values ('user_cmd', 'command', true)");
    await db.query("insert into public.hermes_instances (user_id) values ('user_cmd'), ('user_cmd')");
    const cnt = await db.query("select count(*)::int as c from public.hermes_instances where user_id = 'user_cmd'");
    assert.equal(cnt.rows[0].c, 2);

    console.log("PASS mesh-moves-quota-hardening-migration PGlite verification");
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
