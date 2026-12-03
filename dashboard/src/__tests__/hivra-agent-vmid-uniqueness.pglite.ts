import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

describe("hivra_agents active (proxmox_host, vmid) uniqueness (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("rejects two active agents sharing a Proxmox host + VMID, and allows reuse after delete", async () => {
    const firstId = "00000000-0000-4000-8000-000000001002";
    const secondId = "00000000-0000-4000-8000-000000001003";
    const thirdId = "00000000-0000-4000-8000-000000001004";

    await db.query(
      `insert into public.hivra_agents (id, user_id, type, name, proxmox_host, vmid, status)
       values ($1, 'user_vmid_1', 'hermes', 'Box A', 'fixturenode1', 901, 'running')`,
      [firstId]
    );

    await expect(
      db.query(
        `insert into public.hivra_agents (id, user_id, type, name, proxmox_host, vmid, status)
         values ($1, 'user_vmid_2', 'hermes', 'Box B', 'fixturenode1', 901, 'provisioning')`,
        [secondId]
      )
    ).rejects.toThrow(/duplicate key|hivra_agents_active_proxmox_host_vmid_idx/i);

    await db.query("update public.hivra_agents set status = 'deleted' where id = $1", [firstId]);

    await db.query(
      `insert into public.hivra_agents (id, user_id, type, name, proxmox_host, vmid, status)
       values ($1, 'user_vmid_2', 'hermes', 'Box C', 'fixturenode1', 901, 'running')`,
      [thirdId]
    );

    const active = await db.query<{ id: string }>(
      "select id from public.hivra_agents where proxmox_host = 'fixturenode1' and vmid = 901 and status <> 'deleted'"
    );
    expect(active.rows.map((r) => r.id)).toEqual([thirdId]);
  });

  it("enforces VMID uniqueness across legacy empty-host rows (coalesce(nullif(proxmox_host, ''), '__legacy__'))", async () => {
    const legacyA = "00000000-0000-4000-8000-000000001005";
    const legacyB = "00000000-0000-4000-8000-000000001006";

    await db.query(
      `insert into public.hivra_agents (id, user_id, type, name, proxmox_host, vmid, status)
       values ($1, 'user_vmid_3', 'hermes', 'Legacy A', '', 902, 'running')`,
      [legacyA]
    );

    await expect(
      db.query(
        `insert into public.hivra_agents (id, user_id, type, name, proxmox_host, vmid, status)
         values ($1, 'user_vmid_4', 'hermes', 'Legacy B', '', 902, 'running')`,
        [legacyB]
      )
    ).rejects.toThrow(/duplicate key|hivra_agents_active_proxmox_host_vmid_idx/i);
  });
});
