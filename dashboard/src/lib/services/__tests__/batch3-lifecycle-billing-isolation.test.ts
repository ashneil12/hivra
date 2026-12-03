import { runDormantReclaimSweep } from "@/lib/recovery/dormant-reclaim";
import { enforceGraceExpiredComputeStop } from "@/lib/recovery/dunning-grace-enforce";
import { StripeWebhookService } from "@/lib/services/stripe-webhook-service";
import { supabaseAdmin } from "@/lib/supabase";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import {
  archiveProxmoxDormantInstance,
  deleteProxmoxInstance,
  getProxmoxInfrastructure,
  shutdownProxmoxInstance,
} from "@/lib/services/proxmox-instance-service";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: require("@/test-utils/supabase").createSupabaseMock().admin,
}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());
jest.mock("@/lib/billing/instance-entitlement", () => ({
  resolveEffectiveSubscription: jest.fn(),
  resolveWorkspaceCloudEntitlement: jest.fn().mockResolvedValue(null),
  hasTokenTierInGrace: jest.fn().mockResolvedValue(false),
}));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  archiveProxmoxDormantInstance: jest.fn(),
  deleteProxmoxInstance: jest.fn(),
  getProxmoxInfrastructure: jest.fn(),
  getProxmoxHostRoutingConfigFromInfrastructure: jest.fn(() => null),
  shutdownProxmoxInstance: jest.fn(),
  isProxmoxVmMissingResult: jest.fn(() => false),
}));

describe("Batch 3 lifecycle and billing isolation regressions", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("dormant-reclaim skips paid-entitled users even if paused beyond cutoff (P0-8)", async () => {
    process.env.HERMES_DORMANT_RECLAIM_ENABLED = "true";
    process.env.HERMES_DORMANT_RECLAIM_COMMIT = "true";
    process.env.HERMES_DORMANT_ARCHIVE_DIR = "/mnt/hermes-dormant";
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue({
      source: "stripe",
      plan: "operator",
      status: "active",
      instance_limit: 3,
    });
    const infra = {
      provider: "proxmox" as const,
      node: "node1",
      vmid: 500,
      privateIpv4: "10.250.20.10",
      gatewayHost: "paid.agents.hermesos.cloud",
    };
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(infra);

    const row = {
      id: "inst_paid",
      user_id: "user_paid",
      name: "Paid box",
      status: "stopped",
      lifecycle_state: "paused",
      paused_reason: "inactivity",
      resource_tier: "operator",
      host_id: "host_1",
      infrastructure_provider: "proxmox",
      proxmox_node: "node1",
      proxmox_vmid: 500,
      gateway_url: "https://paid.agents.hermesos.cloud",
      subdomain: "paid",
      config: { infrastructure: infra },
      created_at: "2026-05-01T00:00:00.000Z",
      last_activity_at: "2026-05-01T00:00:00.000Z",
      last_lifecycle_transition_at: "2026-05-02T00:00:00.000Z",
      cpu_limit: 2,
      ram_limit: 4096,
      disk_size_gb: 30,
    };

    const query: Record<string, jest.Mock> = {};
    query.select = jest.fn().mockReturnValue(query);
    query.eq = jest.fn().mockReturnValue(query);
    query.in = jest.fn().mockReturnValue(query);
    query.is = jest.fn().mockReturnValue(query);
    query.lt = jest.fn().mockReturnValue(query);
    query.gt = jest.fn().mockReturnValue(query);
    query.gte = jest.fn().mockReturnValue(query);
    query.order = jest.fn().mockReturnValue(query);
    query.update = jest.fn().mockReturnValue(query);
    query.maybeSingle = jest.fn().mockResolvedValue({ data: { id: row.id }, error: null });
    query.limit = jest.fn().mockImplementation(() => Promise.resolve({ data: [row], error: null }));

    const usageQuery: Record<string, jest.Mock> = {};
    usageQuery.select = jest.fn().mockReturnValue(usageQuery);
    usageQuery.eq = jest.fn().mockReturnValue(usageQuery);
    usageQuery.gt = jest.fn().mockReturnValue(usageQuery);
    usageQuery.gte = jest.fn().mockReturnValue(usageQuery);
    usageQuery.limit = jest.fn().mockResolvedValue({ data: [], error: null });

    (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
      if (table === "instance_usage_snapshots") return usageQuery;
      return query;
    });

    const summary = await runDormantReclaimSweep({
      now: new Date("2026-05-20T00:00:00.000Z"),
    });

    expect(summary.skipped).toBe(1);
    expect(summary.archived).toBe(0);
    expect(summary.reclaimed).toBe(0);
    expect(archiveProxmoxDormantInstance).not.toHaveBeenCalled();
    expect(deleteProxmoxInstance).not.toHaveBeenCalled();
  });

  it("dormant-reclaim skips archive/destroy when paused->archiving CAS loses (P0-8)", async () => {
    process.env.HERMES_DORMANT_RECLAIM_ENABLED = "true";
    process.env.HERMES_DORMANT_RECLAIM_COMMIT = "true";
    process.env.HERMES_DORMANT_ARCHIVE_DIR = "/mnt/hermes-dormant";
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue(null);
    const infra = {
      provider: "proxmox" as const,
      node: "node1",
      vmid: 501,
      privateIpv4: "10.250.20.11",
      gatewayHost: "cas.agents.hermesos.cloud",
    };
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(infra);

    const row = {
      id: "inst_cas",
      user_id: "user_cas",
      name: "CAS box",
      status: "stopped",
      lifecycle_state: "paused",
      paused_reason: "inactivity",
      resource_tier: "credit_base",
      host_id: "host_1",
      infrastructure_provider: "proxmox",
      proxmox_node: "node1",
      proxmox_vmid: 501,
      gateway_url: "https://cas.agents.hermesos.cloud",
      subdomain: "cas",
      config: { infrastructure: infra },
      created_at: "2026-05-01T00:00:00.000Z",
      last_activity_at: "2026-05-01T00:00:00.000Z",
      last_lifecycle_transition_at: "2026-05-02T00:00:00.000Z",
      cpu_limit: 1,
      ram_limit: 1024,
      disk_size_gb: 30,
    };

    const claimChain: Record<string, jest.Mock> = {};
    claimChain.eq = jest.fn().mockReturnValue(claimChain);
    claimChain.is = jest.fn().mockReturnValue(claimChain);
    claimChain.select = jest.fn().mockReturnValue(claimChain);
    claimChain.maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });

    const candidateQuery: Record<string, jest.Mock> = {};
    candidateQuery.select = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.eq = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.in = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.is = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.lt = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.order = jest.fn().mockReturnValue(candidateQuery);
    candidateQuery.maybeSingle = jest.fn().mockResolvedValue({
      data: {
        lifecycle_state: "active",
        paused_reason: null,
        last_lifecycle_transition_at: "2026-05-19T00:00:00.000Z",
        updated_at: "2026-05-19T00:00:00.000Z",
        config: row.config,
      },
      error: null,
    });
    candidateQuery.limit = jest.fn().mockResolvedValue({ data: [row], error: null });
    candidateQuery.update = jest.fn().mockReturnValue(claimChain);

    const usageQuery: Record<string, jest.Mock> = {};
    usageQuery.select = jest.fn().mockReturnValue(usageQuery);
    usageQuery.eq = jest.fn().mockReturnValue(usageQuery);
    usageQuery.gt = jest.fn().mockReturnValue(usageQuery);
    usageQuery.gte = jest.fn().mockReturnValue(usageQuery);
    usageQuery.limit = jest.fn().mockResolvedValue({ data: [], error: null });

    (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
      if (table === "instance_usage_snapshots") return usageQuery;
      return candidateQuery;
    });

    const summary = await runDormantReclaimSweep({
      now: new Date("2026-05-20T00:00:00.000Z"),
    });

    expect(summary.skipped).toBe(1);
    expect(archiveProxmoxDormantInstance).not.toHaveBeenCalled();
    expect(deleteProxmoxInstance).not.toHaveBeenCalled();
  });

  it("suspendInstancesForBilling scopes to hermesos surface and protects cold_archived rows (P0-9)", async () => {
    const filters: Array<[string, string, unknown]> = [];
    const chain: Record<string, unknown> = {
      eq: jest.fn((col: string, val: unknown) => { filters.push(["eq", col, val]); return chain; }),
      neq: jest.fn((col: string, val: unknown) => { filters.push(["neq", col, val]); return chain; }),
      not: jest.fn((col: string, op: string, val: unknown) => { filters.push([`not.${op}`, col, val]); return chain; }),
      is: jest.fn((col: string, val: unknown) => { filters.push(["is", col, val]); return chain; }),
      select: jest.fn().mockResolvedValue({ data: [{ id: "inst_1" }], error: null }),
    };
    (supabaseAdmin!.from as jest.Mock).mockReturnValue({
      update: jest.fn().mockReturnValue(chain),
    });

    await StripeWebhookService.suspendInstancesForBilling("user_1", "subscription_canceled");

    expect(filters).toContainEqual(["eq", "product_surface", "hermesos"]);
    expect(filters).toContainEqual(["is", "deleted_at", null]);
    const lifecycleFilter = filters.find(([op, col]) => op === "not.in" && col === "lifecycle_state");
    expect(String(lifecycleFilter?.[2])).toContain("cold_archived");
    expect(String(lifecycleFilter?.[2])).toContain("pending_deletion");
    expect(String(lifecycleFilter?.[2])).toContain("archiving");
    expect(String(lifecycleFilter?.[2])).toContain("restoring");
  });

  it("dunning-grace-enforce stops post-grace un-suspended rows (entitlement_reason=null) with exact null CAS (P1-1)", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue(null);
    const infra = {
      provider: "proxmox" as const,
      node: "node1",
      vmid: 502,
      privateIpv4: "10.250.20.12",
      gatewayHost: "grace.agents.hermesos.cloud",
    };
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(infra);
    (shutdownProxmoxInstance as jest.Mock).mockResolvedValue({ ok: true, stdout: "", stderr: "" });

    const updateFilters: Array<[string, string, unknown]> = [];
    let isUpdate = false;
    (supabaseAdmin!.from as jest.Mock).mockImplementation(() => {
      const builder: Record<string, unknown> = {
        select: jest.fn(() => builder),
        update: jest.fn(() => { isUpdate = true; return builder; }),
        eq: jest.fn((c: string, v: unknown) => { if (isUpdate) updateFilters.push(["eq", c, v]); return builder; }),
        or: jest.fn(() => builder),
        not: jest.fn(() => builder),
        is: jest.fn((c: string, v: unknown) => { if (isUpdate) updateFilters.push(["is", c, v]); return builder; }),
        then: (resolve: (v: unknown) => void) => {
          if (isUpdate) {
            resolve({ error: null });
          } else {
            resolve({
              data: [
                {
                  id: "inst_grace",
                  user_id: "user_grace",
                  proxmox_node: "node1",
                  proxmox_vmid: 502,
                  host_id: "host_1",
                  config: { infrastructure: infra },
                  infrastructure_provider: "proxmox",
                  entitlement_reason: null,
                },
              ],
              error: null,
            });
          }
        },
      };
      return builder;
    });

    const res = await enforceGraceExpiredComputeStop("user_grace", { live: true });

    expect(res.outcome).toBe("stopped");
    expect(res.affected).toBe(1);
    expect(shutdownProxmoxInstance).toHaveBeenCalledTimes(1);
    expect(updateFilters).toContainEqual(["is", "entitlement_reason", null]);
    expect(updateFilters).toContainEqual(["is", "deleted_at", null]);
  });
});
