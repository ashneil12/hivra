import { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
  readMigration: (filename: string) => string;
};

const MIGRATION_FILE = "20270102050000_ops_events_resolved_at_mttr.sql";

const at = (minutesOffset: number) =>
  new Date(Date.UTC(2027, 0, 2, 12, minutesOffset, 0)).toISOString();

let pg: PGlite;

beforeAll(async () => {
  pg = await openMigratedDatabase();
  // Re-apply the migration to prove strict idempotency on an already-migrated DB.
  await pg.exec(readMigration(MIGRATION_FILE));
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await pg.exec("truncate public.ops_event_resolutions, public.ops_events cascade");
});

async function insertOpenEvent(params: {
  fingerprint: string;
  severity?: "info" | "warn" | "error" | "fatal";
  environment?: string;
  openedAt: string;
  source?: string;
}): Promise<string> {
  const res = await pg.query<{ id: string }>(
    `insert into public.ops_events (
       fingerprint, source, severity, title, message, environment,
       first_seen_at, last_seen_at, occurrence_count
     )
     values ($1, $2, $3, $4, $5, $6, $7, $7, 1)
     returning id`,
    [
      params.fingerprint,
      params.source ?? "synthetic.proxmox-host-wedged",
      params.severity ?? "fatal",
      "Fatal outage",
      "Host unreachable",
      params.environment ?? "production",
      params.openedAt,
    ],
  );
  return res.rows[0].id;
}

describe("20270102050000_ops_events_resolved_at_mttr.sql (PGlite)", () => {
  it("enforces immutable search_path, RLS, and service_role-only privileges on ops_event_resolutions and functions", async () => {
    const rls = await pg.query<{ relrowsecurity: boolean }>(
      `select relrowsecurity
         from pg_catalog.pg_class
        where oid = 'public.ops_event_resolutions'::regclass`,
    );
    expect(rls.rows[0]?.relrowsecurity).toBe(true);

    const fnMeta = await pg.query<{ proname: string; proconfig: string[] | null }>(
      `select proname, proconfig
         from pg_catalog.pg_proc
        where pronamespace = 'public'::regnamespace
          and proname in (
            'ops_event_resolutions_immutable_guard',
            'ops_events_init_cycle_before_insert',
            'ops_events_track_lifecycle_before_update',
            'ops_events_record_resolution_after_write',
            'get_ops_events_mttr'
          )
        order by proname`,
    );
    expect(fnMeta.rows).toHaveLength(5);
    for (const row of fnMeta.rows) {
      expect(row.proconfig).toContain('search_path=""');
    }

    const privs = await pg.query<{
      anon_sel: boolean;
      auth_sel: boolean;
      svc_sel: boolean;
      svc_ins: boolean;
      svc_upd: boolean;
      svc_del: boolean;
      anon_rpc: boolean;
      auth_rpc: boolean;
      svc_rpc: boolean;
    }>(
      `select
         has_table_privilege('anon', 'public.ops_event_resolutions', 'SELECT') as anon_sel,
         has_table_privilege('authenticated', 'public.ops_event_resolutions', 'SELECT') as auth_sel,
         has_table_privilege('service_role', 'public.ops_event_resolutions', 'SELECT') as svc_sel,
         has_table_privilege('service_role', 'public.ops_event_resolutions', 'INSERT') as svc_ins,
         has_table_privilege('service_role', 'public.ops_event_resolutions', 'UPDATE') as svc_upd,
         has_table_privilege('service_role', 'public.ops_event_resolutions', 'DELETE') as svc_del,
         has_function_privilege('anon', 'public.get_ops_events_mttr(timestamptz, timestamptz, text, text)', 'EXECUTE') as anon_rpc,
         has_function_privilege('authenticated', 'public.get_ops_events_mttr(timestamptz, timestamptz, text, text)', 'EXECUTE') as auth_rpc,
         has_function_privilege('service_role', 'public.get_ops_events_mttr(timestamptz, timestamptz, text, text)', 'EXECUTE') as svc_rpc`,
    );
    expect(privs.rows[0]).toEqual({
      anon_sel: false,
      auth_sel: false,
      svc_sel: true,
      svc_ins: true,
      svc_upd: false,
      svc_del: false,
      anon_rpc: false,
      auth_rpc: false,
      svc_rpc: true,
    });

    await expect(
      pg.exec("begin; set local role anon; select * from public.ops_event_resolutions; commit;"),
    ).rejects.toThrow(/permission denied/i);
    await pg.exec("rollback");

    await expect(
      pg.exec("begin; set local role authenticated; select * from public.get_ops_events_mttr(); commit;"),
    ).rejects.toThrow(/permission denied/i);
    await pg.exec("rollback");

    await pg.exec(`
      begin;
      set local role service_role;
      insert into public.ops_events (
        fingerprint, source, severity, title, message, environment, first_seen_at, last_seen_at
      ) values (
        'fp_svc_role_check', 'test.role', 'fatal', 'Role check', 'Msg', 'production',
        '2027-01-02T12:00:00Z', '2027-01-02T12:00:00Z'
      );
      update public.ops_events
         set resolved_at = '2027-01-02T12:05:00Z', resolution_reason = 'fixed'
       where fingerprint = 'fp_svc_role_check';
      delete from public.ops_events where fingerprint = 'fp_svc_role_check';
      commit;
    `);
    const svcSummary = await pg.query<{ resolved_count: string; mean_mttr_ms: string }>(
      `select resolved_count::text, mean_mttr_ms::text
         from public.get_ops_events_mttr('2027-01-02T11:00:00Z', '2027-01-02T13:00:00Z', 'fatal', 'production')`,
    );
    expect(svcSummary.rows[0]).toEqual({
      resolved_count: "1",
      mean_mttr_ms: String(5 * 60_000),
    });
  });

  it("clears stale Cycle 1 fields on bare reopen, prevents split-brain state, and locks Case D against redundant archives", async () => {
    const id = await insertOpenEvent({
      fingerprint: "fp_multi_cycle_fatal",
      severity: "fatal",
      openedAt: at(0),
    });

    const ociDigest = `sha256:${"b".repeat(64)}`;
    await pg.query(
      `update public.ops_events
          set resolved_at = $2,
              resolved_by = 'user_ops_1',
              resolution_reason = 'false_positive',
              release_sha = $3,
              archived_at = $2,
              archived_by_user_id = 'user_ops_1'
        where id = $1`,
      [id, at(15), ociDigest],
    );

    // Redundant archive on already-resolved row must NOT mutate archived_at, resolved_at, or resolved_by.
    await pg.query(
      `update public.ops_events
          set archived_at = $2, archived_by_user_id = 'user_ops_3', resolved_by = 'user_ops_3'
        where id = $1`,
      [id, at(90)],
    );
    const locked = await pg.query<{ archived_at: Date; resolved_by: string; release_sha: string }>(
      "select archived_at, resolved_by, release_sha from public.ops_events where id = $1",
      [id],
    );
    expect(locked.rows[0]).toEqual({
      archived_at: new Date(at(15)),
      resolved_by: "user_ops_1",
      release_sha: ociDigest,
    });

    // Bare SQL reopen clearing only archived_at + resolved_at (leaving archived_by_user_id,
    // resolution_reason, release_sha untouched in the UPDATE statement) MUST wipe all stale Cycle 1
    // metadata and advance incident_opened_at without backdating into Cycle 1.
    await pg.query(
      `update public.ops_events
          set archived_at = null, resolved_at = null, last_seen_at = $2, occurrence_count = 2
        where id = $1`,
      [id, at(60)],
    );

    const reopened = await pg.query<{
      first_seen_at: Date;
      incident_opened_at: Date;
      archived_by_user_id: string | null;
      resolved_at: Date | null;
      resolved_by: string | null;
      resolution_reason: string | null;
      release_sha: string | null;
    }>(
      `select first_seen_at, incident_opened_at, archived_by_user_id,
              resolved_at, resolved_by, resolution_reason, release_sha
         from public.ops_events where id = $1`,
      [id],
    );
    expect(reopened.rows[0]).toEqual({
      first_seen_at: new Date(at(0)),
      incident_opened_at: new Date(at(60)),
      archived_by_user_id: null,
      resolved_at: null,
      resolved_by: null,
      resolution_reason: null,
      release_sha: null,
    });

    // Automated sweeper closes Cycle 2 with ONLY archived_at set -> must classify as auto_recovered
    // (not Cycle 1's false_positive or manual_archive from stale archived_by_user_id).
    await pg.query(`update public.ops_events set archived_at = $2 where id = $1`, [id, at(65)]);

    const ledger = await pg.query<{
      opened_at: Date;
      resolved_at: Date;
      duration_ms: string;
      resolution_reason: string;
      resolved_by: string | null;
    }>(
      `select opened_at, resolved_at, duration_ms::text, resolution_reason, resolved_by
         from public.ops_event_resolutions
        where fingerprint = 'fp_multi_cycle_fatal'
        order by opened_at asc`,
    );
    expect(ledger.rows).toEqual([
      {
        opened_at: new Date(at(0)),
        resolved_at: new Date(at(15)),
        duration_ms: String(15 * 60_000),
        resolution_reason: "false_positive",
        resolved_by: "user_ops_1",
      },
      {
        opened_at: new Date(at(60)),
        resolved_at: new Date(at(65)),
        duration_ms: String(5 * 60_000),
        resolution_reason: "auto_recovered",
        resolved_by: null,
      },
    ]);
  });

  it("handles bare SQL reopen without last_seen_at bump without backdating into Cycle 1", async () => {
    const id = await insertOpenEvent({
      fingerprint: "fp_bare_reopen_ts",
      severity: "fatal",
      openedAt: "2026-12-01T00:00:00Z",
    });
    await pg.query(
      `update public.ops_events set archived_at = '2026-12-01T00:10:00Z' where id = $1`,
      [id],
    );
    // Reopen without touching last_seen_at -> incident_opened_at must move to now(), NOT 2026-12-01.
    await pg.query(`update public.ops_events set archived_at = null, incident_opened_at = null where id = $1`, [id]);
    const row = await pg.query<{ incident_opened_at: Date }>(
      "select incident_opened_at from public.ops_events where id = $1",
      [id],
    );
    expect(row.rows[0].incident_opened_at.getTime()).toBeGreaterThan(Date.parse("2026-12-02T00:00:00Z"));
  });

  it("allows monotonic healthy-verdict archived_at advancement on resolved box.public_probe.unreachable rows without mutating MTTR", async () => {
    const id = await insertOpenEvent({
      fingerprint: "fp_probe_watermark",
      source: "box.public_probe.unreachable",
      severity: "warn",
      openedAt: at(0),
    });

    // Outage recovers at T+5 -> archived_at = T+5, resolved_at = T+5, 1 ledger row.
    await pg.query(
      `update public.ops_events set archived_at = $2, archived_by_user_id = null where id = $1`,
      [id, at(5)],
    );

    // Next healthy scan advances archived_at watermark to T+10.
    await pg.query(
      `update public.ops_events set archived_at = $2 where id = $1 and archived_at < $2`,
      [id, at(10)],
    );

    const row = await pg.query<{ archived_at: Date; resolved_at: Date; resolution_reason: string }>(
      "select archived_at, resolved_at, resolution_reason from public.ops_events where id = $1",
      [id],
    );
    expect(row.rows[0]).toEqual({
      archived_at: new Date(at(10)),
      resolved_at: new Date(at(5)),
      resolution_reason: "auto_recovered",
    });

    const ledgerCount = await pg.query<{ c: string }>(
      "select count(*)::text as c from public.ops_event_resolutions where fingerprint = 'fp_probe_watermark'",
    );
    expect(ledgerCount.rows[0].c).toBe("1");
  });

  it("handles clock-skew/same-ms verdictGuard reopen-compensation without creating phantom resolutions", async () => {
    // Legacy pre-migration archived row (resolved_at IS NULL).
    const legacyId = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at, archived_by_user_id
       )
       values ('fp_same_ms_comp', 'incident.box_unreachable', 'fatal', 'T', 'M', 'production', $1, $1, 3, $2, 'user_ops')
       returning id`,
      [at(0), at(8)],
    );
    // Even if reopen lands with a lagging clock (same timestamp as Cycle 1 open!),
    // occurrence_count bumped 3 -> 4; compensation restores occurrence_count = 3 and resolved_at = null.
    await pg.query(
      `update public.ops_events
          set archived_at = null, archived_by_user_id = null,
              incident_opened_at = $2, last_seen_at = $2, occurrence_count = 4
        where id = $1`,
      [legacyId.rows[0].id, at(0)],
    );
    await pg.query(
      `update public.ops_events
          set archived_at = $2, archived_by_user_id = 'user_ops',
              resolved_at = null, incident_opened_at = $3, last_seen_at = $3, occurrence_count = 3
        where id = $1 and archived_at is null`,
      [legacyId.rows[0].id, at(8), at(0)],
    );

    const ledger = await pg.query<{ c: string }>(
      "select count(*)::text as c from public.ops_event_resolutions where fingerprint = 'fp_same_ms_comp'",
    );
    expect(ledger.rows[0].c).toBe("0");
  });

  it("blocks direct orphaning while parent exists, and preserves history when parent ops_events row is deleted", async () => {
    const id = await insertOpenEvent({
      fingerprint: "fp_delete_parent",
      severity: "fatal",
      openedAt: at(0),
    });
    await pg.query(
      `update public.ops_events set resolved_at = $2, resolution_reason = 'fixed' where id = $1`,
      [id, at(7)],
    );

    // Direct attempt to orphan while parent still exists must be rejected!
    await expect(
      pg.query("update public.ops_event_resolutions set ops_event_id = null where fingerprint = 'fp_delete_parent'"),
    ).rejects.toThrow(/append-only/i);

    await expect(
      pg.query("delete from public.ops_event_resolutions where fingerprint = 'fp_delete_parent'"),
    ).rejects.toThrow(/append-only/i);

    // Deleting the parent ops_events row triggers ON DELETE SET NULL cleanly.
    await pg.query("delete from public.ops_events where id = $1", [id]);
    const preserved = await pg.query<{ ops_event_id: string | null; duration_ms: string }>(
      "select ops_event_id, duration_ms::text from public.ops_event_resolutions where fingerprint = 'fp_delete_parent'",
    );
    expect(preserved.rows).toEqual([{ ops_event_id: null, duration_ms: String(7 * 60_000) }]);
  });

  it("excludes expired_unresolved/stale_no_new_receipts/false_positive/superseded_verdict, matches TS rounding, and validates bounds", async () => {
    const f1 = await insertOpenEvent({ fingerprint: "fp_r1", severity: "fatal", openedAt: "2027-01-02T12:00:00.000Z" });
    const f2 = await insertOpenEvent({ fingerprint: "fp_r2", severity: "fatal", openedAt: "2027-01-02T12:00:00.000Z" });
    const f3 = await insertOpenEvent({ fingerprint: "fp_exp", severity: "fatal", openedAt: at(0) });
    const f4 = await insertOpenEvent({ fingerprint: "fp_stale", severity: "fatal", openedAt: at(0) });
    const f5 = await insertOpenEvent({ fingerprint: "fp_fp", severity: "fatal", openedAt: at(0) });
    await insertOpenEvent({ fingerprint: "fp_open", severity: "fatal", openedAt: at(10) });

    // 1000ms and 1001ms -> tests half-away-from-zero numeric rounding (1000.5 -> 1001, NOT banker's 1000).
    await pg.query("update public.ops_events set resolved_at = '2027-01-02T12:00:01.000Z', resolution_reason = 'fixed' where id = $1", [f1]);
    await pg.query("update public.ops_events set resolved_at = '2027-01-02T12:00:01.001Z', resolution_reason = 'rollback' where id = $1", [f2]);
    // Unrecovered silent closes from customer-incidents.ts must be classified & excluded from MTTR.
    await pg.query(
      "update public.ops_events set archived_at = $2, metadata = '{\"closed_reason\":\"expired_unresolved\"}'::jsonb where id = $1",
      [f3, at(60)],
    );
    await pg.query(
      "update public.ops_events set archived_at = $2, metadata = '{\"closed_reason\":\"stale_no_new_receipts\"}'::jsonb where id = $1",
      [f4, at(60)],
    );
    await pg.query("update public.ops_events set resolved_at = $2, resolution_reason = 'false_positive' where id = $1", [f5, at(90)]);

    const mttr = await pg.query<{
      resolved_count: string;
      excluded_count: string;
      mean_mttr_ms: string | null;
      p50_mttr_ms: string | null;
      p95_mttr_ms: string | null;
      min_mttr_ms: string | null;
      max_mttr_ms: string | null;
      open_count: string;
    }>(
      `select
         resolved_count::text,
         excluded_count::text,
         mean_mttr_ms::text,
         p50_mttr_ms::text,
         p95_mttr_ms::text,
         min_mttr_ms::text,
         max_mttr_ms::text,
         open_count::text
       from public.get_ops_events_mttr($1, $2, 'fatal', 'production')`,
      [at(0), at(180)],
    );

    expect(mttr.rows[0]).toEqual({
      resolved_count: "2",
      excluded_count: "3",
      mean_mttr_ms: "1001",
      p50_mttr_ms: "1001",
      p95_mttr_ms: "1001",
      min_mttr_ms: "1000",
      max_mttr_ms: "1001",
      open_count: "1",
    });

    // Explicit NULL window bounds fall back safely instead of silently returning 0.
    const nullBounds = await pg.query<{ open_count: string }>(
      "select open_count::text from public.get_ops_events_mttr(null, null, 'fatal', 'production')",
    );
    expect(nullBounds.rows[0].open_count).toBe("1");

    // Invalid window / severity rejected cleanly.
    await expect(
      pg.query("select * from public.get_ops_events_mttr($1, $2, 'fatal', null)", [at(60), at(0)]),
    ).rejects.toThrow(/p_since/i);

    await expect(
      pg.query("select * from public.get_ops_events_mttr($1, $2, 'bogus', null)", [at(0), at(60)]),
    ).rejects.toThrow(/invalid severity/i);
  });
});
