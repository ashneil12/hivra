import { NextRequest } from "next/server";
import { isSecureCookieRequest } from "@/lib/self-host/request-origin";

describe("Wave 4A API security & validation regressions", () => {
  const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  afterEach(() => {
    if (originalAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = originalAppUrl;
  });

  describe("isSecureCookieRequest", () => {
    it("returns true behind an HTTPS Caddy reverse proxy even when internal request URL is http://", () => {
      delete process.env.NEXT_PUBLIC_APP_URL;
      const req = new NextRequest("http://127.0.0.1:3000/api/self-host/auth/login", {
        method: "POST",
        headers: { "x-forwarded-proto": "https, http" },
      });
      expect(isSecureCookieRequest(req)).toBe(true);
    });

    it("returns true when NEXT_PUBLIC_APP_URL is https://", () => {
      process.env.NEXT_PUBLIC_APP_URL = "https://panel.example.com";
      const req = new NextRequest("http://127.0.0.1:3000/api/self-host/auth/login", {
        method: "POST",
      });
      expect(isSecureCookieRequest(req)).toBe(true);
    });

    it("returns false for plain HTTP localhost without forwarded HTTPS", () => {
      delete process.env.NEXT_PUBLIC_APP_URL;
      const req = new NextRequest("http://127.0.0.1:3000/api/self-host/auth/login", {
        method: "POST",
      });
      expect(isSecureCookieRequest(req)).toBe(false);
    });
  });

  describe("lan-hosts/[id]/commands computers:exec & risk-gate regressions", () => {
    it("rejects shell execution for hub:write tokens lacking computers:exec scope", async () => {
      jest.resetModules();
      jest.doMock("@/lib/infrastructure/cli-auth", () => ({
        resolveHubUserId: jest.fn().mockResolvedValue({
          userId: "user_1",
          authMethod: "cli_token",
          scopes: ["hosts:write", "hosts:files", "hosts:jobs"],
        }),
        isDirectCliTokenRequest: jest.fn(() => true),
        hasCliScope: jest.fn((resolved, scope) => resolved.scopes.includes(scope)),
      }));
      jest.doMock("@/lib/authenticated-rate-limit", () => ({
        enforceAuthenticatedRouteRateLimit: jest.fn(() => null),
      }));

      const { POST } = await import("@/app/api/infrastructure/lan-hosts/[id]/commands/route");
      const req = new NextRequest(
        "https://hivra.cloud/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001/commands",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer hivra_cli_test" },
          body: JSON.stringify({ kind: "shell", command: "ls -la" }),
        },
      );
      const res = await POST(req, {
        params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain("computers:exec");
    });

    it("holds risky shell commands for approval via REST instead of queuing directly", async () => {
      jest.resetModules();
      const mockQueue = jest.fn();
      const mockSingle = jest.fn().mockResolvedValue({
        data: { id: "appr_1", risk_level: "critical", state: "held", created_at: "2026-12-07T00:00:00Z" },
        error: null,
      });
      jest.doMock("@/lib/infrastructure/cli-auth", () => ({
        resolveHubUserId: jest.fn().mockResolvedValue({
          userId: "user_1",
          authMethod: "cli_token",
          scopes: ["hosts:write", "computers:exec"],
        }),
        isDirectCliTokenRequest: jest.fn(() => true),
        hasCliScope: jest.fn((resolved, scope) => resolved.scopes.includes(scope)),
      }));
      jest.doMock("@/lib/authenticated-rate-limit", () => ({
        enforceAuthenticatedRouteRateLimit: jest.fn(() => null),
      }));
      jest.doMock("@/lib/infrastructure/lan-hosts", () => ({
        ...jest.requireActual("@/lib/infrastructure/lan-hosts"),
        queueLanHostCommand: mockQueue,
      }));
      jest.doMock("@/lib/supabase", () => ({
        supabaseAdmin: {
          from: jest.fn((table: string) => {
            if (table === "hivra_host_nodes") {
              const chain = {
                eq: () => chain,
                neq: () => chain,
                maybeSingle: jest.fn().mockResolvedValue({ data: { id: "00000000-0000-4000-8000-000000000001" }, error: null }),
              };
              return { select: () => chain };
            }
            return {
              insert: jest.fn(() => ({
                select: jest.fn(() => ({ single: mockSingle })),
              })),
            };
          }),
        },
      }));

      const { POST } = await import("@/app/api/infrastructure/lan-hosts/[id]/commands/route");
      const req = new NextRequest(
        "https://hivra.cloud/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001/commands",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer hivra_cli_test" },
          body: JSON.stringify({ kind: "shell", command: "cat ~/.ssh/id_ed25519" }),
        },
      );
      const res = await POST(req, {
        params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
      });
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.data.status).toBe("held_for_approval");
      expect(body.data.approvalId).toBe("appr_1");
      expect(mockQueue).not.toHaveBeenCalled();
    });
  });

  describe("brain/join nonce preservation on invalid key/signature", () => {
    it("rejects malformed publicKey with 422 without consuming the join nonce", async () => {
      jest.resetModules();
      const mockConsume = jest.fn();
      jest.doMock("@/lib/agent-network/brain-store", () => ({
        consumeBrainNonce: mockConsume,
        getOrgBrainConfig: jest.fn(),
      }));
      jest.doMock("@/lib/supabase", () => ({
        supabaseAdmin: {
          from: jest.fn(() => ({
            select: jest.fn(() => ({
              eq: jest.fn(() => ({
                eq: jest.fn(() => ({
                  maybeSingle: jest.fn().mockResolvedValue({
                    data: {
                      id: "00000000-0000-4000-8000-000000000020",
                      org_id: "00000000-0000-4000-8000-000000000010",
                      state: "pending",
                      owner_user_id: "user_1",
                    },
                    error: null,
                  }),
                })),
              })),
            })),
          })),
        },
      }));

      const { POST } = await import("@/app/api/agent-network/brain/join/route");
      const req = new NextRequest("https://hivra.cloud/api/agent-network/brain/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          orgId: "00000000-0000-4000-8000-000000000010",
          principalId: "00000000-0000-4000-8000-000000000020",
          publicKey: "not-a-valid-ed25519-key",
          nonce: "join-nonce-1",
          signature: "bad-sig",
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(422);
      expect(mockConsume).not.toHaveBeenCalled();
    });
  });

  describe("agent-network/moves revoked principal & CLI scope checks", () => {
    it("rejects suspended brain principal tokens on GET /api/agent-network/moves", async () => {
      jest.resetModules();
      jest.doMock("@/lib/agent-network/brain-token", () => ({
        extractBearerBrainToken: jest.fn(() => "hvra_brain_v1_fake"),
        verifyBrainAccessToken: jest.fn(() => ({
          ok: true,
          claims: {
            orgId: "00000000-0000-4000-8000-000000000010",
            principalId: "00000000-0000-4000-8000-000000000020",
          },
        })),
      }));
      jest.doMock("@/lib/supabase", () => ({
        supabaseAdmin: {
          from: jest.fn(() => ({
            select: jest.fn(() => ({
              eq: jest.fn(() => ({
                eq: jest.fn(() => ({
                  maybeSingle: jest.fn().mockResolvedValue({
                    data: { state: "suspended" },
                    error: null,
                  }),
                })),
              })),
            })),
          })),
        },
      }));

      const { GET } = await import("@/app/api/agent-network/moves/route");
      const req = new NextRequest("https://hivra.cloud/api/agent-network/moves", {
        headers: { authorization: "Bearer hvra_brain_v1_fake" },
      });
      const res = await GET(req);
      expect(res.status).toBe(401);
    });

    it("rejects hub:read-only CLI tokens on POST /api/agent-network/moves", async () => {
      jest.resetModules();
      jest.doMock("@/lib/agent-network/brain-token", () => ({
        extractBearerBrainToken: jest.fn(() => null),
        verifyBrainAccessToken: jest.fn(),
      }));
      jest.doMock("@/lib/infrastructure/cli-auth", () => ({
        resolveHubUserId: jest.fn().mockResolvedValue({
          userId: "user_1",
          authMethod: "cli_token",
          scopes: ["hosts:read", "computers:read"],
        }),
        isDirectCliTokenRequest: jest.fn(() => true),
        hasCliScope: jest.fn((resolved, scope) => resolved.scopes.includes(scope)),
      }));
      jest.doMock("@/lib/supabase", () => ({
        supabaseAdmin: {
          from: jest.fn(() => ({
            select: jest.fn(() => ({
              eq: jest.fn(() => ({
                eq: jest.fn(() => ({
                  maybeSingle: jest.fn().mockResolvedValue({
                    data: { id: "00000000-0000-4000-8000-000000000010" },
                    error: null,
                  }),
                })),
              })),
            })),
          })),
        },
      }));

      const { POST } = await import("@/app/api/agent-network/moves/route");
      const req = new NextRequest("https://hivra.cloud/api/agent-network/moves", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hivra_cli_readonly" },
        body: JSON.stringify({ target_computer_id: "comp_1" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(403);
    });
  });

  describe("spend-budgets JSON null -> 400 and 500 error sanitization", () => {
    it("returns 400 for JSON null and does not leak raw DB errors on 500", async () => {
      jest.resetModules();
      jest.doMock("@clerk/nextjs/server", () => ({
        auth: jest.fn().mockResolvedValue({ userId: "user_1" }),
      }));
      jest.doMock("@/lib/self-host/config", () => ({
        isLocalAuthMode: jest.fn(() => false),
        requireLocalJwtSecret: jest.fn(),
        SELF_HOST_SESSION_COOKIE: "hivra_session",
      }));
      jest.doMock("@/lib/supabase", () => ({
        supabaseAdmin: {
          from: jest.fn(() => ({
            select: jest.fn(() => ({
              eq: jest.fn(() => ({
                order: jest.fn(() => ({
                  limit: jest.fn().mockResolvedValue({
                    data: null,
                    error: { code: "42P01", message: "relation secret_internal_table does not exist" },
                  }),
                })),
              })),
            })),
          })),
        },
      }));

      const { GET, POST } = await import("@/app/api/infrastructure/spend-budgets/route");
      const nullReq = new NextRequest("https://hivra.cloud/api/infrastructure/spend-budgets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      });
      const nullRes = await POST(nullReq);
      expect(nullRes.status).toBe(400);

      const getReq = new NextRequest("https://hivra.cloud/api/infrastructure/spend-budgets");
      const getRes = await GET(getReq);
      expect(getRes.status).toBe(500);
      const body = await getRes.json();
      expect(body.error).toBe("Failed to load spend budgets.");
      expect(body.error).not.toContain("secret_internal_table");
    });
  });
});
