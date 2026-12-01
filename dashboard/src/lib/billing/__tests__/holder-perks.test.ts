jest.mock("@/lib/billing/instance-entitlement", () => ({ resolveEffectiveSubscription: jest.fn() }));
jest.mock("@/lib/billing/venice-compute-boost", () => ({ isVeniceBoostEligible: jest.fn() }));
jest.mock("@/lib/billing/managed-venice-wallets", () => ({ getManagedVeniceWalletSummary: jest.fn() }));

const mockCloudRows = { current: [] as Array<{ tier: string; status: string }> };
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "cloud_holder_qualifications") {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: mockCloudRows.current, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  },
}));

import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { getManagedVeniceWalletSummary } from "@/lib/billing/managed-venice-wallets";
import { isVeniceBoostEligible } from "@/lib/billing/venice-compute-boost";
import { resolveHolderPerks } from "../holder-perks";

describe("resolveHolderPerks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCloudRows.current = [];
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue(null);
    (isVeniceBoostEligible as jest.Mock).mockResolvedValue(false);
    (getManagedVeniceWalletSummary as jest.Mock).mockResolvedValue({
      card: { availableMicroUsd: 0 },
      hermesos: { availableMicroUsd: 0 },
    });
  });

  it("grants Starter ($5) base 3/day cron quota and doubles it to 6/day when Venice boost stacks", async () => {
    mockCloudRows.current = [{ tier: "starter", status: "active" }];
    const base = await resolveHolderPerks("user_s");
    expect(base.cloudTier).toBe("starter");
    expect(base.dailyCronQuota).toBe(3);
    expect(base.maxConcurrentTasks).toBe(2);
    expect(base.hivraLabEligible).toBe(true);
    expect(base.homeRelay).toBe(false);

    (isVeniceBoostEligible as jest.Mock).mockResolvedValueOnce(true);
    const boosted = await resolveHolderPerks("user_s");
    expect(boosted.veniceBoostActive).toBe(true);
    expect(boosted.dailyCronQuota).toBe(6);
    expect(boosted.maxConcurrentTasks).toBe(4);
    expect(boosted.vmComputeBoostApplies).toBe(false);
  });

  it("grants Builder ($25) 20/day cron quota, Home Relay, Fleets, Packs, and Managed Venice balance", async () => {
    mockCloudRows.current = [{ tier: "builder", status: "active" }];
    (getManagedVeniceWalletSummary as jest.Mock).mockResolvedValueOnce({
      card: { availableMicroUsd: 2_500_000 },
      hermesos: { availableMicroUsd: 1_500_000 },
    });

    const perks = await resolveHolderPerks("user_b");
    expect(perks.cloudTier).toBe("builder");
    expect(perks.dailyCronQuota).toBe(20);
    expect(perks.homeRelay).toBe(true);
    expect(perks.communityFleets).toBe(true);
    expect(perks.agentPacks).toBe(true);
    expect(perks.managedVeniceAvailableMicroUsd).toBe(4_000_000);
  });

  it("stacks Venice VM compute boost on yearly token paid plans while preserving reserved holder-seat accounting", async () => {
    (isVeniceBoostEligible as jest.Mock).mockResolvedValue(true);

    (resolveEffectiveSubscription as jest.Mock).mockResolvedValueOnce({
      plan: "operator",
      status: "active",
      source: "token_yearly",
    });
    const yearly = await resolveHolderPerks("user_yearly");
    expect(yearly.vmComputeBoostApplies).toBe(true);
    expect(yearly.dailyCronQuota).toBe(40);

    (resolveEffectiveSubscription as jest.Mock).mockResolvedValueOnce({
      plan: "operator",
      status: "active",
      source: "token_holding",
    });
    const holding = await resolveHolderPerks("user_holding");
    expect(holding.vmComputeBoostApplies).toBe(false);
    expect(holding.dailyCronQuota).toBe(40);
  });
});
