/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockIssueBrainNonce = jest.fn();
let mockFromHandler: (table: string) => unknown;

jest.mock("@/lib/agent-network/brain-store", () => ({
  issueBrainNonce: (...args: unknown[]) => mockIssueBrainNonce(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFromHandler(table),
  },
}));

import { POST } from "../route";

const ORG_ID = "11111111-1111-4111-8111-111111111111";

function makeRequest(
  body: Record<string, unknown>,
  ip: string,
): NextRequest {
  return new NextRequest("https://canary.hivra.cloud/api/agent-network/brain/challenge", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });
}

function mockPrincipalAndActiveCount(activeCount: number, countError: unknown = null) {
  mockFromHandler = (table: string) => {
    if (table === "hivra_principals") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({
          data: { id: "principal", org_id: ORG_ID, state: "joined" },
          error: null,
        }),
      };
    }
    if (table === "hivra_brain_join_nonces") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        is: jest.fn().mockReturnThis(),
        gt: jest.fn().mockResolvedValue({ count: activeCount, error: countError }),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  };
}

describe("POST /api/agent-network/brain/challenge rate limits & active cap", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIssueBrainNonce.mockResolvedValue({
      nonce: "nonce-1234567890abcdef",
      expiresAt: "2026-12-04T04:00:00Z",
    });
  });

  it("caps active unexpired challenges per (orgId, principalId, purpose)", async () => {
    const principalId = "00000000-0000-4000-8000-000000000001";
    mockPrincipalAndActiveCount(5);

    const res = await POST(makeRequest({ orgId: ORG_ID, principalId }, "198.51.100.10"));
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(mockIssueBrainNonce).not.toHaveBeenCalled();
  });

  it("fails closed with 500 when the active challenge count query fails", async () => {
    const principalId = "00000000-0000-4000-8000-000000000002";
    mockPrincipalAndActiveCount(0, { message: "db error" });

    const res = await POST(makeRequest({ orgId: ORG_ID, principalId }, "198.51.100.11"));
    expect(res.status).toBe(500);
    expect(mockIssueBrainNonce).not.toHaveBeenCalled();
  });

  it("enforces per-principal rate limiting across different IPs", async () => {
    const principalId = "00000000-0000-4000-8000-000000000003";
    mockPrincipalAndActiveCount(0);

    for (let i = 0; i < 10; i += 1) {
      const res = await POST(
        makeRequest({ orgId: ORG_ID, principalId }, `198.51.100.${20 + i}`),
      );
      expect(res.status).toBe(200);
    }

    const blocked = await POST(
      makeRequest({ orgId: ORG_ID, principalId }, "198.51.100.99"),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("enforces per-IP rate limiting across different principals", async () => {
    mockPrincipalAndActiveCount(0);
    const sharedIp = "198.51.100.200";

    for (let i = 0; i < 20; i += 1) {
      const principalId = `00000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`;
      const res = await POST(makeRequest({ orgId: ORG_ID, principalId }, sharedIp));
      expect(res.status).toBe(200);
    }

    const blocked = await POST(
      makeRequest(
        { orgId: ORG_ID, principalId: "00000000-0000-4000-8000-000000000099" },
        sharedIp,
      ),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });
});
