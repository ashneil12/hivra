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

interface MockTableState {
  usdcPasses?: { data: unknown; error: { code?: string; message: string } | null };
  holderAdmissions?: { data: unknown; error: { code?: string; message: string } | null };
  userWallets?: { data: unknown; error: { code?: string; message: string } | null };
  tokenQuals?: { data: unknown; error: { code?: string; message: string } | null };
}

const mockDbState: { current: MockTableState } = { current: {} };

function buildMockDb(state: MockTableState) {
  return {
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const resolveTable = () => {
        if (table === "hivra_usdc_passes") return state.usdcPasses ?? { data: [], error: null };
        if (table === "holder_admissions") return state.holderAdmissions ?? { data: null, error: null };
        if (table === "user_wallets") return state.userWallets ?? { data: [], error: null };
        if (table === "token_tier_qualifications") return state.tokenQuals ?? { data: [], error: null };
        return { data: [], error: null };
      };
      for (const method of ["select", "eq", "gt", "in", "not", "is"]) {
        chain[method] = () => chain;
      }
      chain.limit = async () => resolveTable();
      chain.maybeSingle = async () => resolveTable();
      return chain;
    },
  };
}

jest.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return buildMockDb(mockDbState.current);
  },
}));

describe("hasAnyPaidEntitlement (fail-closed 7-lane + token-grace guard)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDbState.current = {};
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue(null);
    (resolveWorkspaceCloudEntitlement as jest.Mock).mockResolvedValue(null);
    (hasTokenTierInGrace as jest.Mock).mockResolvedValue(false);
  });

  it("returns false for blank userId or unpaid user across all 7 lanes", async () => {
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

  it("returns true for active Base USDC Pass and admitted Phase-1 v2 holder seats", async () => {
    mockDbState.current = {
      usdcPasses: { data: [{ id: "pass_1" }], error: null },
    };
    expect(await hasAnyPaidEntitlement("user_usdc_pass")).toBe(true);

    mockDbState.current = {
      usdcPasses: { data: [], error: null },
      holderAdmissions: { data: { tier: "max_v2", token_key: "hivra" }, error: null },
      userWallets: { data: [{ id: "w_1", verification_method: "signature", metadata: null }], error: null },
      tokenQuals: { data: [{ id: "q_1" }], error: null },
    };
    expect(await hasAnyPaidEntitlement("user_holder_v2")).toBe(true);

    // Unbound primary wallet must NOT keep holder_v2 entitlement
    mockDbState.current = {
      usdcPasses: { data: [], error: null },
      holderAdmissions: { data: { tier: "max_v2", token_key: "hivra" }, error: null },
      userWallets: { data: [], error: null },
      tokenQuals: { data: [{ id: "q_1" }], error: null },
    };
    expect(await hasAnyPaidEntitlement("user_holder_v2_unbound")).toBe(false);
  });

  it("tolerates missing-table/column errors (42P01/PGRST205/42703) for OSS self-host compatibility", async () => {
    mockDbState.current = {
      usdcPasses: { data: null, error: { code: "42P01", message: "relation does not exist" } },
      holderAdmissions: { data: null, error: { code: "42703", message: "column legacy_frozen does not exist" } },
    };
    expect(await hasAnyPaidEntitlement("user_oss_free")).toBe(false);
  });

  it("fails closed (returns true) when any entitlement query throws or hits a real DB error", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockRejectedValueOnce(new Error("db timeout"));
    expect(await hasAnyPaidEntitlement("user_outage")).toBe(true);

    mockDbState.current = {
      usdcPasses: { data: null, error: { code: "57014", message: "statement timeout" } },
    };
    expect(await hasAnyPaidEntitlement("user_usdc_db_err")).toBe(true);

    mockDbState.current = {
      usdcPasses: { data: [], error: null },
      holderAdmissions: { data: null, error: { code: "57014", message: "admission timeout" } },
    };
    expect(await hasAnyPaidEntitlement("user_adm_db_err")).toBe(true);

    mockDbState.current = {
      usdcPasses: { data: [], error: null },
      holderAdmissions: { data: { tier: "max_v2", token_key: "hivra" }, error: null },
      userWallets: { data: null, error: { code: "57014", message: "wallet timeout" } },
      tokenQuals: { data: [{ id: "q_1" }], error: null },
    };
    expect(await hasAnyPaidEntitlement("user_wallet_db_err")).toBe(true);

    mockDbState.current = {
      usdcPasses: { data: [], error: null },
      holderAdmissions: { data: { tier: "max_v2", token_key: "hivra" }, error: null },
      userWallets: { data: [{ id: "w_1", verification_method: "signature", metadata: null }], error: null },
      tokenQuals: { data: null, error: { code: "57014", message: "qual timeout" } },
    };
    expect(await hasAnyPaidEntitlement("user_qual_db_err")).toBe(true);
  });

  it("rethrows entitlement query errors when throwOnError is explicitly enabled", async () => {
    (resolveEffectiveSubscription as jest.Mock).mockRejectedValueOnce(new Error("db timeout"));
    await expect(
      hasAnyPaidEntitlement("user_outage", { throwOnError: true }),
    ).rejects.toThrow("db timeout");

    mockDbState.current = {
      usdcPasses: { data: null, error: { code: "57014", message: "statement timeout" } },
    };
    await expect(
      hasAnyPaidEntitlement("user_usdc_db_err", { throwOnError: true }),
    ).rejects.toThrow("USDC pass entitlement could not be read");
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
