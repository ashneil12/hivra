import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

describe("reconcile_stale_subscription_state_to_free surface isolation (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("downgrades hermesos instances while leaving workspace_cloud instances untouched (Batch 3 regression)", async () => {
    const userId = "user_iso_pglite_1";
    const observedAt = "2026-11-01T00:00:00.000Z";
    const hermesId = "00000000-0000-4000-8000-000000001009";
    const wsCloudId = "00000000-0000-4000-8000-000000001010";

    await db.query(
      `insert into public.hermes_subscriptions (user_id, plan, status, stripe_subscription_id, updated_at)
       values ($1, 'operator', 'active', 'sub_stale_1', $2)`,
      [userId, observedAt]
    );

    await db.query(
      `insert into public.hermes_instances (id, user_id, name, status, product_surface, resource_tier, cpu_limit, ram_limit)
       values
         ($1, $3, 'Hivra Box', 'running', 'hermesos', 'operator', 2, 4096),
         ($2, $3, 'WS Cloud Box', 'running', 'workspace_cloud', 'operator', 2, 4096)`,
      [hermesId, wsCloudId, userId]
    );

    const res = await db.query<{ result: Record<string, unknown> }>(
      `select public.reconcile_stale_subscription_state_to_free($1, 'operator', 'active', 'sub_stale_1', $2::timestamptz, now()) as result`,
      [userId, observedAt]
    );
    expect(res.rows[0]?.result?.subscription_updated).toBe(true);

    const rows = await db.query<{ id: string; product_surface: string; resource_tier: string; cpu_limit: number; ram_limit: number }>(
      "select id, product_surface, resource_tier, cpu_limit, ram_limit from public.hermes_instances where user_id = $1 order by id",
      [userId]
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r]));

    expect(byId[hermesId].resource_tier).toBe("credit_base");
    expect(Number(byId[hermesId].cpu_limit)).toBe(0.5);
    expect(Number(byId[hermesId].ram_limit)).toBe(1024);

    // Workspace Cloud row must NEVER be downgraded by Hivra subscription reconciliation
    expect(byId[wsCloudId].resource_tier).toBe("operator");
    expect(Number(byId[wsCloudId].cpu_limit)).toBe(2);
    expect(Number(byId[wsCloudId].ram_limit)).toBe(4096);
  });
});
