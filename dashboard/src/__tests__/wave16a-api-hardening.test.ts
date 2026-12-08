import { NextRequest } from "next/server";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(async () => ({ userId: "user_wave16a" })),
}));

jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: jest.fn(),
  hasCliScope: jest.fn(() => true),
  isDirectCliTokenRequest: jest.fn(() => true),
}));

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(() => "tok"),
  verifyBrainAccessToken: jest.fn(() => ({
    ok: true,
    claims: { orgId: "11111111-1111-4111-8111-111111111111", principalId: "22222222-2222-4222-8222-222222222222" },
  })),
}));

const mockMaybeSingle = jest.fn();
const mockUpsert = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "agent_spend_budgets") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: () => mockMaybeSingle(),
                  }),
                }),
              }),
            }),
          }),
          upsert: (...args: unknown[]) => mockUpsert(...args),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  },
}));

import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { POST as spendBudgetsPost } from "@/app/api/infrastructure/spend-budgets/route";
import { POST as autoEnrollPost } from "@/app/api/account/shared-memory/clients/auto-enroll/route";
import { POST as meshAckPost } from "@/app/api/agent-network/mesh/messages/[messageId]/ack/route";

describe("wave16a API route hardening regressions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_wave16a", isCliToken: true, scopes: ["hosts:write"] });
  });

  it("spend-budgets fails closed with 500 when existing budget lookup errors instead of resetting spend to 0", async () => {
    mockMaybeSingle.mockResolvedValue({ data: null, error: { message: "connection timeout" } });

    const req = new NextRequest("http://localhost/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer hvt_test" },
      body: JSON.stringify({ scopeType: "user", maxUsd: 50 }),
    });

    const res = await spendBudgetsPost(req);
    expect(res.status).toBe(500);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("shared-memory auto-enroll rejects oversized request bodies with 413", async () => {
    const huge = JSON.stringify({ label: "x".repeat(20_000) });
    const req = new NextRequest("http://localhost/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(huge.length) },
      body: huge,
    });

    const res = await autoEnrollPost(req);
    expect(res.status).toBe(413);
  });

  it("mesh message ack rejects oversized request bodies with 413", async () => {
    const huge = JSON.stringify({ status: "answered", pad: "a".repeat(12_000) });
    const req = new NextRequest("http://localhost/api/agent-network/mesh/messages/33333333-3333-4333-8333-333333333333/ack", {
      method: "POST",
      headers: { authorization: "Bearer brain_tok", "content-type": "application/json", "content-length": String(huge.length) },
      body: huge,
    });

    const res = await meshAckPost(req, {
      params: Promise.resolve({ messageId: "33333333-3333-4333-8333-333333333333" }),
    });
    expect(res.status).toBe(413);
  });
});
