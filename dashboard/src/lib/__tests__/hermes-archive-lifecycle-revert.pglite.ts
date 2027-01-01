/** @jest-environment node */

import type { PGlite } from "@electric-sql/pglite";

import {
  ALLOWED_TRANSITIONS,
  canTransitionInstanceLifecycle,
  type StoredLifecycleState,
} from "@/lib/instance-lifecycle";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: (options?: { through?: string; skip?: string[]; setup?: string }) => Promise<PGlite>;
  readMigration: (name: string) => string;
};

const REVERT_MIGRATION = "20270101090000_allow_pending_deletion_to_cold_archived_revert.sql";

const HOSTED_SUPABASE_DEFAULTS = `
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

const INSTANCE_REVERT_EXPLICIT = "00000000-0000-4000-8000-000000001921";
const INSTANCE_REVERT_FOLLOW = "00000000-0000-4000-8000-000000001928";
const INSTANCE_WATCH_CALIBRATION = "00000000-0000-4000-8000-000000001929";
const INSTANCE_PURGE_IN_FLIGHT = "00000000-0000-4000-8000-000000001922";
const INSTANCE_REENCRYPT_IN_FLIGHT = "00000000-0000-4000-8000-000000001923";
const INSTANCE_COLD_REENCRYPT = "00000000-0000-4000-8000-000000001924";
const INSTANCE_INVALID_TARGETS = "00000000-0000-4000-8000-000000001925";
const INSTANCE_OWNER_DELETE = "00000000-0000-4000-8000-000000001926";
const INSTANCE_RESTORE_OK = "00000000-0000-4000-8000-000000001927";

jest.setTimeout(90_000);

describe("hermes_instance_lifecycle_allowed pending_deletion -> cold_archived revert (real PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase({
      through: REVERT_MIGRATION,
      setup: HOSTED_SUPABASE_DEFAULTS,
    });
    // Re-applying the migration must be idempotent and preserve grants/search_path.
    await db.exec(readMigration(REVERT_MIGRATION));
  });

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(async () => {
    await db.exec(`
      delete from public.ops_events where source = 'lifecycle-transition-watch';
      delete from public.hermes_instances where user_id = 'user_retention_1920';
    `);
  });

  async function runAsRole<T>(
    role: "service_role" | "anon" | "authenticated",
    fn: () => Promise<T>,
  ): Promise<T> {
    await db.exec("begin");
    try {
      await db.exec(`set local role ${role}`);
      const result = await fn();
      await db.exec("commit");
      return result;
    } catch (err) {
      await db.exec("rollback");
      throw err;
    }
  }

  async function expectServiceRoleError(
    code: string,
    sql: string,
    params: unknown[],
  ): Promise<void> {
    await expect(runAsRole("service_role", () => db.query(sql, params))).rejects.toMatchObject({
      code,
    });
  }

  async function seedArchiveRow(params: {
    id: string;
    lifecycleState: "pending_deletion" | "cold_archived" | "deleted";
    status?: string;
    lifecycleSubstate?: string | null;
    scheduledDeletionAt?: string | null;
    archiveUri?: string | null;
  }) {
    const uri =
      params.archiveUri === undefined
        ? `sftp://storage.example/archives/${params.id}.tar.zst.age`
        : params.archiveUri;
    await db.query(
      `insert into public.hermes_instances (
         id,
         user_id,
         name,
         status,
         lifecycle_state,
         lifecycle_substate,
         archive_uri,
         archive_sha256,
         archived_at,
         scheduled_deletion_at,
         proxmox_vmid
       )
       values (
         $1::uuid,
         'user_retention_1920',
         'archived-agent',
         $2,
         $3,
         $4,
         $5,
         repeat('a', 64),
         now() - interval '35 days',
         $6::timestamptz,
         null
       )`,
      [
        params.id,
        params.status ?? "stopped",
        params.lifecycleState,
        params.lifecycleSubstate ?? null,
        uri,
        params.scheduledDeletionAt === undefined
          ? "2026-12-31T00:00:00.000Z"
          : params.scheduledDeletionAt,
      ],
    );
  }

  it("allows service_role paid-entitlement revert from pending_deletion -> cold_archived (with and without explicit status) and emits zero watch warnings", async () => {
    await seedArchiveRow({
      id: INSTANCE_REVERT_EXPLICIT,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: null,
    });
    await seedArchiveRow({
      id: INSTANCE_REVERT_FOLLOW,
      lifecycleState: "pending_deletion",
      status: "error",
      lifecycleSubstate: null,
    });
    await seedArchiveRow({
      id: INSTANCE_WATCH_CALIBRATION,
      lifecycleState: "deleted",
      status: "deleted",
      lifecycleSubstate: null,
      scheduledDeletionAt: null,
      archiveUri: null,
    });

    // Calibrate the watch trigger so our count === '0' assertion below is non-vacuous:
    // a disallowed non-archive transition (deleted -> active) must record an ops_events row.
    await runAsRole("service_role", () =>
      db.query(
        `update public.hermes_instances
            set lifecycle_state = 'active'
          where id = $1::uuid`,
        [INSTANCE_WATCH_CALIBRATION],
      ),
    );
    const calibratedWatch = await db.query<{ count: string }>(
      `select count(*)::text as count
         from public.ops_events
        where source = 'lifecycle-transition-watch'
          and instance_id = $1`,
      [INSTANCE_WATCH_CALIBRATION],
    );
    expect(calibratedWatch.rows[0]?.count).toBe("1");

    // Verify the full 12x12 StoredLifecycleState matrix in Postgres matches TS canTransitionInstanceLifecycle.
    const allStates = Object.keys(ALLOWED_TRANSITIONS) as StoredLifecycleState[];
    const matrixRes = await runAsRole("service_role", () =>
      db.query<{ from_state: StoredLifecycleState; to_state: StoredLifecycleState; allowed: boolean }>(
        `select f as from_state, t as to_state,
                public.hermes_instance_lifecycle_allowed(f, t) as allowed
           from unnest($1::text[]) as f
          cross join unnest($1::text[]) as t`,
        [allStates],
      ),
    );
    expect(matrixRes.rows).toHaveLength(allStates.length * allStates.length);
    for (const { from_state, to_state, allowed } of matrixRes.rows) {
      expect({
        from_state,
        to_state,
        allowed,
      }).toEqual({
        from_state,
        to_state,
        allowed: canTransitionInstanceLifecycle(from_state, to_state),
      });
    }

    // 1. Explicit status + CAS lifecycle_substate IS NULL revert (and round-trip back to pending_deletion).
    const explicitUpd = await runAsRole("service_role", () =>
      db.query<{
        id: string;
        status: string;
        lifecycle_state: string;
        scheduled_deletion_at: string | null;
        archive_uri: string | null;
      }>(
        `update public.hermes_instances
            set status = 'stopped',
                lifecycle_state = 'cold_archived',
                scheduled_deletion_at = null,
                last_lifecycle_transition_at = now()
          where id = $1::uuid
            and lifecycle_state = 'pending_deletion'
            and lifecycle_substate is null
            and deleted_at is null
          returning id::text, status, lifecycle_state, scheduled_deletion_at, archive_uri`,
        [INSTANCE_REVERT_EXPLICIT],
      ),
    );
    expect(explicitUpd.rows).toHaveLength(1);
    expect(explicitUpd.rows[0]).toMatchObject({
      id: INSTANCE_REVERT_EXPLICIT,
      status: "stopped",
      lifecycle_state: "cold_archived",
      scheduled_deletion_at: null,
    });
    expect(explicitUpd.rows[0]?.archive_uri).toContain(INSTANCE_REVERT_EXPLICIT);

    // Round-trip cold_archived -> pending_deletion -> cold_archived remains valid.
    await runAsRole("service_role", () =>
      db.query(
        `update public.hermes_instances
            set lifecycle_state = 'pending_deletion',
                scheduled_deletion_at = now() + interval '7 days'
          where id = $1::uuid
            and lifecycle_state = 'cold_archived'
            and lifecycle_substate is null`,
        [INSTANCE_REVERT_EXPLICIT],
      ),
    );
    await runAsRole("service_role", () =>
      db.query(
        `update public.hermes_instances
            set lifecycle_state = 'cold_archived',
                scheduled_deletion_at = null
          where id = $1::uuid
            and lifecycle_state = 'pending_deletion'
            and lifecycle_substate is null`,
        [INSTANCE_REVERT_EXPLICIT],
      ),
    );

    // 2. Revert omitting status exercises hermes_instances_follow_lifecycle status sync.
    const followUpd = await runAsRole("service_role", () =>
      db.query<{ status: string; lifecycle_state: string; scheduled_deletion_at: string | null }>(
        `update public.hermes_instances
            set lifecycle_state = 'cold_archived',
                scheduled_deletion_at = null,
                last_lifecycle_transition_at = now()
          where id = $1::uuid
            and lifecycle_state = 'pending_deletion'
          returning status, lifecycle_state, scheduled_deletion_at`,
        [INSTANCE_REVERT_FOLLOW],
      ),
    );
    expect(followUpd.rows).toEqual([
      {
        status: "stopped",
        lifecycle_state: "cold_archived",
        scheduled_deletion_at: null,
      },
    ]);

    const watchEvents = await db.query<{ count: string }>(
      `select count(*)::text as count
         from public.ops_events
        where source = 'lifecycle-transition-watch'
          and instance_id in ($1, $2)`,
      [INSTANCE_REVERT_EXPLICIT, INSTANCE_REVERT_FOLLOW],
    );
    expect(watchEvents.rows[0]?.count).toBe("0");
  });

  it("still blocks service_role transitions during retention_archive_purge or cold_archive_reencrypt", async () => {
    await seedArchiveRow({
      id: INSTANCE_PURGE_IN_FLIGHT,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: "retention_archive_purge",
    });
    await seedArchiveRow({
      id: INSTANCE_REENCRYPT_IN_FLIGHT,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: "cold_archive_reencrypt",
    });
    await seedArchiveRow({
      id: INSTANCE_COLD_REENCRYPT,
      lifecycleState: "cold_archived",
      lifecycleSubstate: "cold_archive_reencrypt",
      scheduledDeletionAt: null,
    });

    // Even when a writer omits the lifecycle_substate IS NULL CAS filter, the DB trigger must block it.
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances
          set lifecycle_state = 'cold_archived',
              scheduled_deletion_at = null
        where id = $1::uuid`,
      [INSTANCE_PURGE_IN_FLIGHT],
    );
    // retention_archive_purge -> deleted while archive_uri is still non-null must also fail.
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances
          set lifecycle_state = 'deleted'
        where id = $1::uuid`,
      [INSTANCE_PURGE_IN_FLIGHT],
    );
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances
          set lifecycle_state = 'cold_archived',
              scheduled_deletion_at = null
        where id = $1::uuid`,
      [INSTANCE_REENCRYPT_IN_FLIGHT],
    );
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances
          set lifecycle_state = 'pending_deletion'
        where id = $1::uuid`,
      [INSTANCE_COLD_REENCRYPT],
    );

    // Completing retention_archive_purge -> deleted with cleared archive_uri still succeeds.
    const purged = await runAsRole("service_role", () =>
      db.query<{ lifecycle_state: string; archive_uri: string | null }>(
        `update public.hermes_instances
            set lifecycle_state = 'deleted',
                lifecycle_substate = null,
                archive_uri = null
          where id = $1::uuid
          returning lifecycle_state, archive_uri`,
        [INSTANCE_PURGE_IN_FLIGHT],
      ),
    );
    expect(purged.rows).toEqual([{ lifecycle_state: "deleted", archive_uri: null }]);
  });

  it("preserves all forbidden pending_deletion transitions, non-null archive_uri delete guard, and owner_archive_delete protections under service_role", async () => {
    await seedArchiveRow({
      id: INSTANCE_INVALID_TARGETS,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: null,
    });
    await seedArchiveRow({
      id: INSTANCE_OWNER_DELETE,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: null,
    });
    await seedArchiveRow({
      id: INSTANCE_RESTORE_OK,
      lifecycleState: "pending_deletion",
      lifecycleSubstate: null,
    });

    // Disallowed lifecycle_state targets from pending_deletion.
    for (const badState of [
      "pending",
      "provisioning",
      "active",
      "paused",
      "suspended",
      "archiving",
      "failed",
    ]) {
      await expectServiceRoleError(
        "23514",
        `update public.hermes_instances set lifecycle_state = $1 where id = $2::uuid`,
        [badState, INSTANCE_INVALID_TARGETS],
      );
    }

    // pending_deletion -> deleted is in the allowlist but blocked while archive_uri IS NOT NULL.
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances set lifecycle_state = 'deleted' where id = $1::uuid`,
      [INSTANCE_INVALID_TARGETS],
    );

    // pending_deletion -> restoring remains allowed.
    const restoring = await runAsRole("service_role", () =>
      db.query<{ lifecycle_state: string }>(
        `update public.hermes_instances
            set lifecycle_state = 'restoring'
          where id = $1::uuid
          returning lifecycle_state`,
        [INSTANCE_RESTORE_OK],
      ),
    );
    expect(restoring.rows).toEqual([{ lifecycle_state: "restoring" }]);

    // pending_deletion -> deleting (owner_archive_delete) still forbids reverting or deleting with archive_uri intact.
    await runAsRole("service_role", () =>
      db.query(
        `update public.hermes_instances
            set lifecycle_state = 'deleting',
                lifecycle_substate = 'owner_archive_delete'
          where id = $1::uuid`,
        [INSTANCE_OWNER_DELETE],
      ),
    );
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances set lifecycle_state = 'cold_archived' where id = $1::uuid`,
      [INSTANCE_OWNER_DELETE],
    );
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances set lifecycle_state = 'failed' where id = $1::uuid`,
      [INSTANCE_OWNER_DELETE],
    );
    await expectServiceRoleError(
      "23514",
      `update public.hermes_instances set lifecycle_state = 'deleted' where id = $1::uuid`,
      [INSTANCE_OWNER_DELETE],
    );
    const deleted = await runAsRole("service_role", () =>
      db.query<{ lifecycle_state: string }>(
        `update public.hermes_instances
            set lifecycle_state = 'deleted',
                lifecycle_substate = null,
                archive_uri = null
          where id = $1::uuid
          returning lifecycle_state`,
        [INSTANCE_OWNER_DELETE],
      ),
    );
    expect(deleted.rows).toEqual([{ lifecycle_state: "deleted" }]);
  });

  it("enforces immutable search_path, RLS, and runtime service_role-only execute privileges on hermes_instance_lifecycle_allowed", async () => {
    const fnMeta = await db.query<{
      provolatile: string;
      proconfig: string[] | null;
      public_exec: boolean;
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
    }>(`
      select
        p.provolatile::text as provolatile,
        p.proconfig,
        has_function_privilege('public', p.oid, 'EXECUTE') as public_exec,
        has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
        has_function_privilege('service_role', p.oid, 'EXECUTE') as service_exec
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = 'hermes_instance_lifecycle_allowed'
    `);
    expect(fnMeta.rows).toHaveLength(1);
    expect(fnMeta.rows[0]).toMatchObject({
      provolatile: "i",
      public_exec: false,
      anon_exec: false,
      auth_exec: false,
      service_exec: true,
    });
    expect(fnMeta.rows[0]?.proconfig).toContain('search_path=""');

    // Runtime ACL enforcement: anon and authenticated receive permission denied (42501).
    for (const role of ["anon", "authenticated"] as const) {
      await expect(
        runAsRole(role, () =>
          db.query(`select public.hermes_instance_lifecycle_allowed('pending_deletion', 'cold_archived')`),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }

    const tableMeta = await db.query<{
      rls: boolean;
      anon_upd: boolean;
      auth_upd: boolean;
    }>(`
      select
        c.relrowsecurity as rls,
        has_table_privilege('anon', 'public.hermes_instances', 'UPDATE') as anon_upd,
        has_table_privilege('authenticated', 'public.hermes_instances', 'UPDATE') as auth_upd
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = 'hermes_instances'
    `);
    expect(tableMeta.rows).toEqual([
      {
        rls: true,
        anon_upd: false,
        auth_upd: false,
      },
    ]);
  });
});
