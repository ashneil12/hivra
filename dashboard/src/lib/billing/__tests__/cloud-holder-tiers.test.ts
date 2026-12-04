import {
  CLOUD_HOLDER_TIER_TERMS,
  CLOUD_STARTER_ALLOWANCE_MICRO_USD,
  CLOUD_STARTER_DAILY_CAP_MICRO_USD,
  CLOUD_STARTER_DEFAULT_MODEL,
  COMMAND_INITIAL_HOLDER_SEATS,
  COMMAND_YEARLY_TOKEN_USD,
  PER_BOX_HOLDER_SEAT_RELEASES_128GB,
  bestQualifyingCloudHolderTier,
  cloudHolderThresholdCode,
  cloudHolderUsdCents,
} from "../cloud-holder-tiers";

describe("cloud-holder-tiers", () => {
  it("locks the Starter ($5), Builder ($25), allowance, and 128GB per-box release terms", () => {
    expect(CLOUD_HOLDER_TIER_TERMS.starter).toMatchObject({
      usd: 5,
      usdCents: 500,
      maxPersonalAgents: 1,
      starterInferenceMicroUsd: 1_000_000,
      starterDailyCapMicroUsd: 250_000,
      defaultModel: "deepseek-4.1-flash",
      homeRelay: false,
      communityFleets: false,
      agentPacks: false,
    });
    expect(CLOUD_HOLDER_TIER_TERMS.builder).toMatchObject({
      usd: 25,
      usdCents: 2_500,
      maxPersonalAgents: 5,
      starterInferenceMicroUsd: 1_000_000,
      starterDailyCapMicroUsd: 250_000,
      defaultModel: "deepseek-4.1-flash",
      homeRelay: true,
      communityFleets: true,
      agentPacks: true,
    });
    expect(CLOUD_STARTER_DEFAULT_MODEL).toBe("deepseek-4.1-flash");
    expect(CLOUD_STARTER_ALLOWANCE_MICRO_USD).toBe(1_000_000);
    expect(CLOUD_STARTER_DAILY_CAP_MICRO_USD).toBe(250_000);
    expect(PER_BOX_HOLDER_SEAT_RELEASES_128GB).toEqual({ pro: 5, power: 5, command: 2 });
    expect(COMMAND_YEARLY_TOKEN_USD).toBe(749);
    expect(COMMAND_INITIAL_HOLDER_SEATS).toBe(6);
  });

  it("maps threshold codes and USD cents accurately", () => {
    expect(cloudHolderThresholdCode("starter")).toBe("STARTER_STANDARD");
    expect(cloudHolderThresholdCode("builder")).toBe("BUILDER_STANDARD");
    expect(cloudHolderUsdCents("starter")).toBe(500);
    expect(cloudHolderUsdCents("builder")).toBe(2_500);
  });

  it("picks the highest qualifying cloud-holder tier", () => {
    const thresholds = {
      starter: { tier: "starter" as const, code: "STARTER_STANDARD" as const, amount: 100n },
      builder: { tier: "builder" as const, code: "BUILDER_STANDARD" as const, amount: 500n },
    };
    expect(bestQualifyingCloudHolderTier(0n, thresholds)).toBeNull();
    expect(bestQualifyingCloudHolderTier(99n, thresholds)).toBeNull();
    expect(bestQualifyingCloudHolderTier(100n, thresholds)).toBe("starter");
    expect(bestQualifyingCloudHolderTier(499n, thresholds)).toBe("starter");
    expect(bestQualifyingCloudHolderTier(500n, thresholds)).toBe("builder");
    expect(bestQualifyingCloudHolderTier(9999n, thresholds)).toBe("builder");
  });
});
