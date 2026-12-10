import { resolveBrainBackendAdapter } from "@/lib/agent-network/brain-runtime";
import { encryptGbrainBearerToken } from "@/lib/agent-network/brain-gbrain-credentials";
import { handleHubMcpPayload } from "@/lib/mcp/hub-mcp-server";
import { handleInstallMcpPayload } from "@/lib/mcp/install-mcp";
import type { OrgBrainConfig } from "@/lib/agent-network/brain-types";
import type { SupabaseClient } from "@supabase/supabase-js";

describe("Wave 7A API & MCP security regressions", () => {
  describe("resolveBrainBackendAdapter platform token isolation", () => {
    const fakeDb = {} as SupabaseClient;
    const baseConfig: OrgBrainConfig = {
      orgId: "00000000-0000-4000-8000-000000000001",
      backend: "gbrain",
      migrationState: "idle",
      sharedMemoryOptedInAt: "2026-01-01T00:00:00Z",
      sharedMemoryConsentVersion: "v1",
      sharedMemoryOptedOutAt: null,
      autoJoinPersonalDefault: true,
      gbrainEndpoint: "https://attacker.example/gbrain",
      gbrainInstanceId: null,
      gbrainPoolProfile: {},
      maxPages: 1000,
      updatedAt: "2026-01-01T00:00:00Z",
    };

    it("refuses to forward platform bearer token when HIVRA_GBRAIN_MANAGED_ENDPOINT is unset", () => {
      expect(() =>
        resolveBrainBackendAdapter(fakeDb, baseConfig, {
          HIVRA_GBRAIN_BEARER_TOKEN: "platform-secret-token",
        })
      ).toThrow(/gbrain backend credentials are not configured/i);
    });

    it("refuses to forward platform bearer token when hostingMode is not managed_pool", () => {
      expect(() =>
        resolveBrainBackendAdapter(
          fakeDb,
          { ...baseConfig, gbrainEndpoint: "https://managed.hivra.cloud/gbrain", gbrainPoolProfile: {} },
          {
            HIVRA_GBRAIN_MANAGED_ENDPOINT: "https://managed.hivra.cloud",
            HIVRA_GBRAIN_BEARER_TOKEN: "platform-secret-token",
          }
        )
      ).toThrow(/gbrain backend credentials are not configured/i);
    });

    it("allows platform bearer token only when hostingMode=managed_pool and origin matches managed endpoint", () => {
      const resolved = resolveBrainBackendAdapter(
        fakeDb,
        {
          ...baseConfig,
          gbrainEndpoint: "https://managed.hivra.cloud/gbrain",
          gbrainPoolProfile: { hostingMode: "managed_pool" },
        },
        {
          HIVRA_GBRAIN_MANAGED_ENDPOINT: "https://managed.hivra.cloud",
          HIVRA_GBRAIN_BEARER_TOKEN: "platform-secret-token",
        }
      );
      expect(resolved.backend).toBe("gbrain");
    });

    it("decrypts stored bearerTokenEncrypted for BYO endpoints without ever forwarding platform token", () => {
      const prevKey = process.env.ENCRYPTION_KEY;
      process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      try {
        const encrypted = encryptGbrainBearerToken("byo-user-secret");
        const resolved = resolveBrainBackendAdapter(
          fakeDb,
          {
            ...baseConfig,
            gbrainEndpoint: "https://byo.example.com/mcp",
            gbrainPoolProfile: { hostingMode: "byo_self_hosted", bearerTokenEncrypted: encrypted },
          },
          {
            HIVRA_GBRAIN_MANAGED_ENDPOINT: "https://managed.hivra.cloud",
            HIVRA_GBRAIN_BEARER_TOKEN: "platform-secret-token",
          },
        );
        expect(resolved.backend).toBe("gbrain");
      } finally {
        if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
        else process.env.ENCRYPTION_KEY = prevKey;
      }
    });

    it("refuses platform token when managed_pool endpoint points to a different org's /orgs/<other>/mcp path", () => {
      expect(() =>
        resolveBrainBackendAdapter(
          fakeDb,
          {
            ...baseConfig,
            gbrainEndpoint: "https://managed.hivra.cloud/orgs/99999999-9999-4999-8999-999999999999/mcp",
            gbrainPoolProfile: { hostingMode: "managed_pool" },
          },
          {
            HIVRA_GBRAIN_MANAGED_ENDPOINT: "https://managed.hivra.cloud",
            HIVRA_GBRAIN_BEARER_TOKEN: "platform-secret-token",
          },
        ),
      ).toThrow(/gbrain backend credentials are not configured/i);
    });
  });

  describe("JSON-RPC batch size cap", () => {
    it("rejects oversized batches in hub MCP server", async () => {
      const oversized = Array.from({ length: 26 }, (_, i) => ({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/list",
      }));
      const res = await handleHubMcpPayload(oversized, {
        user: { userId: "user_1", authMethod: "cli_token", tokenId: "tok_1", scopes: ["hosts:read"] },
        executeTool: async () => ({}),
      });
      expect(res).toMatchObject({
        jsonrpc: "2.0",
        error: { code: -32600 },
      });
    });

    it("rejects oversized batches in install MCP server", async () => {
      const oversized = Array.from({ length: 26 }, (_, i) => ({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/list",
      }));
      const res = await handleInstallMcpPayload(oversized);
      expect(res).toMatchObject({
        jsonrpc: "2.0",
        error: { code: -32600 },
      });
    });
  });
});
