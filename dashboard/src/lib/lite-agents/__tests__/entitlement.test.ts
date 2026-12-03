import { resolveLiteAgentEntitlement } from "../entitlement";

const mockResolveHolderPerks = jest.fn();
const mockMaybeSingle = jest.fn();

jest.mock("@/lib/billing/holder-perks", () => ({
  resolveHolderPerks: (...args: unknown[]) => mockResolveHolderPerks(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: (...args: unknown[]) => mockMaybeSingle(...args),
        }),
      }),
    }),
  },
}));

describe("resolveLiteAgentEntitlement", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  it("reports zero spendable starterAllowance for paid non-holder accounts without a claim row", async () => {
    mockResolveHolderPerks.mockResolvedValue({
      cloudTier: null,
      paidPlan: "operator",
      paidSource: "stripe",
      veniceBoostActive: false,
      vmComputeBoostApplies: false,
      dailyCronQuota: 20,
      maxConcurrentTasks: 5,
      managedVeniceAvailableMicroUsd: 270_281,
      homeRelay: true,
      communityFleets: true,
      agentPacks: true,
      hivraLabEligible: true,
    });

    const ent = await resolveLiteAgentEntitlement("user_paid");
    expect(ent.allowed).toBe(true);
    expect(ent.tier).toBe("paid");
    expect(ent.managedVeniceAvailableMicroUsd).toBe(270_281);
    expect(ent.starterAllowance).toEqual({
      claimed: false,
      defaultModel: "deepseek-4.1-flash",
      grantedMicroUsd: 0,
      remainingMicroUsd: 0,
      dailyCapMicroUsd: 0,
      remainingDailyMicroUsd: 0,
    });
  });

  it("reports zero spendable starterAllowance for unclaimed holder accounts until a claim row exists", async () => {
    mockResolveHolderPerks.mockResolvedValue({
      cloudTier: "starter",
      paidPlan: null,
      paidSource: null,
      veniceBoostActive: false,
      vmComputeBoostApplies: false,
      dailyCronQuota: 3,
      maxConcurrentTasks: 2,
      managedVeniceAvailableMicroUsd: 0,
      homeRelay: false,
      communityFleets: false,
      agentPacks: true,
      hivraLabEligible: true,
    });

    const ent = await resolveLiteAgentEntitlement("user_starter_unclaimed");
    expect(ent.allowed).toBe(true);
    expect(ent.tier).toBe("starter");
    expect(ent.starterAllowance.claimed).toBe(false);
    expect(ent.starterAllowance.grantedMicroUsd).toBe(1_000_000);
    expect(ent.starterAllowance.remainingMicroUsd).toBe(0);
    expect(ent.starterAllowance.remainingDailyMicroUsd).toBe(0);
  });

  it("reports actual remaining total and daily balance when a claim row exists (including paid + holder)", async () => {
    const todayUtc = new Date().toISOString().slice(0, 10);
    mockResolveHolderPerks.mockResolvedValue({
      cloudTier: "builder",
      paidPlan: "operator",
      paidSource: "stripe",
      veniceBoostActive: false,
      vmComputeBoostApplies: false,
      dailyCronQuota: 20,
      maxConcurrentTasks: 5,
      managedVeniceAvailableMicroUsd: 500_000,
      homeRelay: true,
      communityFleets: true,
      agentPacks: true,
      hivraLabEligible: true,
    });
    mockMaybeSingle.mockResolvedValue({
      data: {
        id: "claim_1",
        user_id: "user_paid_holder",
        wallet_address: "0x1111111111111111111111111111111111111111",
        default_model: "deepseek-4.1-flash",
        granted_micro_usd: 1_000_000,
        spent_micro_usd: 300_000,
        daily_cap_micro_usd: 250_000,
        daily_day_utc: todayUtc,
        daily_spent_micro_usd: 40_000,
      },
      error: null,
    });

    const ent = await resolveLiteAgentEntitlement("user_paid_holder");
    expect(ent.tier).toBe("paid");
    expect(ent.starterAllowance).toEqual({
      claimed: true,
      defaultModel: "deepseek-4.1-flash",
      grantedMicroUsd: 1_000_000,
      remainingMicroUsd: 700_000,
      dailyCapMicroUsd: 250_000,
      remainingDailyMicroUsd: 210_000,
    });
  });
});
