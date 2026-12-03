import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

async function runAsRole(db: PGlite, role: "anon" | "authenticated" | "service_role", sql: string) {
  await db.exec(`set role ${role}`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role");
  }
}

describe("hivra wake foundation tables, grants & constraints (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("denies anon and authenticated access on hivra_agent_ingress and hivra_agent_channel_wake", async () => {
    for (const table of ["hivra_agent_ingress", "hivra_agent_channel_wake"]) {
      for (const role of ["anon", "authenticated"] as const) {
        await expect(
          runAsRole(db, role, `select * from public.${table}`)
        ).rejects.toThrow(/permission denied/i);
      }
      const res = await runAsRole(db, "service_role", `select count(*)::int as c from public.${table}`);
      expect((res.rows[0] as { c: number }).c).toBe(0);
    }
  });

  it("enforces mode/phase checks, unique host metrics ports, and ON DELETE CASCADE", async () => {
    const hostId = "fixturenode-wake-1";
    const agent1 = "00000000-0000-4000-8000-000000001007";
    const agent2 = "00000000-0000-4000-8000-000000001008";

    await db.query(
      "insert into public.proxmox_hosts (id, total_cpu, total_ram_mb) values ($1, 16, 32768)",
      [hostId]
    );
    await db.query(
      "insert into public.hivra_agents (id, user_id, type, name, status) values ($1, 'u_wake', 'hermes', 'W1', 'running'), ($2, 'u_wake', 'hermes', 'W2', 'running')",
      [agent1, agent2]
    );

    await expect(
      db.query(
        "insert into public.hivra_agent_ingress (agent_id, vmid, host_id, mode, phase) values ($1, 501, $2, 'invalid_mode', 'none')",
        [agent1, hostId]
      )
    ).rejects.toThrow(/check constraint/i);

    await expect(
      db.query(
        "insert into public.hivra_agent_ingress (agent_id, vmid, host_id, mode, phase) values ($1, 501, $2, 'host', 'bogus_phase')",
        [agent1, hostId]
      )
    ).rejects.toThrow(/check constraint/i);

    await db.query(
      "insert into public.hivra_agent_ingress (agent_id, vmid, host_id, mode, phase, metrics_port) values ($1, 501, $2, 'host', 'cutover', 9101)",
      [agent1, hostId]
    );

    await expect(
      db.query(
        "insert into public.hivra_agent_ingress (agent_id, vmid, host_id, mode, phase, metrics_port) values ($1, 502, $2, 'host', 'cutover', 9101)",
        [agent2, hostId]
      )
    ).rejects.toThrow(/duplicate key|hivra_agent_ingress_host_metrics_port_idx/i);

    await db.query("delete from public.hivra_agents where id = $1", [agent1]);
    const afterCascade = await db.query(
      "select agent_id from public.hivra_agent_ingress where agent_id = $1",
      [agent1]
    );
    expect(afterCascade.rows).toHaveLength(0);
  });
});
