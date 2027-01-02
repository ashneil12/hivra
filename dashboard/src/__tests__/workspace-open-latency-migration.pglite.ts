import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

async function runAsRole(
  db: PGlite,
  role: "anon" | "authenticated" | "service_role",
  sql: string,
  params?: unknown[],
) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("reset role");
  }
}

describe("workspace_open_latency_events migration, RLS & constraints (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("denies anon and authenticated access and enables RLS on workspace_open_latency_events", async () => {
    const rls = await db.query(
      "select relrowsecurity from pg_class where relname = 'workspace_open_latency_events'",
    );
    expect((rls.rows[0] as { relrowsecurity: boolean }).relrowsecurity).toBe(true);

    for (const role of ["anon", "authenticated"] as const) {
      await expect(
        runAsRole(db, role, "select * from public.workspace_open_latency_events"),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        runAsRole(
          db,
          role,
          `insert into public.workspace_open_latency_events
             (open_id, resource_kind, resource_id, stage, outcome, duration_ms, source)
           values ($1, 'hivra_agent', $2, 'wake_agent', 'ok', 120, 'test')`,
          [
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
          ],
        ),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it("allows service_role to stitch correlated open_id spans end to end", async () => {
    const openId = "33333333-3333-4333-8333-333333333333";
    const agentId = "44444444-4444-4444-8444-444444444444";

    const stages: Array<[string, number, string]> = [
      ["container_ready", 18400, "provision-callback"],
      ["app_ready", 9200, "proxmox-provision-poll"],
      ["wake_agent", 1420, "api-hivra-agent-wake"],
      ["broker_issue", 45, "api-workspace-sessions-issue"],
      ["broker_exchange", 38, "api-workspace-sessions-exchange"],
      ["readiness_probe", 210, "client-workspace-open"],
      ["chat_alive", 640, "client-workspace-open"],
    ];

    for (const [stage, durationMs, source] of stages) {
      await runAsRole(
        db,
        "service_role",
        `insert into public.workspace_open_latency_events
           (open_id, resource_kind, resource_id, stage, outcome, duration_ms, source, runtime, detail)
         values ($1, 'hivra_agent', $2, $3, 'ok', $4, $5, 'claude-code', $6::jsonb)`,
        [openId, agentId, stage, durationMs, source, JSON.stringify({ step: stage })],
      );
    }

    const res = await runAsRole(
      db,
      "service_role",
      `select stage, duration_ms, runtime, detail
         from public.workspace_open_latency_events
        where open_id = $1
        order by id asc`,
      [openId],
    );

    expect(res.rows).toHaveLength(stages.length);
    expect(
      (res.rows as Array<{ stage: string; duration_ms: number }>).map((r) => [
        r.stage,
        r.duration_ms,
      ]),
    ).toEqual(stages.map(([stage, durationMs]) => [stage, durationMs]));
  });

  it("enforces resource_kind, stage, outcome, duration_ms, source, and detail object checks", async () => {
    const openId = "55555555-5555-4555-8555-555555555555";
    const resourceId = "66666666-6666-4666-8666-666666666666";

    const invalidCases: Array<[string, unknown[]]> = [
      [
        "invalid resource_kind",
        [openId, "unknown_kind", resourceId, "wake_agent", "ok", 10, "test", "{}"],
      ],
      [
        "invalid stage",
        [openId, "hivra_agent", resourceId, "unknown_stage", "ok", 10, "test", "{}"],
      ],
      [
        "invalid outcome",
        [openId, "hivra_agent", resourceId, "wake_agent", "bogus", 10, "test", "{}"],
      ],
      [
        "negative duration_ms",
        [openId, "hivra_agent", resourceId, "wake_agent", "ok", -1, "test", "{}"],
      ],
      [
        "duration_ms above 24h cap",
        [openId, "hivra_agent", resourceId, "wake_agent", "ok", 86400001, "test", "{}"],
      ],
      [
        "empty source",
        [openId, "hivra_agent", resourceId, "wake_agent", "ok", 10, "", "{}"],
      ],
      [
        "non-object detail",
        [openId, "hivra_agent", resourceId, "wake_agent", "ok", 10, "test", "[]"],
      ],
    ];

    for (const [, params] of invalidCases) {
      await expect(
        runAsRole(
          db,
          "service_role",
          `insert into public.workspace_open_latency_events
             (open_id, resource_kind, resource_id, stage, outcome, duration_ms, source, detail)
           values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          params,
        ),
      ).rejects.toThrow(/check constraint/i);
    }
  });

  it("atomically merges provision stages and preserves container_ready_at across out-of-order callbacks", async () => {
    const agentId = "77777777-7777-4777-8777-777777777777";
    const opId = "88888888-8888-4888-8888-888888888888";

    await db.query(
      `insert into public.hivra_agents (id, user_id, type, name, status, operation_id, operation_kind, operation_started_at, operation_payload)
       values ($1, 'u_prov_stage', 'codex', 'StageBox', 'provisioning', $2, 'provision', now(), '{"vmid": 912}'::jsonb)`,
      [agentId, opId],
    );

    // anon/authenticated cannot execute the RPC
    for (const role of ["anon", "authenticated"] as const) {
      await expect(
        runAsRole(
          db,
          role,
          "select * from public.record_hivra_provision_stage($1, $2, 'guest_ssh_wait', 'Connecting to computer', true)",
          [agentId, opId],
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    // First post-cloud-init callback stamps container_ready_at and returns newly_marked=true
    const first = await runAsRole(
      db,
      "service_role",
      "select * from public.record_hivra_provision_stage($1, $2, 'guest_ssh_wait', 'Connecting to computer', true)",
      [agentId, opId],
    );
    const firstRow = first.rows[0] as {
      agent_row: { operation_payload: Record<string, unknown> };
      container_ready_newly_marked: boolean;
    };
    expect(firstRow.container_ready_newly_marked).toBe(true);
    const stampedAt = firstRow.agent_row.operation_payload.container_ready_at;
    expect(typeof stampedAt).toBe("string");
    expect(firstRow.agent_row.operation_payload.vmid).toBe(912);

    // Second concurrent container-ready callback preserves timestamp and returns newly_marked=false
    const second = await runAsRole(
      db,
      "service_role",
      "select * from public.record_hivra_provision_stage($1, $2, 'bundle_handoff', 'Sending setup package', true)",
      [agentId, opId],
    );
    const secondRow = second.rows[0] as {
      agent_row: { operation_payload: Record<string, unknown> };
      container_ready_newly_marked: boolean;
    };
    expect(secondRow.container_ready_newly_marked).toBe(false);
    expect(secondRow.agent_row.operation_payload.container_ready_at).toBe(stampedAt);

    // Delayed out-of-order vm_booting callback NEVER wipes container_ready_at
    const delayed = await runAsRole(
      db,
      "service_role",
      "select * from public.record_hivra_provision_stage($1, $2, 'vm_booting', 'Booting computer', false)",
      [agentId, opId],
    );
    const delayedRow = delayed.rows[0] as {
      agent_row: { operation_payload: Record<string, unknown> };
      container_ready_newly_marked: boolean;
    };
    expect(delayedRow.container_ready_newly_marked).toBe(false);
    expect(delayedRow.agent_row.operation_payload.container_ready_at).toBe(stampedAt);
  });
});
