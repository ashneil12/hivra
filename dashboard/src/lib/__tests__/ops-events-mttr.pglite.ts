import { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
  readMigration: (filename: string) => string;
};

const MIGRATION_FILE = "20270102052000_ops_events_resolved_at_mttr.sql";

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

describe("20270102052000_ops_events_resolved_at_mttr.sql (PGlite)", () => {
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
      svc_trg_imm: boolean;
      svc_trg_ins: boolean;
      svc_trg_upd: boolean;
      svc_trg_aft: boolean;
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
         has_function_privilege('service_role', 'public.get_ops_events_mttr(timestamptz, timestamptz, text, text)', 'EXECUTE') as svc_rpc,
         has_function_privilege('service_role', 'public.ops_event_resolutions_immutable_guard()', 'EXECUTE') as svc_trg_imm,
         has_function_privilege('service_role', 'public.ops_events_init_cycle_before_insert()', 'EXECUTE') as svc_trg_ins,
         has_function_privilege('service_role', 'public.ops_events_track_lifecycle_before_update()', 'EXECUTE') as svc_trg_upd,
         has_function_privilege('service_role', 'public.ops_events_record_resolution_after_write()', 'EXECUTE') as svc_trg_aft`,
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
      svc_trg_imm: false,
      svc_trg_ins: false,
      svc_trg_upd: false,
      svc_trg_aft: false,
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

    await expect(
      pg.query("select * from public.get_ops_events_mttr($1, $2, 'fatal', '   ')", [at(0), at(60)]),
    ).rejects.toThrow(/invalid environment/i);

    // Trimmed environment matches cleanly.
    const trimmedEnv = await pg.query<{ resolved_count: string; open_count: string }>(
      "select resolved_count::text, open_count::text from public.get_ops_events_mttr($1, $2, 'fatal', '  production  ')",
      [at(0), at(180)],
    );
    expect(trimmedEnv.rows[0]).toEqual({ resolved_count: "2", open_count: "1" });
  });

  it("supports p_until-only get_ops_events_mttr calls across historical and sliding 7-day windows", async () => {
    // Historical p_until older than now() - 7d must NOT throw p_since > p_until.
    const hist = await pg.query<{ resolved_count: string }>(
      "select resolved_count::text from public.get_ops_events_mttr(p_until => '2026-06-01T00:00:00Z')",
    );
    expect(hist.rows[0]).toEqual({ resolved_count: "0" });

    // Event resolved 8 days ago must be included when p_until = now() - 3 days (window [now-10d, now-3d]).
    await pg.exec(`
      insert into public.ops_events (
        fingerprint, source, severity, title, message, environment,
        first_seen_at, last_seen_at, occurrence_count,
        resolved_at, resolution_reason
      ) values (
        'fp_until_only_8d', 'test.until', 'fatal', 'Historical', 'Msg', 'production',
        pg_catalog.now() - interval '8 days 5 minutes',
        pg_catalog.now() - interval '8 days 5 minutes',
        1,
        pg_catalog.now() - interval '8 days',
        'fixed'
      )
    `);

    const sliding = await pg.query<{ resolved_count: string; mean_mttr_ms: string }>(
      `select resolved_count::text, mean_mttr_ms::text
         from public.get_ops_events_mttr(p_until => pg_catalog.now() - interval '3 days')`,
    );
    expect(sliding.rows[0]).toEqual({
      resolved_count: "1",
      mean_mttr_ms: String(5 * 60_000),
    });
  });

  it("clamps both resolved_at and archived_at up to incident_opened_at on backdated insert and Case B close", async () => {
    // Direct INSERT with resolved_at & archived_at earlier than first_seen_at.
    const ins = await pg.query<{ incident_opened_at: Date; resolved_at: Date; archived_at: Date }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count,
         archived_at, resolved_at, resolution_reason
       ) values (
         'fp_backdated_ins', 'test.clamp', 'fatal', 'T', 'M', 'production',
         $1, $1, 1, $2, $2, 'fixed'
       )
       returning incident_opened_at, resolved_at, archived_at`,
      [at(5), at(0)],
    );
    expect(ins.rows[0]).toEqual({
      incident_opened_at: new Date(at(5)),
      resolved_at: new Date(at(5)),
      archived_at: new Date(at(5)),
    });

    // Case B UPDATE with backdated resolved_at & archived_at earlier than incident_opened_at.
    const id = await insertOpenEvent({
      fingerprint: "fp_backdated_upd",
      severity: "fatal",
      openedAt: at(5),
    });
    const upd = await pg.query<{ incident_opened_at: Date; resolved_at: Date; archived_at: Date }>(
      `update public.ops_events
          set resolved_at = $2, archived_at = $2, resolution_reason = 'fixed'
        where id = $1
        returning incident_opened_at, resolved_at, archived_at`,
      [id, at(0)],
    );
    expect(upd.rows[0]).toEqual({
      incident_opened_at: new Date(at(5)),
      resolved_at: new Date(at(5)),
      archived_at: new Date(at(5)),
    });
  });

  it("strips stale metadata.closed_reason on Case A bare reopen and prioritizes operator resolved_by over metadata.closed_reason", async () => {
    const id = await insertOpenEvent({
      fingerprint: "fp_stale_closed_reason",
      severity: "fatal",
      openedAt: at(0),
    });
    await pg.query(
      `update public.ops_events
          set archived_at = $2,
              metadata = '{"closed_reason":"expired_unresolved","host":"node-test-1"}'::jsonb
        where id = $1`,
      [id, at(10)],
    );
    // Bare SQL reopen without rewriting metadata must strip closed_reason while keeping host.
    await pg.query(
      `update public.ops_events
          set archived_at = null, last_seen_at = $2, occurrence_count = 2
        where id = $1`,
      [id, at(20)],
    );
    const reopenedMeta = await pg.query<{ metadata: Record<string, unknown> }>(
      "select metadata from public.ops_events where id = $1",
      [id],
    );
    expect(reopenedMeta.rows[0].metadata).toEqual({ host: "node-test-1" });

    // Cycle 2 sweeper archive must classify as auto_recovered (NOT Cycle 1's expired_unresolved).
    await pg.query("update public.ops_events set archived_at = $2 where id = $1", [id, at(25)]);

    const ledger = await pg.query<{ resolution_reason: string; duration_ms: string }>(
      `select resolution_reason, duration_ms::text
         from public.ops_event_resolutions
        where fingerprint = 'fp_stale_closed_reason'
        order by opened_at asc`,
    );
    expect(ledger.rows).toEqual([
      { resolution_reason: "expired_unresolved", duration_ms: String(10 * 60_000) },
      { resolution_reason: "auto_recovered", duration_ms: String(5 * 60_000) },
    ]);

    // Operator archive must classify as manual_archive even if untrusted metadata supplies
    // closed_reason on the closing UPDATE itself.
    const spoofId = await insertOpenEvent({
      fingerprint: "fp_spoof_closed_reason",
      severity: "error",
      openedAt: at(0),
    });
    await pg.query(
      `update public.ops_events
          set archived_at = $2,
              archived_by_user_id = 'user_ops_1',
              metadata = '{"closed_reason":"false_positive"}'::jsonb
        where id = $1`,
      [spoofId, at(12)],
    );
    const spoofRow = await pg.query<{ resolution_reason: string }>(
      "select resolution_reason from public.ops_events where id = $1",
      [spoofId],
    );
    expect(spoofRow.rows[0].resolution_reason).toBe("manual_archive");
  });

  it("handles Case C 0-occurrence sentinel backfills and post-migration verdictGuard reopen compensation cleanly", async () => {
    // Legacy pre-migration 0-occurrence archived sentinels.
    const q1 = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at
       ) values ('fp_case_c_quota', 'platform.quota', 'info', 'Quota', 'Counter', 'production', $1, $1, 0, $2)
       returning id`,
      [at(0), at(5)],
    );
    const q2 = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at
       ) values ('fp_case_c_superseded', 'platform.probe', 'warn', 'Probe', 'Superseded', 'production', $1, $1, 0, $2)
       returning id`,
      [at(0), at(5)],
    );
    // Forcing 'fixed' on a 0-occurrence sentinel coerces to quota_counter; explicit non-MTTR reason is preserved.
    await pg.query(
      "update public.ops_events set resolved_at = $2, resolution_reason = 'fixed' where id = $1",
      [q1.rows[0].id, at(5)],
    );
    await pg.query(
      "update public.ops_events set resolved_at = $2, resolution_reason = 'superseded_verdict' where id = $1",
      [q2.rows[0].id, at(5)],
    );
    const backfilled = await pg.query<{ fingerprint: string; resolution_reason: string }>(
      `select fingerprint, resolution_reason
         from public.ops_events
        where fingerprint in ('fp_case_c_quota', 'fp_case_c_superseded')
        order by fingerprint asc`,
    );
    expect(backfilled.rows).toEqual([
      { fingerprint: "fp_case_c_quota", resolution_reason: "quota_counter" },
      { fingerprint: "fp_case_c_superseded", resolution_reason: "superseded_verdict" },
    ]);

    // Post-migration (resolved_at IS NOT NULL) verdictGuard reopen compensation must not create a phantom Cycle 2 row.
    const postId = await insertOpenEvent({
      fingerprint: "fp_post_mig_comp",
      source: "incident.box_unreachable",
      severity: "fatal",
      openedAt: at(0),
    });
    await pg.query(
      `update public.ops_events
          set resolved_at = $2, archived_at = $2, resolved_by = 'user_ops', resolution_reason = 'fixed'
        where id = $1`,
      [postId, at(10)],
    );
    await pg.query(
      `update public.ops_events
          set archived_at = null, archived_by_user_id = null,
              resolved_at = null, resolved_by = null, resolution_reason = null, release_sha = null,
              incident_opened_at = $2, last_seen_at = $2, occurrence_count = 2
        where id = $1`,
      [postId, at(30)],
    );
    await pg.query(
      `update public.ops_events
          set archived_at = $2, archived_by_user_id = 'user_ops',
              incident_opened_at = $3, resolved_at = $2, resolved_by = 'user_ops',
              resolution_reason = 'fixed', last_seen_at = $3, occurrence_count = 1
        where id = $1 and archived_at is null`,
      [postId, at(10), at(0)],
    );

    const postLedger = await pg.query<{ opened_at: Date; resolved_at: Date; resolution_reason: string }>(
      `select opened_at, resolved_at, resolution_reason
         from public.ops_event_resolutions
        where fingerprint = 'fp_post_mig_comp'`,
    );
    expect(postLedger.rows).toEqual([
      { opened_at: new Date(at(0)), resolved_at: new Date(at(10)), resolution_reason: "fixed" },
    ]);
  });

  it("prevents phantom 0ms resolutions when verdictGuard reopen compensation sends legacy PGRST204 patch with restored occurrence_count", async () => {
    const legacy = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at, archived_by_user_id
       ) values (
         'fp_pgrst204_comp', 'incident.box_unreachable', 'fatal', 'Outage', 'Msg', 'production',
         $1, $2, 3, $3, 'user_ops'
       ) returning id`,
      [at(0), at(4), at(5)],
    );
    const id = legacy.rows[0].id;

    // Reopen increments occurrence_count 3 -> 4 (without resolution columns during PostgREST schema-cache skew).
    await pg.query(
      `update public.ops_events
          set archived_at = null, archived_by_user_id = null, last_seen_at = $2, occurrence_count = 4
        where id = $1`,
      [id, at(30)],
    );

    // Legacy compensation patch restores archived_at, archived_by_user_id, last_seen_at, and occurrence_count = 3 (no resolved_at).
    await pg.query(
      `update public.ops_events
          set archived_at = $2, archived_by_user_id = 'user_ops', last_seen_at = $3, occurrence_count = 3
        where id = $1 and archived_at is null`,
      [id, at(5), at(4)],
    );

    const row = await pg.query<{ archived_at: Date; last_seen_at: Date; occurrence_count: number; resolved_at: Date | null }>(
      "select archived_at, last_seen_at, occurrence_count, resolved_at from public.ops_events where id = $1",
      [id],
    );
    expect(row.rows[0]).toEqual({
      archived_at: new Date(at(5)),
      last_seen_at: new Date(at(4)),
      occurrence_count: 3,
      resolved_at: null,
    });

    const ledger = await pg.query<{ c: string }>(
      "select count(*)::text as c from public.ops_event_resolutions where fingerprint = 'fp_pgrst204_comp'",
    );
    expect(ledger.rows[0].c).toBe("0");
  });

  it("strips metadata.closed_reason on open inserts, open refreshes, and metadata-merging Case A reopens, and guards Case B/Case C", async () => {
    // 1. Open INSERT with closed_reason in metadata strips closed_reason while keeping other keys.
    const ins = await pg.query<{ id: string; metadata: Record<string, unknown> }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, metadata
       ) values (
         'fp_open_ins_strip', 'test.strip', 'fatal', 'T', 'M', 'production',
         $1, $1, 1, '{"closed_reason":"false_positive","host":"node-1"}'::jsonb
       ) returning id, metadata`,
      [at(0)],
    );
    expect(ins.rows[0].metadata).toEqual({ host: "node-1" });

    // 2. Open-to-open refresh strips closed_reason unconditionally.
    const ref = await pg.query<{ metadata: Record<string, unknown> }>(
      `update public.ops_events
          set last_seen_at = $2,
              occurrence_count = 2,
              metadata = '{"closed_reason":"expired_unresolved","host":"node-2"}'::jsonb
        where id = $1
        returning metadata`,
      [ins.rows[0].id, at(3)],
    );
    expect(ref.rows[0].metadata).toEqual({ host: "node-2" });

    // 3. Cycle 1 closes with expired_unresolved, then metadata-merging Case A reopen strips closed_reason
    //    while preserving the merged keys, so Cycle 2 automated close records auto_recovered.
    await pg.query(
      `update public.ops_events
          set archived_at = $2,
              metadata = '{"closed_reason":"expired_unresolved","host":"node-2"}'::jsonb
        where id = $1`,
      [ins.rows[0].id, at(10)],
    );
    const mergedReopen = await pg.query<{ metadata: Record<string, unknown> }>(
      `update public.ops_events
          set archived_at = null,
              last_seen_at = $2,
              occurrence_count = 3,
              metadata = metadata || '{"attempt":2}'::jsonb
        where id = $1
        returning metadata`,
      [ins.rows[0].id, at(20)],
    );
    expect(mergedReopen.rows[0].metadata).toEqual({ host: "node-2", attempt: 2 });

    await pg.query("update public.ops_events set archived_at = $2 where id = $1", [ins.rows[0].id, at(25)]);
    const mergedLedger = await pg.query<{ resolution_reason: string; duration_ms: string }>(
      `select resolution_reason, duration_ms::text
         from public.ops_event_resolutions
        where fingerprint = 'fp_open_ins_strip'
        order by opened_at asc`,
    );
    expect(mergedLedger.rows).toEqual([
      { resolution_reason: "expired_unresolved", duration_ms: String(10 * 60_000) },
      { resolution_reason: "auto_recovered", duration_ms: String(5 * 60_000) },
    ]);

    // 3b. Case B: pre-migration open row that already carried metadata.closed_reason before
    //     triggers were installed cannot hijack an automated close (NEW = OLD closed_reason).
    await pg.exec("alter table public.ops_events disable trigger ops_events_init_cycle_before_insert_trg");
    let preMigOpenId: string;
    try {
      const preMigOpen = await pg.query<{ id: string }>(
        `insert into public.ops_events (
           fingerprint, source, severity, title, message, environment,
           first_seen_at, last_seen_at, occurrence_count, metadata
         ) values (
           'fp_premig_open_closed_reason', 'test.case_b', 'fatal', 'T', 'M', 'production',
           $1, $1, 1, '{"closed_reason":"false_positive"}'::jsonb
         ) returning id`,
        [at(0)],
      );
      preMigOpenId = preMigOpen.rows[0].id;
    } finally {
      await pg.exec("alter table public.ops_events enable trigger ops_events_init_cycle_before_insert_trg");
    }
    const caseBAuto = await pg.query<{ resolution_reason: string }>(
      `update public.ops_events
          set archived_at = $2
        where id = $1
        returning resolution_reason`,
      [preMigOpenId, at(8)],
    );
    expect(caseBAuto.rows[0].resolution_reason).toBe("auto_recovered");

    // 4. Case C: metadata.closed_reason = 'quota_counter' on an operator-archived legacy incident
    //    (occurrence_count > 0, archived_by_user_id set) MUST NOT override an explicit 'fixed' backfill.
    const legacyOp = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at, archived_by_user_id, metadata
       ) values (
         'fp_case_c_op_override', 'test.case_c', 'fatal', 'Outage', 'Msg', 'production',
         $1, $1, 2, $2, 'user_ops_1', '{"closed_reason":"quota_counter"}'::jsonb
       ) returning id`,
      [at(0), at(10)],
    );
    const caseCOp = await pg.query<{ resolution_reason: string; resolved_by: string }>(
      `update public.ops_events
          set resolved_at = $2, resolution_reason = 'fixed'
        where id = $1
        returning resolution_reason, resolved_by`,
      [legacyOp.rows[0].id, at(10)],
    );
    expect(caseCOp.rows[0]).toEqual({
      resolution_reason: "fixed",
      resolved_by: "user_ops_1",
    });

    // 5. Case C: explicit resolved_by on an unowned legacy incident (occurrence_count > 0) also
    //    prevents spoofed quota_counter metadata from overriding 'fixed'.
    const legacyUnowned = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at, metadata
       ) values (
         'fp_case_c_resby_override', 'test.case_c', 'fatal', 'Outage', 'Msg', 'production',
         $1, $1, 2, $2, '{"closed_reason":"quota_counter"}'::jsonb
       ) returning id`,
      [at(0), at(10)],
    );
    const caseCResBy = await pg.query<{ resolution_reason: string; resolved_by: string }>(
      `update public.ops_events
          set resolved_at = $2, resolved_by = 'user_ops_2', resolution_reason = 'fixed'
        where id = $1
        returning resolution_reason, resolved_by`,
      [legacyUnowned.rows[0].id, at(10)],
    );
    expect(caseCResBy.rows[0]).toEqual({
      resolution_reason: "fixed",
      resolved_by: "user_ops_2",
    });
  });

  it("coalesces trimmed resolved_by over archived_by_user_id and matches TS p95 rounding on [0, 2, 17]", async () => {
    // Whitespace-only resolved_by must NOT shadow archived_by_user_id on insert, Case B, or Case C.
    const ins = await pg.query<{ resolved_by: string; resolution_reason: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count,
         archived_at, archived_by_user_id, resolved_at, resolved_by
       ) values (
         'fp_ws_ins', 'test.ws', 'fatal', 'T', 'M', 'production',
         $1, $1, 1, $2, 'user_ins', $2, '   '
       ) returning resolved_by, resolution_reason`,
      [at(0), at(5)],
    );
    expect(ins.rows[0]).toEqual({ resolved_by: "user_ins", resolution_reason: "manual_archive" });

    const bId = await insertOpenEvent({ fingerprint: "fp_ws_b", severity: "fatal", openedAt: at(0) });
    const updB = await pg.query<{ resolved_by: string; resolution_reason: string }>(
      `update public.ops_events
          set archived_at = $2, archived_by_user_id = 'user_b', resolved_at = $2, resolved_by = '  \t '
        where id = $1
        returning resolved_by, resolution_reason`,
      [bId, at(6)],
    );
    expect(updB.rows[0]).toEqual({ resolved_by: "user_b", resolution_reason: "manual_archive" });

    const cRow = await pg.query<{ id: string }>(
      `insert into public.ops_events (
         fingerprint, source, severity, title, message, environment,
         first_seen_at, last_seen_at, occurrence_count, archived_at, archived_by_user_id
       ) values (
         'fp_ws_c', 'test.ws', 'fatal', 'T', 'M', 'production',
         $1, $1, 1, $2, 'user_c'
       ) returning id`,
      [at(0), at(7)],
    );
    const updC = await pg.query<{ resolved_by: string; resolution_reason: string }>(
      `update public.ops_events
          set resolved_at = $2, resolved_by = '   '
        where id = $1
        returning resolved_by, resolution_reason`,
      [cRow.rows[0].id, at(7)],
    );
    expect(updC.rows[0]).toEqual({ resolved_by: "user_c", resolution_reason: "manual_archive" });

    // Verify SQL p95 on [0, 2, 17] ms equals 16 (matching integer-scaled TS interpolatePercentile).
    await pg.exec("truncate public.ops_event_resolutions, public.ops_events cascade");
    for (const [idx, ms] of [0, 2, 17].entries()) {
      const opened = "2027-01-02T12:00:00.000Z";
      const resolved = new Date(Date.parse(opened) + ms).toISOString();
      await pg.query(
        `insert into public.ops_events (
           fingerprint, source, severity, title, message, environment,
           first_seen_at, last_seen_at, occurrence_count, resolved_at, resolution_reason
         ) values ($1, 'test.p95', 'fatal', 'T', 'M', 'production', $2, $2, 1, $3, 'fixed')`,
        [`fp_p95_${idx}`, opened, resolved],
      );
    }
    const p95 = await pg.query<{ p50_mttr_ms: string; p95_mttr_ms: string }>(
      `select p50_mttr_ms::text, p95_mttr_ms::text
         from public.get_ops_events_mttr('2027-01-02T11:00:00Z', '2027-01-02T13:00:00Z', 'fatal', 'production')`,
    );
    expect(p95.rows[0]).toEqual({ p50_mttr_ms: "2", p95_mttr_ms: "16" });
  });
});
