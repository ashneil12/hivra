import { NextRequest } from "next/server";

import { POST } from "../route";

const mockAuth = jest.fn();
const mockSingle = jest.fn();
const mockUpsert = jest.fn();
const mockMaybeSingle = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: jest.fn(() => false),
  requireLocalJwtSecret: jest.fn(),
  SELF_HOST_SESSION_COOKIE: "hivra_session",
}));

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => {
      const chain = {
        eq: () => chain,
        maybeSingle: (...mArgs: unknown[]) => mockMaybeSingle(...mArgs),
      };
      return {
        select: () => chain,
        upsert: (...args: unknown[]) => {
          mockUpsert(...args);
          return {
            select: () => ({
              single: (...sArgs: unknown[]) => mockSingle(...sArgs),
            }),
          };
        },
      };
    }),
  },
}));

describe("POST /api/infrastructure/spend-budgets", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
    mockSingle.mockResolvedValue({
      data: {
        id: "budget_1",
        scope_type: "agent",
        scope_id: "agent_1",
        window_period: "2026-12-08",
        max_usd: 25,
        max_tokens: null,
        max_wall_seconds: null,
        used_usd: 0,
        used_tokens: 0,
        used_wall_seconds: 0,
        halted_at: null,
      },
      error: null,
    });
  });

  it.each([
    ["non-numeric string", { scopeType: "agent", scopeId: "agent_1", maxUsd: "abc" }],
    ["zero", { scopeType: "agent", scopeId: "agent_1", maxUsd: 0 }],
    ["negative number", { scopeType: "agent", scopeId: "agent_1", maxUsd: -5 }],
    ["boolean", { scopeType: "agent", scopeId: "agent_1", maxUsd: true }],
    ["invalid maxTokens", { scopeType: "agent", scopeId: "agent_1", maxTokens: -10 }],
    ["invalid maxWallSeconds", { scopeType: "agent", scopeId: "agent_1", maxWallSeconds: 0 }],
  ])("rejects %s with 400 instead of saving unlimited null", async (_label, payload) => {
    const req = new NextRequest("https://hivra.test/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("rejects raw NaN JSON literal with 400", async () => {
    const req = new NextRequest("https://hivra.test/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"scopeType":"agent","scopeId":"agent_1","maxUsd":NaN}',
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("saves valid positive maxUsd with 200", async () => {
    const req = new NextRequest("https://hivra.test/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeType: "agent", scopeId: "agent_1", maxUsd: 25 }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ max_usd: 25 }),
      expect.anything(),
    );
  });

  it("preserves existing monotonic used_usd when caller passes a lower value", async () => {
    mockMaybeSingle.mockResolvedValue({
      data: { used_usd: 12.5, used_tokens: 4000, used_wall_seconds: 120, halted_at: null },
      error: null,
    });
    const req = new NextRequest("https://hivra.test/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeType: "agent", scopeId: "agent_1", maxUsd: 25, usedUsd: 1 }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ max_usd: 25, used_usd: 12.5, used_tokens: 4000, used_wall_seconds: 120 }),
      expect.anything(),
    );
  });
});
