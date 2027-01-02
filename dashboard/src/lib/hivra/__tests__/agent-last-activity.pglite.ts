/** @jest-environment node */

import type { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openMigratedDatabase, readMigration } = require("../../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: (options?: { through?: string; skip?: string[]; setup?: string }) => Promise<PGlite>;
  readMigration: (name: string) => string;
};

const TARGET_MIGRATION = "20270102070500_hivra_agents_last_activity_at.sql";

const OWNER_ID = "user_last_activity_owner";
const ATTACKER_ID = "user_last_activity_attacker";
const OPERATOR_ID = "user_last_activity_operator";
const CONNECTION_ID = "00000000-0000-4000-8000-000000000201";
const TARGET_ID = "00000000-0000-4000-8000-000000000202";
const DEST_CONNECTION_ID = "00000000-0000-4000-8000-000000000203";
const DEST_TARGET_ID = "00000000-0000-4000-8000-000000000204";
const ADAPTER_SHA = "a".repeat(64);
const RUNTIME_SHA = "b".repeat(64);
const HOST_DIGEST = "c".repeat(64);
const DEST_HOST_DIGEST = "d".repeat(64);
const FIXTURE_IMAGE = "python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285";

function buildCapabilities(hostIdentityDigest: string) {
  return {
    kind: "gvisor",
    launchReady: true,
    hostIdentityDigest,
    adapter: { version: "2026.10.20.1", sha256: ADAPTER_SHA },
    runtime: { path: "/usr/local/bin/runsc", sha256: RUNTIME_SHA },
    runtimeCompatibility: { contractVersion: 1, supportedWorkloadKinds: ["linux-terminal"] },
    resourcePolicy: { reservationEqualsMaximum: true, aggregateAdmission: "serialized-host-headroom-v1" },
    access: { terminal: "owner-gated-command-v1", publicPorts: false },
    desktop: false,
    windows: false,
  };
}

let launchSeq = 1;
function nextLaunchUuid(): string {
  const n = launchSeq++;
  return `00000000-0000-4000-8000-${String(2000 + n).padStart(12, "0")}`;
}

jest.setTimeout(90_000);

describe("hivra_agents.last_activity_at migration & managed gVisor guard (real PGlite)", () => {
  let db: PGlite;

  async function rpc<T>(name: string, ...args: unknown[]): Promise<T> {
    const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
    const res = await db.query<{ result: T }>(`select public.${name}(${placeholders}) as result`, args);
    return res.rows[0]!.result;
  }

  function buildReceipt(state: "running" | "stopped", computerId: string, sandboxId: string) {
    return {
      version: 1,
      state,
      computerId,
      sandboxId,
      cpu: 0.5,
      memoryMb: 2048,
      adapterVersion: "2026.10.20.1",
      isolationClass: "application-kernel",
      isolationDriver: "gvisor-runsc",
      outerHostBoundary: "operator-owned-host",
      runtime: "runsc",
      reservationEqualsMaximum: true,
      publicPorts: [],
      image: FIXTURE_IMAGE,
      workspace: `hivra-gvisor-workspace-${sandboxId}`,
      network: `hivra-gvisor-net-${sandboxId}`,
    };
  }

  async function seedManagedHost(): Promise<void> {
    await db.query(
      `insert into public.infrastructure_connections
         (id, user_id, provider, name, status, ssh_host, ssh_host_fingerprint_sha256, revision)
       values
         ($1, $2, 'host', 'Fixture Host', 'ready', '192.0.2.11', repeat('f', 64), 7),
         ($3, $2, 'host', 'Fixture Dest Host', 'ready', '192.0.2.12', repeat('e', 64), 7)`,
      [CONNECTION_ID, OPERATOR_ID, DEST_CONNECTION_ID],
    );
    await db.query(
      `insert into public.deployment_targets
         (id, user_id, connection_id, external_id, display_name, status, evidence_connection_revision,
          isolation_class, supported_isolation_drivers, capabilities, last_preflight_at)
       values
         ($1, $2, $3, 'gvisor-' || repeat('b', 24), 'Fixture Target', 'ready', 7,
          'application-kernel', array['gvisor-runsc'], $4::jsonb, clock_timestamp()),
         ($5, $2, $6, 'gvisor-' || repeat('d', 24), 'Fixture Dest Target', 'ready', 7,
          'application-kernel', array['gvisor-runsc'], $7::jsonb, clock_timestamp())`,
      [
        TARGET_ID,
        OPERATOR_ID,
        CONNECTION_ID,
        buildCapabilities(HOST_DIGEST),
        DEST_TARGET_ID,
        DEST_CONNECTION_ID,
        buildCapabilities(DEST_HOST_DIGEST),
      ],
    );
  }

  async function provisionManagedSandbox(userId = OWNER_ID): Promise<{ computerId: string; sandboxId: string }> {
    await db.exec("set role service_role");
    const reserved = await rpc<{ status: string; computerId: string; operationId: string }>(
      "reserve_hivra_managed_gvisor",
      userId,
      nextLaunchUuid(),
      "Managed Sandbox",
      0.5,
      2,
      10,
      OPERATOR_ID,
      CONNECTION_ID,
      TARGET_ID,
      7,
      ADAPTER_SHA,
      RUNTIME_SHA,
      16,
      16384,
      8,
      8192,
    );
    expect(reserved.status).toBe("reserved");
    const claim = await rpc<{ claimId: string; sandboxId: string }>(
      "claim_hivra_managed_gvisor_dispatch",
      userId,
      reserved.computerId,
      reserved.operationId,
    );
    const ok = await rpc<boolean>(
      "complete_hivra_managed_gvisor_ready",
      userId,
      reserved.computerId,
      reserved.operationId,
      claim.claimId,
      buildReceipt("running", reserved.computerId, claim.sandboxId),
    );
    expect(ok).toBe(true);
    await db.exec("reset role");
    return { computerId: reserved.computerId, sandboxId: claim.sandboxId };
  }

  beforeAll(async () => {
    db = await openMigratedDatabase({
      setup: "alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;",
    });
    // Rerun migration to verify strict idempotency.
    await db.exec(readMigration(TARGET_MIGRATION));
    await seedManagedHost();
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.exec(`
      reset role;
      update canary_qa_writer_private.scope
         set owner_id = null, host_id = null, vmid = null, principal = null, expires_at = null
       where singleton;
      truncate table
        public.hivra_agent_activity,
        public.hivra_agent_activity_hours,
        public.hivra_managed_gvisor_tier_handoffs,
        public.hivra_managed_gvisor_bindings,
        public.hivra_agents
      cascade;
    `);
  });

  it("enforces strict service_role-only grants and pinned search_path on new and updated functions", async () => {
    const touchSig = "public.touch_hivra_agent_last_activity(uuid, text, timestamptz, integer)";
    const recordSig = "public.hivra_record_agent_activity(uuid, text, text, timestamptz, boolean, text, timestamptz, timestamptz, timestamptz, integer, integer, boolean, timestamptz[])";
    const guardSig = "public.guard_hivra_managed_gvisor_reservation()";
    const tierGuardSig = "public.guard_hivra_gvisor_tier_handoff()";

    for (const sig of [touchSig, recordSig, guardSig, tierGuardSig]) {
      for (const role of ["public", "anon", "authenticated"]) {
        const res = await db.query<{ exec: boolean }>(
          "select has_function_privilege($1, $2, 'EXECUTE') as exec",
          [role, sig],
        );
        expect(res.rows[0]?.exec).toBe(false);
      }
      const cfg = await db.query<{ proconfig: string[] | null }>(
        "select proconfig from pg_proc where oid = $1::regprocedure",
        [sig],
      );
      expect(cfg.rows[0]?.proconfig).toContain("search_path=pg_catalog, pg_temp");
    }

    expect(
      (await db.query<{ exec: boolean }>("select has_function_privilege('service_role', $1, 'EXECUTE') as exec", [touchSig])).rows[0]?.exec,
    ).toBe(true);
    expect(
      (await db.query<{ exec: boolean }>("select has_function_privilege('service_role', $1, 'EXECUTE') as exec", [recordSig])).rows[0]?.exec,
    ).toBe(true);
    for (const trigSig of [guardSig, tierGuardSig]) {
      expect(
        (await db.query<{ exec: boolean }>("select has_function_privilege('service_role', $1, 'EXECUTE') as exec", [trigSig])).rows[0]?.exec,
      ).toBe(false);
    }
  });

  it("stamps last_activity_at monotonically with >15m write throttle, clock-skew guard, and owner scoping", async () => {
    const inserted = await db.query<{ id: string }>(
      "insert into public.hivra_agents (user_id, type, name, status) values ($1, 'codex', 'My Agent', 'running') returning id",
      [OWNER_ID],
    );
    const agentId = inserted.rows[0]!.id;

    await db.exec("set role service_role");

    // Cross-tenant IDOR fails closed.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, ATTACKER_ID, "2026-12-01T10:00:00Z", 900)).toBe(false);

    // Initial null -> T0 succeeds.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T10:00:00Z", 900)).toBe(true);

    // Within 15m (T0 + 10m and exact T0 + 15m) is throttled (0 writes).
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T10:10:00Z", 900)).toBe(false);
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T10:15:00Z", 900)).toBe(false);

    // Strictly > 15m stale (T0 + 15m 1s) advances.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T10:15:01Z", 900)).toBe(true);

    // Backwards timestamp never regresses.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T09:00:00Z", 0)).toBe(false);

    // Non-finite and skewed far-future timestamps (> clock_timestamp() + 5m) are rejected cleanly.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "infinity", 0)).toBe(false);
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "-infinity", 0)).toBe(false);
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2099-01-01T00:00:00Z", 0)).toBe(false);

    // Large int4 throttle never throws 22008 overflow.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T11:00:00Z", 2147483647)).toBe(false);

    const row = await db.query<{ ts: string }>(
      "select to_char(last_activity_at at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') as ts from public.hivra_agents where id = $1",
      [agentId],
    );
    expect(row.rows[0]?.ts).toBe("2026-12-01T10:15:01Z");

    // Deleted rows are never stamped.
    await db.exec("reset role");
    await db.query("update public.hivra_agents set status = 'deleted' where id = $1", [agentId]);
    await db.exec("set role service_role");
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, OWNER_ID, "2026-12-01T12:00:00Z", 900)).toBe(false);
  });

  it("allows monotonic last_activity_at updates on managed gVisor rows without 55000 while keeping compute/lifecycle columns immutable", async () => {
    const { computerId, sandboxId } = await provisionManagedSandbox(OWNER_ID);

    await db.exec("set role service_role");

    // First activity stamp succeeds without Postgres 55000.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T10:00:00Z", 900)).toBe(true);
    // Throttled repeat within 15m returns false.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T10:10:00Z", 900)).toBe(false);
    // Advancing >15m succeeds without Postgres 55000.
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T10:20:00Z", 900)).toBe(true);

    // Direct regression or clearing of last_activity_at on managed gVisor row MUST throw 55000.
    await expect(
      db.query("update public.hivra_agents set last_activity_at = null where id = $1", [computerId]),
    ).rejects.toThrow(/managed gVisor reservation is immutable/);
    await expect(
      db.query("update public.hivra_agents set last_activity_at = '2026-12-01T09:00:00Z' where id = $1", [computerId]),
    ).rejects.toThrow(/managed gVisor reservation is immutable/);

    // Piggybacking compute column changes alongside last_activity_at MUST throw 55000.
    await expect(
      db.query("update public.hivra_agents set last_activity_at = '2026-12-01T11:00:00Z', cpu = 4 where id = $1", [computerId]),
    ).rejects.toThrow(/managed gVisor reservation is immutable/);

    // Managed lifecycle stop transition still succeeds after last_activity_at is set.
    const stopClaim = await rpc<{ status: string; operationId: string; sandboxId: string }>(
      "claim_hivra_managed_gvisor_lifecycle",
      OWNER_ID,
      computerId,
      "stop",
    );
    expect(stopClaim.status).toBe("claimed");
    const stopDone = await rpc<{ status: string } | null>(
      "complete_hivra_managed_gvisor_lifecycle",
      OWNER_ID,
      computerId,
      stopClaim.operationId,
      "stop",
      buildReceipt("stopped", computerId, sandboxId),
    );
    expect(stopDone?.status).toBe("stopped");
  });

  it("allows monotonic last_activity_at updates on tier-handed-off managed gVisor sandboxes in running/sleeping phases while keeping other columns and checkpointing immutable", async () => {
    const { computerId, sandboxId } = await provisionManagedSandbox(OWNER_ID);
    const destSandboxId = nextLaunchUuid();
    const generation = nextLaunchUuid();

    await db.query(
      `insert into public.hivra_managed_gvisor_tier_handoffs (
         computer_id, customer_id, operator_id, generation, phase,
         source_connection_id, source_target_id, source_revision, source_sandbox_id, source_host_identity_digest,
         destination_connection_id, destination_target_id, destination_revision, destination_sandbox_id, destination_host_identity_digest,
         adapter_sha256, runtime_sha256, checkpoint_receipt, health_receipt, expires_at
       ) values (
         $1, $2, $3, $4, 'running',
         $5, $6, 7, $7, $8,
         $9, $10, 7, $11, $12,
         $13, $14, '{"ok":true}'::jsonb, '{"ok":true}'::jsonb, clock_timestamp() + interval '1 day'
       )`,
      [
        computerId,
        OWNER_ID,
        OPERATOR_ID,
        generation,
        CONNECTION_ID,
        TARGET_ID,
        sandboxId,
        HOST_DIGEST,
        DEST_CONNECTION_ID,
        DEST_TARGET_ID,
        destSandboxId,
        DEST_HOST_DIGEST,
        ADAPTER_SHA,
        RUNTIME_SHA,
      ],
    );

    await db.exec("set role service_role");
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T10:00:00Z", 900)).toBe(true);

    // Sleeping tier handoff also allows monotonic last_activity_at updates.
    await db.exec("reset role");
    await db.query(
      "update public.hivra_managed_gvisor_tier_handoffs set phase = 'sleeping', health_receipt = null where computer_id = $1",
      [computerId],
    );
    await db.exec("set role service_role");
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T10:20:00Z", 900)).toBe(true);

    // Non-last_activity_at column mutation is still refused with 55000.
    await expect(
      db.query("update public.hivra_agents set last_activity_at = '2026-12-01T11:00:00Z', name = 'Tampered' where id = $1", [computerId]),
    ).rejects.toThrow(/tier handoff/);

    // Checkpointing phase stays blocked and touch_hivra_agent_last_activity absorbs 55000 safely.
    await db.exec("reset role");
    await db.query(
      "update public.hivra_managed_gvisor_tier_handoffs set phase = 'checkpointing', checkpoint_receipt = null, health_receipt = null where computer_id = $1",
      [computerId],
    );
    await db.exec("set role service_role");
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", computerId, OWNER_ID, "2026-12-01T11:00:00Z", 900)).toBe(false);
  });

  it("absorbs Canary QA writer fence P0060 inside touch_hivra_agent_last_activity without rolling back hivra_record_agent_activity", async () => {
    const qaOwner = "user_canaryQaFenceOwner1";
    const inserted = await db.query<{ id: string }>(
      "insert into public.hivra_agents (user_id, type, name, status) values ($1, 'openclaw', 'QA Fenced Agent', 'running') returning id",
      [qaOwner],
    );
    const agentId = inserted.rows[0]!.id;

    // Activate Canary QA writer fence for this owner so non-QA writes to hivra_agents raise P0060.
    await db.query(
      `update canary_qa_writer_private.scope
          set owner_id = $1, host_id = 'pve-qa', vmid = 555, principal = null, expires_at = null
        where singleton`,
      [qaOwner],
    );

    await db.exec("set role service_role");
    expect(await rpc<boolean>("touch_hivra_agent_last_activity", agentId, qaOwner, "2026-12-01T10:00:00Z", 0)).toBe(false);

    // hivra_record_agent_activity MUST commit its activity & hour rows cleanly without rollback.
    await db.query(
      `select public.hivra_record_agent_activity(
        p_agent_id => $1, p_user_id => $2, p_agent_type => 'openclaw',
        p_observed_at => '2026-12-01T10:20:00Z'::timestamptz, p_reachable => true,
        p_last_used_at => '2026-12-01T10:19:00Z'::timestamptz,
        p_open_connections => 1, p_used_hours => array['2026-12-01T10:00:00Z'::timestamptz]
      )`,
      [agentId, qaOwner],
    );

    await db.exec("reset role");
    const activityCount = await db.query<{ count: string }>(
      "select count(*)::text as count from public.hivra_agent_activity where agent_id = $1",
      [agentId],
    );
    const hoursCount = await db.query<{ count: string }>(
      "select count(*)::text as count from public.hivra_agent_activity_hours where agent_id = $1 and active_samples = 1",
      [agentId],
    );
    expect(activityCount.rows[0]?.count).toBe("1");
    expect(hoursCount.rows[0]?.count).toBe("1");
  });

  it("stamps hivra_agents.last_activity_at from hivra_record_agent_activity ONLY on active=true samples", async () => {
    const inserted = await db.query<{ id: string }>(
      "insert into public.hivra_agents (user_id, type, name, status) values ($1, 'openclaw', 'Sampler Agent', 'running') returning id",
      [OWNER_ID],
    );
    const agentId = inserted.rows[0]!.id;

    await db.exec("set role service_role");

    // 1. Quiet/idle sample (p_used_hours = '{}'): must NOT stamp last_activity_at.
    await db.query(
      `select public.hivra_record_agent_activity(
        p_agent_id => $1, p_user_id => $2, p_agent_type => 'openclaw',
        p_observed_at => '2026-12-01T10:05:00Z'::timestamptz, p_reachable => true,
        p_open_connections => 0, p_active_runs => 0, p_terminal_attached => false,
        p_used_hours => '{}'::timestamptz[]
      )`,
      [agentId, OWNER_ID],
    );
    expect(
      (await db.query<{ last_activity_at: string | null }>("select last_activity_at from public.hivra_agents where id = $1", [agentId])).rows[0]?.last_activity_at,
    ).toBeNull();

    // 2. Unreachable sample: must NOT stamp last_activity_at.
    await db.query(
      `select public.hivra_record_agent_activity(
        p_agent_id => $1, p_user_id => $2, p_agent_type => 'openclaw',
        p_observed_at => '2026-12-01T10:10:00Z'::timestamptz, p_reachable => false
      )`,
      [agentId, OWNER_ID],
    );
    expect(
      (await db.query<{ last_activity_at: string | null }>("select last_activity_at from public.hivra_agents where id = $1", [agentId])).rows[0]?.last_activity_at,
    ).toBeNull();

    // 3. Active sample (p_used_hours non-empty): DOES stamp last_activity_at.
    await db.query(
      `select public.hivra_record_agent_activity(
        p_agent_id => $1, p_user_id => $2, p_agent_type => 'openclaw',
        p_observed_at => '2026-12-01T10:20:00Z'::timestamptz, p_reachable => true,
        p_last_used_at => '2026-12-01T10:19:00Z'::timestamptz,
        p_open_connections => 1, p_used_hours => array['2026-12-01T10:00:00Z'::timestamptz]
      )`,
      [agentId, OWNER_ID],
    );
    const stamped = await db.query<{ ts: string }>(
      "select to_char(last_activity_at at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') as ts from public.hivra_agents where id = $1",
      [agentId],
    );
    expect(stamped.rows[0]?.ts).toBe("2026-12-01T10:19:00Z");

    // 4. Late sample (older p_observed_at) is dropped and never changes last_activity_at.
    await db.query(
      `select public.hivra_record_agent_activity(
        p_agent_id => $1, p_user_id => $2, p_agent_type => 'openclaw',
        p_observed_at => '2026-12-01T10:15:00Z'::timestamptz, p_reachable => true,
        p_last_used_at => '2026-12-01T11:30:00Z'::timestamptz,
        p_open_connections => 1, p_used_hours => array['2026-12-01T11:00:00Z'::timestamptz]
      )`,
      [agentId, OWNER_ID],
    );
    const afterLate = await db.query<{ ts: string }>(
      "select to_char(last_activity_at at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') as ts from public.hivra_agents where id = $1",
      [agentId],
    );
    expect(afterLate.rows[0]?.ts).toBe("2026-12-01T10:19:00Z");
  });
});
