/** @jest-environment node */

import type { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: (options?: { through?: string; skip?: string[]; setup?: string }) => Promise<PGlite>;
  readMigration: (name: string) => string;
};

const TARGET_MIGRATION = "20270102050000_cloud_infra_startup_and_capacity_history.sql";

const HOSTED_SUPABASE_DEFAULTS = `
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
`;

const OPEN_ID_1 = "00000000-0000-4000-8000-000000002041";
const OPEN_ID_2 = "00000000-0000-4000-8000-000000002042";
const OPEN_ID_3 = "00000000-0000-4000-8000-000000002043";
const AGENT_ID_1 = "00000000-0000-4000-8000-000000002048";
const SANDBOX_ID_1 = "00000000-0000-4000-8000-000000002049";

jest.setTimeout(90_000);

describe("cloud infra append-only startup & hourly host capacity history (real PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase({
      through: TARGET_MIGRATION,
      setup: HOSTED_SUPABASE_DEFAULTS,
    });
    // Re-applying the migration must be idempotent and preserve RLS, grants, and search_path.
    await db.exec(readMigration(TARGET_MIGRATION));
  });

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(async () => {
    await db.exec(`
      delete from public.proxmox_host_capacity_history;
      delete from public.sandbox_startup_events;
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

  it("enforces RLS, pinned search_path, and strict service_role-only privileges across tables, sequence, and RPCs", async () => {
    const tables = await db.query<{
      relname: string;
      rls: boolean;
      pub_sel: boolean;
      anon_sel: boolean;
      auth_sel: boolean;
      anon_ins: boolean;
      auth_ins: boolean;
      service_sel: boolean;
      service_ins: boolean;
    }>(`
      select
        c.relname,
        c.relrowsecurity as rls,
        has_table_privilege('public', c.oid, 'SELECT') as pub_sel,
        has_table_privilege('anon', c.oid, 'SELECT') as anon_sel,
        has_table_privilege('authenticated', c.oid, 'SELECT') as auth_sel,
        has_table_privilege('anon', c.oid, 'INSERT') as anon_ins,
        has_table_privilege('authenticated', c.oid, 'INSERT') as auth_ins,
        has_table_privilege('service_role', c.oid, 'SELECT') as service_sel,
        has_table_privilege('service_role', c.oid, 'INSERT') as service_ins
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in ('proxmox_host_capacity_history', 'sandbox_startup_events')
      order by c.relname
    `);
    expect(tables.rows).toEqual([
      {
        relname: "proxmox_host_capacity_history",
        rls: true,
        pub_sel: false,
        anon_sel: false,
        auth_sel: false,
        anon_ins: false,
        auth_ins: false,
        service_sel: true,
        service_ins: true,
      },
      {
        relname: "sandbox_startup_events",
        rls: true,
        pub_sel: false,
        anon_sel: false,
        auth_sel: false,
        anon_ins: false,
        auth_ins: false,
        service_sel: true,
        service_ins: true,
      },
    ]);

    const seq = await db.query<{
      pub_usage: boolean;
      anon_usage: boolean;
      auth_usage: boolean;
      service_usage: boolean;
    }>(`
      select
        has_sequence_privilege('public', 'public.sandbox_startup_events_id_seq', 'USAGE') as pub_usage,
        has_sequence_privilege('anon', 'public.sandbox_startup_events_id_seq', 'USAGE') as anon_usage,
        has_sequence_privilege('authenticated', 'public.sandbox_startup_events_id_seq', 'USAGE') as auth_usage,
        has_sequence_privilege('service_role', 'public.sandbox_startup_events_id_seq', 'USAGE') as service_usage
    `);
    expect(seq.rows).toEqual([
      {
        pub_usage: false,
        anon_usage: false,
        auth_usage: false,
        service_usage: true,
      },
    ]);

    const fns = await db.query<{
      proname: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      pub_exec: boolean;
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
    }>(`
      select
        p.proname,
        p.prosecdef,
        p.proconfig,
        has_function_privilege('public', p.oid, 'EXECUTE') as pub_exec,
        has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
        has_function_privilege('service_role', p.oid, 'EXECUTE') as service_exec
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in (
          'record_proxmox_host_capacity_sample',
          'prune_proxmox_host_capacity_history',
          'record_sandbox_startup_event',
          'prune_sandbox_startup_events'
        )
      order by p.proname
    `);
    expect(fns.rows).toHaveLength(4);
    for (const fn of fns.rows) {
      expect(fn).toMatchObject({
        prosecdef: true,
        pub_exec: false,
        anon_exec: false,
        auth_exec: false,
        service_exec: true,
      });
      expect(fn.proconfig).toContain("search_path=pg_catalog, pg_temp");
    }

    // Runtime permission enforcement: anon and authenticated fail closed with 42501.
    for (const role of ["anon", "authenticated"] as const) {
      await expect(
        runAsRole(role, () => db.query(`select * from public.proxmox_host_capacity_history`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () =>
          db.query(
            `insert into public.proxmox_host_capacity_history (host_id, bucket_hour, worst_level, can_admit_standard, mem_total_mb, min_mem_available_mb, peak_ram_used_pct, peak_oversubscription_ratio)
             values ('node-a', '2027-01-02T12:00:00Z', 'ok', true, 128000, 64000, 50, 0.5)`,
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`update public.proxmox_host_capacity_history set worst_level = 'warn'`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`delete from public.proxmox_host_capacity_history`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`select * from public.sandbox_startup_events`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () =>
          db.query(
            `insert into public.sandbox_startup_events (open_id, agent_id, runtime_kind, trigger_kind, outcome)
             values ($1::uuid, $2::uuid, 'kvm', 'wake', 'ready')`,
            [OPEN_ID_1, AGENT_ID_1],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`update public.sandbox_startup_events set outcome = 'failed'`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`delete from public.sandbox_startup_events`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`select nextval('public.sandbox_startup_events_id_seq')`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () =>
          db.query(
            `select public.record_proxmox_host_capacity_sample('node-a', now(), 'ok', true, 128000, 64000, 0.5)`,
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`select public.prune_proxmox_host_capacity_history(90)`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () =>
          db.query(
            `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 900, false, null, 'k1')`,
            [OPEN_ID_1, AGENT_ID_1],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runAsRole(role, () => db.query(`select public.prune_sandbox_startup_events(90)`)),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("aggregates hourly host capacity peaks, reboot-safe vmstat deltas, and out-of-order replay safety", async () => {
    // Sweep 1 at 12:05 UTC: healthy host, raw swap=100, oom=0, delta=0.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'NODE-A', '2027-01-02T12:05:00Z'::timestamptz, 'ok', true,
           131072, 98304, 0.45,
           16, 4.0, 'pve/data', 900000, 35.0, 12.5,
           0.5, 0.1,
           0, 100, 0, 0,
           6, 2, 1, 9, 40960
         )`,
      ),
    );

    // Sweep 2 at 12:10 UTC: spike to critical, low RAM, high pool, swap delta +15, oom delta +1.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-a', '2027-01-02T12:10:00Z'::timestamptz, 'critical', false,
           131072, 16384, 1.25,
           16, 12.0, 'pve/data', 900000, 82.4, 48.0,
           8.5, 2.2,
           1, 115, 1, 15,
           10, 1, 0, 11, 65536
         )`,
      ),
    );

    // Sweep 3 at 12:15 UTC: host rebooted (raw vmstat counters reset to 0 and 2, deltas = 0) and recovered to ok.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-a', '2027-01-02T12:15:00Z'::timestamptz, 'ok', true,
           131072, 110000, 0.30,
           16, 2.0, 'pve/data', 900000, 40.0, 15.0,
           0.1, 0.0,
           0, 2, 0, 0,
           3, 0, 4, 7, 24576
         )`,
      ),
    );

    // Sweep 4 at 12:20 UTC: post-reboot swap delta +4 (raw=6), oom delta +1 (raw=1).
    // Even if caller passes inflated deltas (e.g. overlapping sweep or failed proxmox_hosts.update),
    // Postgres computes intra-bucket delta strictly from raw counters (6 - 2 = 4, 1 - 0 = 1).
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-a', '2027-01-02T12:20:00Z'::timestamptz, 'warn', true,
           131072, 90000, 0.60,
           16, 6.0, 'pve/data', 900000, 50.0, 20.0,
           1.0, 0.2,
           1, 6, 99, 999,
           5, 1, 2, 8, 32768
         )`,
      ),
    );

    // Earlier out-of-order arrival (12:12 UTC < 12:20 UTC) and exact replay (12:20 UTC):
    // neither may regress raw counters, double-count deltas, or bump sample_count.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-a', '2027-01-02T12:12:00Z'::timestamptz, 'ok', true,
           131072, 95000, 0.50,
           16, 5.0, 'pve/data', 900000, 45.0, 18.0,
           0.5, 0.1,
           50, 500, 50, 500,
           4, 1, 2, 7, 30000
         )`,
      ),
    );
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-a', '2027-01-02T12:20:00Z'::timestamptz, 'warn', true,
           131072, 90000, 0.60,
           16, 6.0, 'pve/data', 900000, 50.0, 20.0,
           1.0, 0.2,
           1, 6, 1, 4,
           5, 1, 2, 8, 32768
         )`,
      ),
    );

    // Non-UTC session TimeZone + extreme overcommit clamping must not throw 22003 or fail bucket check.
    await runAsRole("service_role", async () => {
      await db.exec(`set local timezone = 'America/New_York'`);
      await db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-tz', '2027-01-02T13:35:00Z'::timestamptz, 'ok', true,
           131072, 65536, 99999.99,
           1, 5000000.0, null, null, null, null,
           null, null, null, null, 0, 0, null, null, null, 1, 4096
         )`,
      );
    });
    const tzRow = await runAsRole("service_role", () =>
      db.query<{ bucket_hour: Date; peak_cpu_load_pct: string; peak_oversubscription_ratio: string }>(
        `select bucket_hour, peak_cpu_load_pct::text, peak_oversubscription_ratio::text
           from public.proxmox_host_capacity_history
          where host_id = 'node-tz'`,
      ),
    );
    expect(tzRow.rows[0]?.bucket_hour.toISOString()).toBe("2027-01-02T13:00:00.000Z");
    expect(tzRow.rows[0]?.peak_cpu_load_pct).toBe("9999.99");
    expect(tzRow.rows[0]?.peak_oversubscription_ratio).toBe("9999.99");

    const rows = await runAsRole("service_role", () =>
      db.query<{
        host_id: string;
        bucket_hour: Date;
        recorded_at: Date;
        sample_count: number;
        worst_level: string;
        can_admit_standard: boolean;
        min_mem_available_mb: number;
        peak_ram_used_pct: string;
        peak_oversubscription_ratio: string;
        peak_active_vcpu_load: string;
        peak_cpu_load_pct: string;
        peak_pool_data_used_pct: string;
        peak_pool_metadata_used_pct: string;
        peak_mem_psi_full_avg10: string;
        vmstat_oom_kills_raw: string;
        vmstat_swap_out_pages_raw: string;
        oom_kills_delta: string;
        swap_out_pages_delta: string;
        peak_running_vms: number;
        peak_agents_total: number;
        peak_committed_ram_mb: number;
      }>(`
        select
          host_id, bucket_hour, recorded_at, sample_count, worst_level, can_admit_standard,
          min_mem_available_mb, peak_ram_used_pct::text, peak_oversubscription_ratio::text,
          peak_active_vcpu_load::text, peak_cpu_load_pct::text,
          peak_pool_data_used_pct::text, peak_pool_metadata_used_pct::text,
          peak_mem_psi_full_avg10::text,
          vmstat_oom_kills_raw::text, vmstat_swap_out_pages_raw::text,
          oom_kills_delta::text, swap_out_pages_delta::text,
          peak_running_vms, peak_agents_total, peak_committed_ram_mb
        from public.proxmox_host_capacity_history
        where host_id = 'node-a'
      `),
    );

    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      host_id: "node-a",
      sample_count: 4,
      worst_level: "critical",
      can_admit_standard: false,
      min_mem_available_mb: 16384,
      peak_ram_used_pct: "87.50",
      peak_oversubscription_ratio: "1.25",
      peak_active_vcpu_load: "12.00",
      peak_cpu_load_pct: "75.00",
      peak_pool_data_used_pct: "82.40",
      peak_pool_metadata_used_pct: "48.00",
      peak_mem_psi_full_avg10: "2.20",
      vmstat_oom_kills_raw: "1",
      vmstat_swap_out_pages_raw: "6",
      oom_kills_delta: "2",
      swap_out_pages_delta: "19",
      peak_running_vms: 10,
      peak_agents_total: 11,
      peak_committed_ram_mb: 65536,
    });
    expect(rows.rows[0]?.bucket_hour.toISOString()).toBe("2027-01-02T12:00:00.000Z");
    expect(rows.rows[0]?.recorded_at.toISOString()).toBe("2027-01-02T12:20:00.000Z");
  });

  it("derives hour-boundary vmstat deltas from prior bucket raw counters across stale caller deltas, >15m gaps, reboots, and out-of-order :05 -> :00 arrivals", async () => {
    // 12:55Z closes bucket 12:00 with raw oom=10, swap=200.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-roll', '2027-01-02T12:55:00Z'::timestamptz, 'ok', true,
           131072, 90000, 0.5, 16, 4.0, 'pve/data', 900000, 40.0, 15.0,
           0.5, 0.1, 10, 200, 0, 0, 4, 0, 1, 5, 20480
         )`,
      ),
    );

    // 13:05Z arrives BEFORE delayed 13:00Z, AND caller passes stale inflated deltas (99, 999)
    // as if proxmox_hosts.update failed at 12:55Z. DB must derive exact 12:55->13:05 delta
    // from bucket 12:00 raw counters (15-10=5, 230-200=30).
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-roll', '2027-01-02T13:05:00Z'::timestamptz, 'ok', true,
           131072, 85000, 0.6, 16, 5.0, 'pve/data', 900000, 45.0, 16.0,
           0.6, 0.1, 15, 230, 99, 999, 5, 0, 1, 6, 24576
         )`,
      ),
    );

    // Delayed 13:00Z sample arrives out of order with higher RAM peak (min_mem=40000) and raw 13/218:
    // must merge peak RAM without dropping or double-counting the 12:55->13:05 deltas.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-roll', '2027-01-02T13:00:00Z'::timestamptz, 'warn', true,
           131072, 40000, 0.9, 16, 8.0, 'pve/data', 900000, 60.0, 20.0,
           1.5, 0.3, 13, 218, 3, 18, 7, 0, 0, 7, 28672
         )`,
      ),
    );

    // >15m gap across hour boundary into 14:20Z where caller passes 0 deltas (!previousFresh):
    // DB still captures exact 13:05->14:20 delta from bucket 13:00 raw counters (17-15=2, 245-230=15).
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-roll', '2027-01-02T14:20:00Z'::timestamptz, 'ok', true,
           131072, 92000, 0.5, 16, 4.0, 'pve/data', 900000, 42.0, 15.0,
           0.4, 0.1, 17, 245, 0, 0, 4, 0, 1, 5, 20480
         )`,
      ),
    );

    // Reboot across hour boundary into 15:00Z (raw counters reset to 0 and 3, caller passes 50/500):
    // DB clamps reboot delta to 0/0.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_proxmox_host_capacity_sample(
           'node-roll', '2027-01-02T15:00:00Z'::timestamptz, 'ok', true,
           131072, 110000, 0.3, 16, 2.0, 'pve/data', 900000, 30.0, 10.0,
           0.1, 0.0, 0, 3, 50, 500, 2, 0, 2, 4, 16384
         )`,
      ),
    );

    const buckets = await runAsRole("service_role", () =>
      db.query<{
        bucket_hour: Date;
        worst_level: string;
        min_mem_available_mb: number;
        vmstat_oom_kills_raw: string;
        vmstat_swap_out_pages_raw: string;
        oom_kills_delta: string;
        swap_out_pages_delta: string;
      }>(`
        select bucket_hour, worst_level, min_mem_available_mb,
               vmstat_oom_kills_raw::text, vmstat_swap_out_pages_raw::text,
               oom_kills_delta::text, swap_out_pages_delta::text
          from public.proxmox_host_capacity_history
         where host_id = 'node-roll'
         order by bucket_hour asc
      `),
    );

    expect(
      buckets.rows.map((r) => ({
        hour: r.bucket_hour.toISOString(),
        worst_level: r.worst_level,
        min_mem_available_mb: r.min_mem_available_mb,
        raw_oom: r.vmstat_oom_kills_raw,
        raw_swap: r.vmstat_swap_out_pages_raw,
        delta_oom: r.oom_kills_delta,
        delta_swap: r.swap_out_pages_delta,
      })),
    ).toEqual([
      { hour: "2027-01-02T12:00:00.000Z", worst_level: "ok", min_mem_available_mb: 90000, raw_oom: "10", raw_swap: "200", delta_oom: "0", delta_swap: "0" },
      { hour: "2027-01-02T13:00:00.000Z", worst_level: "warn", min_mem_available_mb: 40000, raw_oom: "15", raw_swap: "230", delta_oom: "5", delta_swap: "30" },
      { hour: "2027-01-02T14:00:00.000Z", worst_level: "ok", min_mem_available_mb: 92000, raw_oom: "17", raw_swap: "245", delta_oom: "2", delta_swap: "15" },
      { hour: "2027-01-02T15:00:00.000Z", worst_level: "ok", min_mem_available_mb: 110000, raw_oom: "0", raw_swap: "3", delta_oom: "0", delta_swap: "0" },
    ]);
  });

  it("appends sandbox_startup_events with open_id handoff and deduplicates idempotency_key replays", async () => {
    const firstInsert = await runAsRole("service_role", () =>
      db.query<{ inserted: boolean }>(
        `select public.record_sandbox_startup_event(
           $1::uuid, $2::uuid, $2::uuid, 'node-a', 'gvisor', 'create',
           'container_ready', 'ready', 412, true, null, 'gvisor:create:ready:' || $2::text
         ) as inserted`,
        [OPEN_ID_1, SANDBOX_ID_1],
      ),
    );
    expect(firstInsert.rows[0]?.inserted).toBe(true);

    // Replay with the exact same idempotency key and artificial RPC latency must be deduplicated.
    const replayInsert = await runAsRole("service_role", () =>
      db.query<{ inserted: boolean }>(
        `select public.record_sandbox_startup_event(
           $1::uuid, $2::uuid, $2::uuid, 'node-a', 'gvisor', 'create',
           'container_ready', 'ready', 9999, false, null, 'gvisor:create:ready:' || $2::text
         ) as inserted`,
        [OPEN_ID_2, SANDBOX_ID_1],
      ),
    );
    expect(replayInsert.rows[0]?.inserted).toBe(false);

    // KVM wake timeout appends cleanly on the same open_id handoff seam.
    const kvmTimeout = await runAsRole("service_role", () =>
      db.query<{ inserted: boolean }>(
        `select public.record_sandbox_startup_event(
           $1::uuid, $2::uuid, null, '__hivra_self_managed_no_ambient_authority__', 'kvm', 'wake',
           'container_ready', 'timeout', 30012, false, 'public_healthz_timeout', 'kvm:wake:op-1'
         ) as inserted`,
        [OPEN_ID_3, AGENT_ID_1],
      ),
    );
    expect(kvmTimeout.rows[0]?.inserted).toBe(true);

    const events = await runAsRole("service_role", () =>
      db.query<{
        open_id: string;
        agent_id: string | null;
        sandbox_id: string | null;
        host_id: string | null;
        runtime_kind: string;
        trigger_kind: string;
        boot_stage: string;
        outcome: string;
        boot_ms: number | null;
        warm_pool_hit: boolean;
        error_code: string | null;
      }>(`
        select open_id::text, agent_id::text, sandbox_id::text, host_id,
               runtime_kind, trigger_kind, boot_stage, outcome,
               boot_ms, warm_pool_hit, error_code
          from public.sandbox_startup_events
         order by id asc
      `),
    );
    expect(events.rows).toEqual([
      {
        open_id: OPEN_ID_1,
        agent_id: SANDBOX_ID_1,
        sandbox_id: SANDBOX_ID_1,
        host_id: "node-a",
        runtime_kind: "gvisor",
        trigger_kind: "create",
        boot_stage: "container_ready",
        outcome: "ready",
        boot_ms: 412,
        warm_pool_hit: true,
        error_code: null,
      },
      {
        open_id: OPEN_ID_3,
        agent_id: AGENT_ID_1,
        sandbox_id: null,
        host_id: null,
        runtime_kind: "kvm",
        trigger_kind: "wake",
        boot_stage: "container_ready",
        outcome: "timeout",
        boot_ms: 30012,
        warm_pool_hit: false,
        error_code: "public_healthz_timeout",
      },
    ]);

    // Secret/URL/PII strings in host_id and error_code are stripped/collapsed fail-closed,
    // and ready events always force error_code = null.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_sandbox_startup_event(
           $1::uuid, $2::uuid, null, 'https://user:pass@host.invalid/x', 'kvm', 'wake',
           'container_ready', 'failed', 120, false, 'Bearer secret.jwt.token', 'pii-guard-1'
         )`,
        [OPEN_ID_2, AGENT_ID_1],
      ),
    );
    const piiRow = await runAsRole("service_role", () =>
      db.query<{ host_id: string | null; error_code: string | null }>(
        `select host_id, error_code from public.sandbox_startup_events where idempotency_key = 'pii-guard-1'`,
      ),
    );
    expect(piiRow.rows).toEqual([{ host_id: null, error_code: "unclassified_error" }]);

    // Null p_open_id mints a UUID automatically and managed gVisor sentinel collapses to host_id = null.
    await runAsRole("service_role", () =>
      db.query(
        `select public.record_sandbox_startup_event(
           null, $1::uuid, $1::uuid, '__hivra_managed_gvisor_no_ambient_authority__', 'gvisor', 'create',
           'container_ready', 'ready', 210, false, null, 'sentinel-gvisor-1'
         )`,
        [SANDBOX_ID_1],
      ),
    );
    const sentinelRow = await runAsRole("service_role", () =>
      db.query<{ open_id: string; host_id: string | null }>(
        `select open_id::text, host_id from public.sandbox_startup_events where idempotency_key = 'sentinel-gvisor-1'`,
      ),
    );
    expect(sentinelRow.rows).toHaveLength(1);
    expect(sentinelRow.rows[0]?.open_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(sentinelRow.rows[0]?.host_id).toBeNull();

    // Direct service_role inserts still enforce table-level host_id & idempotency_key format CHECKs,
    // and RPC rejects invalid idempotency_key characters with 22023.
    await expect(
      runAsRole("service_role", () =>
        db.query(
          `insert into public.sandbox_startup_events (open_id, agent_id, host_id, runtime_kind, trigger_kind, outcome)
           values ($1::uuid, $2::uuid, 'https://bad.host/x', 'kvm', 'wake', 'ready')`,
          [OPEN_ID_1, AGENT_ID_1],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      runAsRole("service_role", () =>
        db.query(
          `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 100, false, null, 'bad key with spaces')`,
          [OPEN_ID_1, AGENT_ID_1],
        ),
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Check constraints reject invalid boot_stage, runtime_kind, outcome, and missing subject.
    await expect(
      runAsRole("service_role", () =>
        db.query(
          `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'chat_alive', 'ready', 100, false, null, 'bad-stage')`,
          [OPEN_ID_1, AGENT_ID_1],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      runAsRole("service_role", () =>
        db.query(
          `select public.record_sandbox_startup_event($1::uuid, null, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 100, false, null, 'missing-subject')`,
          [OPEN_ID_1],
        ),
      ),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("prunes rows older than 90 days in bounded p_limit batches while retaining recent telemetry and rejecting invalid bounds", async () => {
    await runAsRole("service_role", async () => {
      await db.query(
        `select public.record_proxmox_host_capacity_sample('node-a', now() - interval '96 days', 'ok', true, 131072, 65536, 0.5)`,
      );
      await db.query(
        `select public.record_proxmox_host_capacity_sample('node-a', now() - interval '95 days', 'ok', true, 131072, 65536, 0.5)`,
      );
      await db.query(
        `select public.record_proxmox_host_capacity_sample('node-a', now() - interval '2 days', 'ok', true, 131072, 65536, 0.5)`,
      );
      await db.query(
        `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 800, false, null, 'old-evt-1', now() - interval '96 days')`,
        [OPEN_ID_1, AGENT_ID_1],
      );
      await db.query(
        `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 810, false, null, 'old-evt-2', now() - interval '95 days')`,
        [OPEN_ID_3, AGENT_ID_1],
      );
      await db.query(
        `select public.record_sandbox_startup_event($1::uuid, $2::uuid, null, 'node-a', 'kvm', 'wake', 'container_ready', 'ready', 750, false, null, 'new-evt', now() - interval '2 days')`,
        [OPEN_ID_2, AGENT_ID_1],
      );
    });

    // p_limit = 1 deletes exactly 1 of 2 expired rows on both tables.
    const capBatch1 = await runAsRole("service_role", () =>
      db.query<{ deleted: string }>(`select public.prune_proxmox_host_capacity_history(90, 1)::text as deleted`),
    );
    expect(capBatch1.rows[0]?.deleted).toBe("1");

    const evtBatch1 = await runAsRole("service_role", () =>
      db.query<{ deleted: string }>(`select public.prune_sandbox_startup_events(90, 1)::text as deleted`),
    );
    expect(evtBatch1.rows[0]?.deleted).toBe("1");

    // 1-arg default call compatibility drains the remaining 1 expired row while retaining recent rows.
    const capBatch2 = await runAsRole("service_role", () =>
      db.query<{ deleted: string }>(`select public.prune_proxmox_host_capacity_history(90)::text as deleted`),
    );
    expect(capBatch2.rows[0]?.deleted).toBe("1");

    const evtBatch2 = await runAsRole("service_role", () =>
      db.query<{ deleted: string }>(`select public.prune_sandbox_startup_events(90)::text as deleted`),
    );
    expect(evtBatch2.rows[0]?.deleted).toBe("1");

    const remainingCap = await runAsRole("service_role", () =>
      db.query<{ count: string }>(`select count(*)::text as count from public.proxmox_host_capacity_history`),
    );
    const remainingEvt = await runAsRole("service_role", () =>
      db.query<{ open_id: string }>(`select open_id::text from public.sandbox_startup_events`),
    );
    expect(remainingCap.rows[0]?.count).toBe("1");
    expect(remainingEvt.rows).toEqual([{ open_id: OPEN_ID_2 }]);

    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_proxmox_host_capacity_history(0)`)),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_proxmox_host_capacity_history(90, 0)`)),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_proxmox_host_capacity_history(90, 50001)`)),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_sandbox_startup_events(4000)`)),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_sandbox_startup_events(90, 0)`)),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      runAsRole("service_role", () => db.query(`select public.prune_sandbox_startup_events(90, 50001)`)),
    ).rejects.toMatchObject({ code: "22023" });
  });
});
