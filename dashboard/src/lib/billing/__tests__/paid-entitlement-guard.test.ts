import { hasAnyPaidEntitlement } from "@/lib/billing/paid-entitlement-guard";
import {
  hasTokenTierInGrace,
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";

jest.mock("@/lib/billing/instance-entitlement", () => ({
  resolveEffectiveSubscription: jest.fn(),
  resolveWorkspaceCloudEntitlement: jest.fn(),
  hasTokenTierInGrace: jest.fn(),
}));

describe("hasAnyPaidEntitlement (fail-closed 5-lane + token-grace guard)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue(null);
    (resolveWorkspaceCloudEntitlement as jest.Mock).mockResolvedValue(null);
    (hasTokenTierInGrace as jest.Mock).mockResolvedValue(false);
  });

  it("returns false for blank userId or unpaid user across all 5 lanes", async () => {
    expect(await hasAnyPaidEntitlement(null)).toBe(false);
    expect(await hasAnyPaidEntitlement("   ")).toBe(false);
    expect(await hasAnyPaidEntitlement("user_free")).toBe(false);
    expect(resolveEffectiveSubscription).toHaveBeenCalledWith("user_free", { strict: true });
    expect(resolveWorkspaceCloudEntitlement).toHaveBeenCalledWith("user_free", { strict: true });
  });

  it("returns true for active paid subscription, token-tier grace, or workspace cloud lane", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValueOnce({
      source: "apple_iap",
      plan: "pro",
      status: "active",
      instance_limit: 2,
    });
    expect(await hasAnyPaidEntitlement("user_apple")).toBe(true);

    (hasTokenTierInGrace as jest.Mock).mockResolvedValueOnce(true);
    expect(await hasAnyPaidEntitlement("user_token_grace")).toBe(true);

    (resolveWorkspaceCloudEntitlement as jest.Mock).mockResolvedValueOnce({
      source: "workspace_cloud",
      plan: "team",
      status: "active",
      instance_limit: 5,
    });
    expect(await hasAnyPaidEntitlement("user_ws")).toBe(true);
  });

  it("fails closed (returns true) when any entitlement query throws during DB outage", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockRejectedValueOnce(new Error("db timeout"));
    expect(await hasAnyPaidEntitlement("user_outage")).toBe(true);
  });

  it("rethrows entitlement query errors when throwOnError is explicitly enabled", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockRejectedValueOnce(new Error("db timeout"));
    await expect(
      hasAnyPaidEntitlement("user_outage", { throwOnError: true }),
    ).rejects.toThrow("db timeout");
  });

  it("trims whitespace around userId before querying entitlement resolvers", async () => {
    expect(await hasAnyPaidEntitlement("  user_padded  ")).toBe(false);
    expect(resolveEffectiveSubscription).toHaveBeenCalledWith("user_padded", { strict: true });
    expect(hasTokenTierInGrace).toHaveBeenCalledWith("user_padded");
    expect(resolveWorkspaceCloudEntitlement).toHaveBeenCalledWith("user_padded", { strict: true });
  });
});
