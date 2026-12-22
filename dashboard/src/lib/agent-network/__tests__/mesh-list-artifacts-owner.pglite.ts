/** @jest-environment node */

import type { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: (options?: { through?: string; skip?: string[]; setup?: string }) => Promise<PGlite>;
  readMigration: (name: string) => string;
};

const MIGRATION_OWNER_FILTER = "20261222030000_mesh_list_artifacts_owner_filter.sql";

const HOSTED_SUPABASE_DEFAULTS = `
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

const TEAM_ORG_ID = "00000000-0000-4000-8000-000000000301";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000302";

const PRINCIPAL_ALICE = "00000000-0000-4000-8000-000000000311";
const PRINCIPAL_BOB = "00000000-0000-4000-8000-000000000312";
const PRINCIPAL_OTHER_ORG = "00000000-0000-4000-8000-000000000313";

const IDENTITY_ALICE = "00000000-0000-4000-8000-000000000321";
const IDENTITY_BOB = "00000000-0000-4000-8000-000000000322";
const IDENTITY_OTHER = "00000000-0000-4000-8000-000000000323";

const SOURCE_ALICE = "00000000-0000-4000-8000-000000000331";
const SOURCE_BOB = "00000000-0000-4000-8000-000000000332";
const SOURCE_OTHER = "00000000-0000-4000-8000-000000000333";

const PUBKEY_ALICE = "A".repeat(43);
const PUBKEY_BOB = "B".repeat(43);
const PUBKEY_OTHER = "C".repeat(43);

jest.setTimeout(90_000);

describe("hivra_mesh_list_artifacts SQL owner filter migration (real PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase({
      through: MIGRATION_OWNER_FILTER,
      setup: HOSTED_SUPABASE_DEFAULTS,
    });

    // Seed two orgs (team + separate tenant org) and joined principals.
    await db.query(
      `insert into public.hivra_orgs (id, kind, name, personal_owner_user_id)
       values
         ($1::uuid, 'team', 'Team Mesh Org', null),
         ($2::uuid, 'team', 'Other Tenant Org', null)`,
      [TEAM_ORG_ID, OTHER_ORG_ID],
    );

    await db.query(
      `insert into public.hivra_org_members (org_id, user_id, role)
       values
         ($1::uuid, 'user_alice', 'owner'),
         ($1::uuid, 'user_bob', 'member'),
         ($2::uuid, 'user_other', 'owner')`,
      [TEAM_ORG_ID, OTHER_ORG_ID],
    );

    const evAlice = await db.query<{ event_id: string }>(
      `insert into public.hivra_canonical_source_events (source_kind, source_id, source_operation, payload)
       values ('hivra', $1::uuid, 'insert', '{}'::jsonb)
       returning event_id::text`,
      [SOURCE_ALICE],
    );
    const evBob = await db.query<{ event_id: string }>(
      `insert into public.hivra_canonical_source_events (source_kind, source_id, source_operation, payload)
       values ('hivra', $1::uuid, 'insert', '{}'::jsonb)
       returning event_id::text`,
      [SOURCE_BOB],
    );
    const evOther = await db.query<{ event_id: string }>(
      `insert into public.hivra_canonical_source_events (source_kind, source_id, source_operation, payload)
       values ('hivra', $1::uuid, 'insert', '{}'::jsonb)
       returning event_id::text`,
      [SOURCE_OTHER],
    );

    await db.query(
      `insert into public.hivra_canonical_agent_identities (id, user_id, name, status, source_event_id)
       values
         ($1::uuid, 'user_alice', 'Alice Agent', 'active', $4::bigint),
         ($2::uuid, 'user_bob', 'Bob Agent', 'active', $5::bigint),
         ($3::uuid, 'user_other', 'Other Agent', 'active', $6::bigint)`,
      [
        IDENTITY_ALICE,
        IDENTITY_BOB,
        IDENTITY_OTHER,
        evAlice.rows[0].event_id,
        evBob.rows[0].event_id,
        evOther.rows[0].event_id,
      ],
    );

    await db.query(
      `insert into public.hivra_principals (id, org_id, agent_identity_id, owner_user_id, state, public_key, key_version, key_registered_at, joined_at)
       values
         ($1::uuid, $4::uuid, $6::uuid, 'user_alice', 'joined', $9, 1, clock_timestamp(), clock_timestamp()),
         ($2::uuid, $4::uuid, $7::uuid, 'user_bob', 'joined', $10, 1, clock_timestamp(), clock_timestamp()),
         ($3::uuid, $5::uuid, $8::uuid, 'user_other', 'joined', $11, 1, clock_timestamp(), clock_timestamp())`,
      [
        PRINCIPAL_ALICE,
        PRINCIPAL_BOB,
        PRINCIPAL_OTHER_ORG,
        TEAM_ORG_ID,
        OTHER_ORG_ID,
        IDENTITY_ALICE,
        IDENTITY_BOB,
        IDENTITY_OTHER,
        PUBKEY_ALICE,
        PUBKEY_BOB,
        PUBKEY_OTHER,
      ],
    );
  });

  afterAll(async () => {
    await db?.close();
  });

  it("double-applies cleanly and enforces single overload, RLS, search_path, index, and service_role-only grants", async () => {
    // Re-running the migration SQL must succeed idempotently (double-apply check).
    await db.exec(readMigration(MIGRATION_OWNER_FILTER));

    // Confirm RLS is enabled on public.hivra_mesh_artifacts and API roles have zero table privileges.
    const rlsRes = await db.query<{ relrowsecurity: boolean }>(
      `select c.relrowsecurity
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = 'hivra_mesh_artifacts'`,
    );
    expect(rlsRes.rows).toEqual([{ relrowsecurity: true }]);

    const tablePrivs = await db.query<{ grantee: string }>(
      `select coalesce(nullif(a.grantee, 0)::regrole::text, 'PUBLIC') as grantee
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace,
              aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
        where n.nspname = 'public'
          and c.relname = 'hivra_mesh_artifacts'
          and a.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)`,
    );
    expect(tablePrivs.rows).toEqual([]);

    // Confirm exactly one public.hivra_mesh_list_artifacts overload exists (4-arg with default NULL).
    const overloads = await db.query<{
      sig: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      anon_exec: boolean;
      auth_exec: boolean;
      svc_exec: boolean;
      public_exec: boolean;
    }>(
      `select p.oid::regprocedure::text as sig,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('anon', p.oid, 'execute') as anon_exec,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
              has_function_privilege('service_role', p.oid, 'execute') as svc_exec,
              exists (
                select 1
                  from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                 where a.grantee = 0
                   and a.privilege_type = 'EXECUTE'
              ) as public_exec
         from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname = 'hivra_mesh_list_artifacts'`,
    );
    expect(overloads.rows).toHaveLength(1);
    expect(overloads.rows[0]).toMatchObject({
      sig: "hivra_mesh_list_artifacts(uuid,text,integer,uuid)",
      prosecdef: true,
      anon_exec: false,
      auth_exec: false,
      svc_exec: true,
      public_exec: false,
    });
    expect(overloads.rows[0].proconfig).toContain("search_path=pg_catalog, pg_temp");

    // Confirm partial covering owner composite index exists.
    const idxRes = await db.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef
         from pg_indexes
        where schemaname = 'public'
          and tablename = 'hivra_mesh_artifacts'
          and indexname = 'hivra_mesh_artifacts_org_owner_created_idx'`,
    );
    expect(idxRes.rows).toHaveLength(1);
    expect(idxRes.rows[0].indexdef).toContain("artifact_id DESC");
    expect(idxRes.rows[0].indexdef).toMatch(/WHERE \(\s*status = 'ready'::text\s*\)/i);
  });

  it("prevents high-traffic team-org peers from crowding out a caller's older artifacts while keeping 3-arg callers backward-compatible", async () => {
    // Seed 3 older ready artifacts for Alice (including two sharing the exact same created_at
    // to prove deterministic artifact_id DESC tie-breaking), plus 1 pending, 1 deleted, and 1 expired.
    await db.query(
      `insert into public.hivra_mesh_artifacts (
         org_id, artifact_id, owner_principal_id, from_peer_id, thread_id,
         name, kind, content_type, size_bytes, storage_backend, status, created_at, expires_at
       ) values
         ($1::uuid, 'art_alice_old_1',  $2::uuid, 'local:alice', 'thread-a', 'alice-1.txt',  'file', 'text/plain', 10, 'inline', 'ready',   '2026-12-01T10:00:00Z', null),
         ($1::uuid, 'art_alice_old_2a', $2::uuid, 'local:alice', 'thread-b', 'alice-2a.txt', 'file', 'text/plain', 12, 'inline', 'ready',   '2026-12-01T11:00:00Z', '2099-01-01T00:00:00Z'),
         ($1::uuid, 'art_alice_old_2b', $2::uuid, 'local:alice', 'thread-b', 'alice-2b.txt', 'file', 'text/plain', 12, 'inline', 'ready',   '2026-12-01T11:00:00Z', '2099-01-01T00:00:00Z'),
         ($1::uuid, 'art_alice_pend',   $2::uuid, 'local:alice', 'thread-a', 'pending.txt',  'file', 'text/plain', 10, 'inline', 'pending', '2026-12-20T10:00:00Z', null),
         ($1::uuid, 'art_alice_del',    $2::uuid, 'local:alice', 'thread-a', 'deleted.txt',  'file', 'text/plain', 10, 'inline', 'deleted', '2026-12-20T10:30:00Z', null),
         ($1::uuid, 'art_alice_exp',    $2::uuid, 'local:alice', 'thread-a', 'expired.txt',  'file', 'text/plain', 10, 'inline', 'ready',   '2026-12-20T11:00:00Z', '2020-01-01T00:00:00Z')`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );

    // Seed 8 newer ready artifacts for Bob in the same team org (enough to completely fill limit=5).
    for (let i = 1; i <= 8; i += 1) {
      await db.query(
        `insert into public.hivra_mesh_artifacts (
           org_id, artifact_id, owner_principal_id, from_peer_id, thread_id,
           name, kind, content_type, size_bytes, storage_backend, status, created_at, expires_at
         ) values (
           $1::uuid, $2, $3::uuid, 'local:bob', 'thread-a',
           $4, 'file', 'text/plain', 16, 'inline', 'ready',
           ('2026-12-10T10:00:00Z'::timestamptz + ($5 || ' minutes')::interval), null
         )`,
        [TEAM_ORG_ID, `art_bob_new_0${i}`, PRINCIPAL_BOB, `bob-${i}.txt`, String(i)],
      );
    }

    // Seed 1 ready artifact in a separate org to assert tenant isolation.
    await db.query(
      `insert into public.hivra_mesh_artifacts (
         org_id, artifact_id, owner_principal_id, from_peer_id, thread_id,
         name, kind, content_type, size_bytes, storage_backend, status, created_at, expires_at
       ) values (
         $1::uuid, 'art_other_org_1', $2::uuid, 'local:other', 'thread-a',
         'other.txt', 'file', 'text/plain', 16, 'inline', 'ready', '2026-12-21T00:00:00Z', null
       )`,
      [OTHER_ORG_ID, PRINCIPAL_OTHER_ORG],
    );

    // 1. Legacy 3-arg positional call & 3-arg named call (p_owner_principal_id defaults to NULL):
    //    No overload ambiguity; returns top 5 newest org-wide (all Bob's — proving crowding without owner filter).
    const legacyPositional = await db.query<{ artifact_id: string }>(
      `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, 5)`,
      [TEAM_ORG_ID],
    );
    expect(legacyPositional.rows.map((r) => r.artifact_id)).toEqual([
      "art_bob_new_08",
      "art_bob_new_07",
      "art_bob_new_06",
      "art_bob_new_05",
      "art_bob_new_04",
    ]);

    const legacyNamed = await db.query<{ artifact_id: string }>(
      `select artifact_id
         from public.hivra_mesh_list_artifacts(
           p_org_id => $1::uuid,
           p_thread_id => null,
           p_limit => 5
         )`,
      [TEAM_ORG_ID],
    );
    expect(legacyNamed.rows.map((r) => r.artifact_id)).toEqual(
      legacyPositional.rows.map((r) => r.artifact_id),
    );

    // 2. Owner-scoped 4-arg call for Alice with limit=5:
    //    SQL filters owner_principal_id BEFORE LIMIT, so Alice's 3 older ready artifacts are returned
    //    with deterministic created_at DESC, artifact_id DESC order
    //    (never crowded out by Bob's 8 newer artifacts; excludes Alice's pending/deleted/expired & Bob/Other org).
    const aliceScoped = await db.query<{ artifact_id: string; owner_principal_id: string }>(
      `select artifact_id, owner_principal_id::text
         from public.hivra_mesh_list_artifacts(
           p_org_id => $1::uuid,
           p_thread_id => null,
           p_limit => 5,
           p_owner_principal_id => $2::uuid
         )`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(aliceScoped.rows).toEqual([
      { artifact_id: "art_alice_old_2b", owner_principal_id: PRINCIPAL_ALICE },
      { artifact_id: "art_alice_old_2a", owner_principal_id: PRINCIPAL_ALICE },
      { artifact_id: "art_alice_old_1", owner_principal_id: PRINCIPAL_ALICE },
    ]);

    // 2b. Verify SQL p_limit clamping (null -> 50, 0 -> 1, negative -> 1, >200 -> 200).
    const limitZero = await db.query<{ artifact_id: string }>(
      `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, 0, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(limitZero.rows.map((r) => r.artifact_id)).toEqual(["art_alice_old_2b"]);

    const limitNeg = await db.query<{ artifact_id: string }>(
      `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, -5, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(limitNeg.rows.map((r) => r.artifact_id)).toEqual(["art_alice_old_2b"]);

    const limitNull = await db.query<{ artifact_id: string }>(
      `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, null, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(limitNull.rows.map((r) => r.artifact_id)).toEqual([
      "art_alice_old_2b",
      "art_alice_old_2a",
      "art_alice_old_1",
    ]);

    const limitHuge = await db.query<{ artifact_id: string }>(
      `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, 500, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(limitHuge.rows.map((r) => r.artifact_id)).toEqual([
      "art_alice_old_2b",
      "art_alice_old_2a",
      "art_alice_old_1",
    ]);

    // 3. Combined thread + owner filter returns only Alice's ready artifact in thread-a.
    const aliceThreadA = await db.query<{ artifact_id: string }>(
      `select artifact_id
         from public.hivra_mesh_list_artifacts($1::uuid, 'thread-a', 5, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(aliceThreadA.rows.map((r) => r.artifact_id)).toEqual(["art_alice_old_1"]);

    // 4. Cross-tenant IDOR check: querying TEAM_ORG_ID with OTHER_ORG's principal (or vice versa) returns 0 rows.
    const crossTenantA = await db.query<{ artifact_id: string }>(
      `select artifact_id
         from public.hivra_mesh_list_artifacts($1::uuid, null, 50, $2::uuid)`,
      [TEAM_ORG_ID, PRINCIPAL_OTHER_ORG],
    );
    expect(crossTenantA.rows).toEqual([]);

    const crossTenantB = await db.query<{ artifact_id: string }>(
      `select artifact_id
         from public.hivra_mesh_list_artifacts($1::uuid, null, 50, $2::uuid)`,
      [OTHER_ORG_ID, PRINCIPAL_ALICE],
    );
    expect(crossTenantB.rows).toEqual([]);

    // 5. Explicit 4-arg p_owner_principal_id => null matches org-wide listing.
    const explicitNull = await db.query<{ artifact_id: string }>(
      `select artifact_id
         from public.hivra_mesh_list_artifacts(
           p_org_id => $1::uuid,
           p_thread_id => null,
           p_limit => 5,
           p_owner_principal_id => null
         )`,
      [TEAM_ORG_ID],
    );
    expect(explicitNull.rows.map((r) => r.artifact_id)).toEqual(
      legacyPositional.rows.map((r) => r.artifact_id),
    );

    // 6. Runtime role execution enforcement: anon and authenticated are denied, service_role succeeds.
    for (const deniedRole of ["anon", "authenticated"] as const) {
      await db.exec("begin");
      try {
        await db.exec(`set local role ${deniedRole}`);
        await expect(
          db.query(
            `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, 5, $2::uuid)`,
            [TEAM_ORG_ID, PRINCIPAL_ALICE],
          ),
        ).rejects.toThrow(/permission denied/i);
      } finally {
        await db.exec("rollback");
      }
    }

    await db.exec("begin");
    try {
      await db.exec("set local role service_role");
      const svcRows = await db.query<{ artifact_id: string }>(
        `select artifact_id from public.hivra_mesh_list_artifacts($1::uuid, null, 5, $2::uuid)`,
        [TEAM_ORG_ID, PRINCIPAL_ALICE],
      );
      expect(svcRows.rows.map((r) => r.artifact_id)).toEqual([
        "art_alice_old_2b",
        "art_alice_old_2a",
        "art_alice_old_1",
      ]);
    } finally {
      await db.exec("rollback");
    }
  });
});
