import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

describe("hivra_agent_attachments worker lease serialization & delete guard (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("serializes concurrent worker claims via worker_lease_until and allows delete while claimed (Batch 4 regression)", async () => {
    const sourceId = "00000000-0000-4000-8000-000000001011";
    const opId = "00000000-0000-4000-8000-000000001012";
    const transferId = "00000000-0000-4000-8000-000000001013";
    const identityId = "00000000-0000-4000-8000-000000001014";

    await db.query(
      `insert into public.hivra_agents (
         id, user_id, type, name, status, desired_state, computer_profile,
         computer_substrate, proxmox_host, vmid, ip,
         infrastructure_binding_token_hash, infrastructure_binding_token_enforced,
         managed_provisioner_channel
       ) values (
         $1, 'owner_lease', 'linux-desktop', 'Ubuntu Lease Box', 'running', 'running', 'ubuntu-desktop',
         'proxmox-kvm', 'fixturenode1', 1123, '10.241.0.23',
         repeat('a', 64), true, 'canary'
       )`,
      [sourceId]
    );

    const mappingRes = await db.query<{ result: { computer_id: string; last_source_event_id: string } }>(
      "select to_jsonb(m) as result from public.hivra_canonical_source_mappings m where source_id = $1",
      [sourceId]
    );
    const mapping = mappingRes.rows[0].result;

    const authRes = await db.query<{ result: Record<string, unknown> }>(
      "select public.hivra_desktop_prepare_authority(a) as result from public.hivra_agents a where id = $1",
      [sourceId]
    );
    const authority = authRes.rows[0].result;

    await db.query(
      "select public.transfer_hivra_canonical_relationship_authority($1, $2, $3, 1, $4)",
      ["owner_lease", mapping.computer_id, mapping.last_source_event_id, transferId]
    );

    const intent = {
      agentIdentityId: identityId,
      runtimeId: "codex",
      agentName: "Attached agent",
      installerSha256: "b".repeat(64),
    };

    const begun = await db.query<{ result: { operationId: string; phase: string } }>(
      "select public.begin_hivra_agent_attachment($1, $2, $3, $4, $5::jsonb, $6::jsonb) as result",
      ["owner_lease", mapping.computer_id, opId, 2, JSON.stringify(authority), JSON.stringify(intent)]
    );
    expect(begun.rows[0]?.result).toMatchObject({ operationId: opId, phase: "claimed" });

    // Worker 1 claims the open attachment work item
    const worker1 = await db.query<{ items: Array<{ kind: string; id: string }> }>(
      "select public.list_open_hivra_agent_attachment_work(10) as items"
    );
    const items1 = worker1.rows[0]?.items ?? [];
    expect(items1).toHaveLength(1);
    expect(items1[0]).toMatchObject({ kind: "attach", id: opId });

    // Worker 2 polling concurrently must NOT receive the leased item
    const worker2 = await db.query<{ items: Array<{ kind: string; id: string }> }>(
      "select public.list_open_hivra_agent_attachment_work(10) as items"
    );
    expect(worker2.rows[0]?.items ?? []).toHaveLength(0);

    // Releasing the lease makes the item claimable again on the next poll
    const released = await db.query<{ ok: boolean }>(
      "select public.release_hivra_agent_attachment_work_lease('attach', $1) as ok",
      [opId]
    );
    expect(released.rows[0]?.ok).toBe(true);

    const worker3 = await db.query<{ items: Array<{ kind: string; id: string }> }>(
      "select public.list_open_hivra_agent_attachment_work(10) as items"
    );
    expect(worker3.rows[0]?.items ?? []).toHaveLength(1);

    // Owner requesting desired_state='deleted' must be allowed even while lease is active
    await db.query("update public.hivra_agents set desired_state = 'deleted' where id = $1", [sourceId]);
    const deletedState = await db.query<{ desired_state: string }>(
      "select desired_state from public.hivra_agents where id = $1",
      [sourceId]
    );
    expect(deletedState.rows[0]?.desired_state).toBe("deleted");
  });
});
