jest.mock("@clerk/nextjs/server", () => ({ auth: jest.fn() }));
jest.mock("@/lib/billing/instance-entitlement", () => ({ resolveEffectiveSubscription: jest.fn() }));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: jest.fn().mockReturnValue(null),
  RATE_LIMIT_PRESETS: { settingsWrite: { limit: 30, windowMs: 60_000 } },
}));
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn().mockReturnValue(true),
}));

const mockUpsert = jest.fn();
const mockPrefRow = { current: null as { control_mode: string; oversubscription_ratio: number } | null };

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "user_pool_preferences") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: mockPrefRow.current, error: null }),
            }),
          }),
          upsert: (...args: unknown[]) => mockUpsert(...args),
        };
      }
      if (table === "hivra_agents") {
        return {
          select: () => ({
            eq: () => ({
              neq: async () => ({
                data: [
                  { id: "a1", name: "Builder", status: "running", sleep_state: null, cpu: 1, ram: 2, isolation_driver: "kvm" },
                ],
                error: null,
              }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  },
}));

import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { GET, PATCH } from "../route";

describe("/api/pools/telemetry", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrefRow.current = null;
    mockUpsert.mockResolvedValue({ error: null });
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: "user_pool_1" });
    (resolveEffectiveSubscription as jest.Mock).mockResolvedValue({
      plan: "operator",
      status: "active",
      source: "stripe",
    });
  });

  it("returns saved preference and telemetry on GET", async () => {
    mockPrefRow.current = { control_mode: "advanced", oversubscription_ratio: 2.5 };
    const res = await GET(new Request("https://canary.hermesos.cloud/api/pools/telemetry"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.preference).toEqual({ mode: "advanced", oversubscriptionRatio: 2.5 });
    expect(json.telemetry.appliedOversubscriptionRatio).toBe(2.5);
    expect(json.telemetry.storagePoolGb).toBe(40);
  });

  it("persists clamped oversubscription ratio on PATCH", async () => {
    const res = await PATCH(
      new NextRequest("https://canary.hermesos.cloud/api/pools/telemetry", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: "https://canary.hermesos.cloud" },
        body: JSON.stringify({ mode: "advanced", oversubscriptionRatio: 3.0 }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "user_pool_1",
        control_mode: "advanced",
        oversubscription_ratio: 3.0,
      }),
      { onConflict: "user_id" },
    );
    const json = await res.json();
    expect(json.preference).toEqual({ mode: "advanced", oversubscriptionRatio: 3.0 });
    expect(json.telemetry.effectiveCpuCap).toBe(6);
  });

  it("rejects out-of-range oversubscription ratio on PATCH", async () => {
    const res = await PATCH(
      new NextRequest("https://canary.hermesos.cloud/api/pools/telemetry", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "advanced", oversubscriptionRatio: 5.0 }),
      }),
    );
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});
