/** @jest-environment node */

import fs from "node:fs";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase } = require("../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: (opts?: {
    through?: string;
    skip?: string[];
    setup?: string;
  }) => Promise<{
    query: <T = Record<string, unknown>>(
      sql: string,
      params?: unknown[]
    ) => Promise<{ rows: T[] }>;
    exec: (sql: string) => Promise<unknown>;
    close: () => Promise<void>;
  }>;
};

const MIGRATION_PATH = path.resolve(
  __dirname,
  "../supabase/migrations/20261222190000_redteam_surface2_search_path_and_revokes.sql"
);

const PINNED_HELPERS = [
  "holder_admission_normalize_host_id",
  "holder_admission_tier_resources",
  "holder_hivra_size",
  "holder_hermes_allocated",
  "normalize_proxmox_capacity_scope_id",
];

const BACKFILLED_TABLES = [
  "hivra_lab_enrollments",
  "hivra_status_incidents",
  "user_pool_preferences",
  "web_push_subscriptions",
];

const HOSTED_SUPABASE_DEFAULTS = `
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

describe("Red-Team Surface 2 migration hardening (20261222190000)", () => {
  let db: Awaited<ReturnType<typeof openMigratedDatabase>>;

  beforeAll(async () => {
    db = await openMigratedDatabase({ setup: HOSTED_SUPABASE_DEFAULTS });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
  });

  it("pins SET search_path = '' on all 5 SECURITY INVOKER helpers and preserves exact runtime behavior", async () => {
    const meta = await db.query<{
      proname: string;
      proconfig: string[] | null;
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
    }>(
      `select p.proname,
              p.proconfig,
              has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
              has_function_privilege('service_role', p.oid, 'EXECUTE') as service_exec
         from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname = any($1::text[])
        order by p.proname`,
      [PINNED_HELPERS]
    );

    expect(meta.rows.map((r) => r.proname)).toEqual([...PINNED_HELPERS].sort());
    for (const row of meta.rows) {
      expect(row.proconfig).toContain('search_path=""');
      expect(row.anon_exec).toBe(false);
      expect(row.auth_exec).toBe(false);
      expect(row.service_exec).toBe(true);
    }

    // Execute every helper under an explicit empty caller search_path as well
    // to verify zero unqualified dependency breaks at runtime.
    await db.exec("begin; set local search_path = '';");
    try {
      const hostNorm = await db.query<{ out: string | null }>(
        "select public.holder_admission_normalize_host_id(' PVE-11.local ') as out"
      );
      expect(hostNorm.rows[0]?.out).toBe("pve_11_local");

      const tierCmd = await db.query<{ cpu: string; ram_mb: number }>(
        "select cpu::text as cpu, ram_mb from public.holder_admission_tier_resources('command')"
      );
      expect(tierCmd.rows).toEqual([{ cpu: "16", ram_mb: 32768 }]);

      const tierPower = await db.query<{ cpu: string; ram_mb: number }>(
        "select cpu::text as cpu, ram_mb from public.holder_admission_tier_resources('power')"
      );
      expect(tierPower.rows).toEqual([{ cpu: "4", ram_mb: 8192 }]);

      const size = await db.query<{ cpu: string; ram_mb: string }>(
        `select cpu::text as cpu, ram_mb::text as ram_mb
           from public.holder_hivra_size(2, 4, 'resize', '{"cpu": 4, "ram": 8}'::jsonb)`
      );
      expect(size.rows).toEqual([{ cpu: "4", ram_mb: "8192" }]);

      const allocTrue = await db.query<{ out: boolean }>(
        "select public.holder_hermes_allocated('running', 'active') as out"
      );
      const allocFalse = await db.query<{ out: boolean }>(
        "select public.holder_hermes_allocated('deleted', 'deleted') as out"
      );
      expect(allocTrue.rows[0]?.out).toBe(true);
      expect(allocFalse.rows[0]?.out).toBe(false);

      const scopeNorm = await db.query<{ out: string | null }>(
        "select public.normalize_proxmox_capacity_scope_id(' PVE-11 / East ') as out"
      );
      expect(scopeNorm.rows[0]?.out).toBe("pve_11_east");
    } finally {
      await db.exec("commit;");
    }
  });

  it("enforces RLS and explicit service_role-only grants on the 4 backfilled tables", async () => {
    const tables = await db.query<{
      relname: string;
      relrowsecurity: boolean;
      anon_sel: boolean;
      auth_sel: boolean;
      public_sel: boolean;
      service_sel: boolean;
      service_ins: boolean;
    }>(
      `select c.relname,
              c.relrowsecurity,
              has_table_privilege('anon', c.oid, 'SELECT') as anon_sel,
              has_table_privilege('authenticated', c.oid, 'SELECT') as auth_sel,
              has_table_privilege('public', c.oid, 'SELECT') as public_sel,
              has_table_privilege('service_role', c.oid, 'SELECT') as service_sel,
              has_table_privilege('service_role', c.oid, 'INSERT') as service_ins
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = any($1::text[])
        order by c.relname`,
      [BACKFILLED_TABLES]
    );

    expect(tables.rows.map((r) => r.relname)).toEqual(BACKFILLED_TABLES);
    for (const row of tables.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.anon_sel).toBe(false);
      expect(row.auth_sel).toBe(false);
      expect(row.public_sel).toBe(false);
      expect(row.service_sel).toBe(true);
      expect(row.service_ins).toBe(true);
    }
  });

  it("idempotently retires the 2 unused legacy managed_venice rate-limit functions when present", async () => {
    await db.exec(`
      create or replace function public.managed_venice_check_and_increment_user_rate_limit(
        p_user_id text,
        p_bucket_start timestamptz,
        p_window_start timestamptz,
        p_limit integer
      ) returns jsonb language plpgsql as $$
      begin
        return jsonb_build_object('allowed', true);
      end;
      $$;

      create or replace function public.managed_venice_cleanup_user_rate_limit_buckets(
        p_cutoff timestamptz
      ) returns integer language plpgsql as $$
      begin
        return 0;
      end;
      $$;
    `);

    const before = await db.query<{ proname: string }>(
      `select proname from pg_proc
        where pronamespace = 'public'::regnamespace
          and proname in (
            'managed_venice_check_and_increment_user_rate_limit',
            'managed_venice_cleanup_user_rate_limit_buckets'
          )
        order by proname`
    );
    expect(before.rows).toHaveLength(2);

    const migrationSql = fs.readFileSync(MIGRATION_PATH, "utf8");
    await db.exec(`begin; ${migrationSql} commit;`);

    const after = await db.query<{ proname: string }>(
      `select proname from pg_proc
        where pronamespace = 'public'::regnamespace
          and proname in (
            'managed_venice_check_and_increment_user_rate_limit',
            'managed_venice_cleanup_user_rate_limit_buckets'
          )`
    );
    expect(after.rows).toEqual([]);

    // Re-running when absent is a clean no-op.
    await db.exec(`begin; ${migrationSql} commit;`);
  });
});
