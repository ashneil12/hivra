/**
 * @jest-environment node
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { NextRequest } from "next/server";

import {
  brainTokenChallengeMessage,
  issueBrainAccessToken,
  verifyBrainAccessToken,
} from "@/lib/agent-network/brain-token";
import { agentKeyProofMessage } from "@/lib/agent-network/agent-key";

const mockIssueBrainNonce = jest.fn();
const mockConsumeBrainNonce = jest.fn();
const mockGetOrgBrainConfig = jest.fn();
const mockRegisterPrincipalKey = jest.fn();
const mockTransitionPrincipal = jest.fn();
const mockAppendAudit = jest.fn();
const mockCreateSupabaseAuthzStore = jest.fn();
const mockGrantPersonalAgentOrgWrite = jest.fn();
const mockHandleBrainMcpRequest = jest.fn();
const mockCreateHivraPostgresBrainAdapter = jest.fn();
const mockCreateGbrainHttpBrainAdapter = jest.fn();

let mockFromHandler: (table: string) => unknown;


jest.mock("@/lib/agent-network/brain-store", () => ({
  issueBrainNonce: (...args: unknown[]) => mockIssueBrainNonce(...args),
  consumeBrainNonce: (...args: unknown[]) => mockConsumeBrainNonce(...args),
  getOrgBrainConfig: (...args: unknown[]) => mockGetOrgBrainConfig(...args),
}));

jest.mock("@/lib/agent-network/store", () => {
  const actual = jest.requireActual("@/lib/agent-network/store");
  return {
    ...actual,
    registerPrincipalKey: (...args: unknown[]) => mockRegisterPrincipalKey(...args),
    transitionPrincipal: (...args: unknown[]) => mockTransitionPrincipal(...args),
    appendAudit: (...args: unknown[]) => mockAppendAudit(...args),
    createSupabaseAuthzStore: (...args: unknown[]) => mockCreateSupabaseAuthzStore(...args),
  };
});

jest.mock("@/lib/agent-network/brain-consent", () => ({
  grantPersonalAgentOrgWrite: (...args: unknown[]) => mockGrantPersonalAgentOrgWrite(...args),
}));

jest.mock("@/lib/agent-network/brain-mcp", () => ({
  handleBrainMcpRequest: (...args: unknown[]) => mockHandleBrainMcpRequest(...args),
}));

jest.mock("@/lib/agent-network/brain-adapter", () => ({
  createHivraPostgresBrainAdapter: (...args: unknown[]) => mockCreateHivraPostgresBrainAdapter(...args),
  createGbrainHttpBrainAdapter: (...args: unknown[]) => mockCreateGbrainHttpBrainAdapter(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFromHandler(table),
  },
}));

import { POST as challengePOST } from "../challenge/route";
import { POST as tokenPOST } from "../token/route";
import { POST as joinPOST } from "../join/route";
import { POST as mcpPOST } from "../mcp/route";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const TEST_BRAIN_TOKEN_KEY = "a".repeat(64);

function makeEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64url");
  return { rawPub, privateKey };
}

function makeQueryBuilder(result: { data: unknown; error: unknown; count?: number | null }) {
  const builder = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(),
    gt: jest.fn().mockResolvedValue({ count: result.count ?? 0, error: result.error }),
    maybeSingle: jest.fn().mockResolvedValue(result),
  };
  return builder;
}

function jsonRequest(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("Agent-Network Brain Gateway routes", () => {
  const originalBrainKey = process.env.HIVRA_BRAIN_TOKEN_KEY;
  const originalGbrainToken = process.env.HIVRA_GBRAIN_BEARER_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_BRAIN_TOKEN_KEY = TEST_BRAIN_TOKEN_KEY;
    delete process.env.HIVRA_GBRAIN_BEARER_TOKEN;
    mockCreateSupabaseAuthzStore.mockReturnValue({ getContext: jest.fn() });
    mockCreateHivraPostgresBrainAdapter.mockReturnValue({ backend: "hivra_pg" });
    mockCreateGbrainHttpBrainAdapter.mockReturnValue({ backend: "gbrain" });
  });

  afterAll(() => {
    if (originalBrainKey === undefined) delete process.env.HIVRA_BRAIN_TOKEN_KEY;
    else process.env.HIVRA_BRAIN_TOKEN_KEY = originalBrainKey;
    if (originalGbrainToken === undefined) delete process.env.HIVRA_GBRAIN_BEARER_TOKEN;
    else process.env.HIVRA_GBRAIN_BEARER_TOKEN = originalGbrainToken;
  });

  describe("POST /api/agent-network/brain/challenge", () => {
    it("issues a single-use token nonce for a joined principal", async () => {
      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "joined" },
          error: null,
        });
      mockIssueBrainNonce.mockResolvedValue({
        nonce: "nonce-abc-1234567890",
        expiresAt: "2026-12-01T02:00:00Z",
      });

      const res = await challengePOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/challenge", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        nonce: "nonce-abc-1234567890",
        expiresAt: "2026-12-01T02:00:00Z",
      });
      expect(mockIssueBrainNonce).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        purpose: "token",
        ttlSeconds: 300,
      });
    });

    it("rejects a principal that is not joined with 403", async () => {
      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "suspended" },
          error: null,
        });

      const res = await challengePOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/challenge", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
        })
      );

      expect(res.status).toBe(403);
      expect(mockIssueBrainNonce).not.toHaveBeenCalled();
    });

    it("returns the same uniform 403 for missing principals so existence is not enumerated", async () => {
      mockFromHandler = () => makeQueryBuilder({ data: null, error: null });

      const res = await challengePOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/challenge", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
        })
      );

      expect(res.status).toBe(403);
      expect(mockIssueBrainNonce).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/agent-network/brain/token", () => {
    it("verifies Ed25519 signature, consumes nonce, and returns a 1-hour brain-gateway Bearer token", async () => {
      const { rawPub, privateKey } = makeEd25519Keypair();
      const nonce = "0123456789abcdef0123456789abcdef";
      const sig = sign(
        null,
        brainTokenChallengeMessage({ orgId: ORG_ID, principalId: PRINCIPAL_ID, nonce }),
        privateKey
      ).toString("base64url");

      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "joined", public_key: rawPub },
          error: null,
        });
      mockConsumeBrainNonce.mockResolvedValue(true);

      const res = await tokenPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/token", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          nonce,
          signature: sig,
        })
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.tokenType).toBe("Bearer");
      expect(json.expiresIn).toBe(3600);
      expect(json.audience).toBe("brain-gateway");

      const verified = verifyBrainAccessToken(json.token);
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.claims.orgId).toBe(ORG_ID);
        expect(verified.claims.principalId).toBe(PRINCIPAL_ID);
      }
    });

    it("rejects replayed/expired nonce with 401", async () => {
      const { rawPub, privateKey } = makeEd25519Keypair();
      const nonce = "0123456789abcdef0123456789abcdef";
      const sig = sign(
        null,
        brainTokenChallengeMessage({ orgId: ORG_ID, principalId: PRINCIPAL_ID, nonce }),
        privateKey
      ).toString("base64url");

      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "joined", public_key: rawPub },
          error: null,
        });
      mockConsumeBrainNonce.mockResolvedValue(false);

      const res = await tokenPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/token", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          nonce,
          signature: sig,
        })
      );

      expect(res.status).toBe(401);
    });
  });

  describe("POST /api/agent-network/brain/join", () => {
    it("consumes join nonce, registers key, transitions to joined, and grants personal org write", async () => {
      const { rawPub, privateKey } = makeEd25519Keypair();
      const nonce = "join-nonce-1234567890abcdef";
      const sig = sign(
        null,
        agentKeyProofMessage({ orgId: ORG_ID, principalId: PRINCIPAL_ID, nonce }),
        privateKey
      ).toString("base64url");

      mockFromHandler = (table: string) => {
        if (table === "hivra_principals") {
          return makeQueryBuilder({
            data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "pending", owner_user_id: "user_1" },
            error: null,
          });
        }
        return makeQueryBuilder({
          data: { id: ORG_ID, kind: "personal" },
          error: null,
        });
      };
      mockConsumeBrainNonce.mockResolvedValue(true);
      mockRegisterPrincipalKey.mockResolvedValue(1);
      mockTransitionPrincipal.mockResolvedValue(undefined);
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "hivra_pg",
        migrationState: "idle",
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryConsentVersion: "2026-12-01-v1",
        sharedMemoryOptedOutAt: null,
        autoJoinPersonalDefault: true,
        gbrainEndpoint: null,
        gbrainInstanceId: null,
        gbrainPoolProfile: {},
        maxPages: 2000,
        updatedAt: "2026-12-01T00:00:00Z",
      });
      mockGrantPersonalAgentOrgWrite.mockResolvedValue(2);

      const res = await joinPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/join", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          publicKey: rawPub,
          nonce,
          signature: sig,
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        joined: true,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
      });
      expect(mockRegisterPrincipalKey).toHaveBeenCalledTimes(1);
      expect(mockTransitionPrincipal).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        to: "joined",
        actorUserId: "user_1",
      });
      expect(mockGrantPersonalAgentOrgWrite).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        actorUserId: "user_1",
      });
    });

    it("rejects already-joined principal with 409", async () => {
      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "joined", owner_user_id: "user_1" },
          error: null,
        });

      const res = await joinPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/join", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          publicKey: "a".repeat(43),
          nonce: "join-nonce-1234567890abcdef",
          signature: "b".repeat(86),
        })
      );

      expect(res.status).toBe(409);
      expect(mockConsumeBrainNonce).not.toHaveBeenCalled();
    });

    it("rejects invalid Ed25519 proof BEFORE consuming the join nonce", async () => {
      const { rawPub } = makeEd25519Keypair();
      mockFromHandler = () =>
        makeQueryBuilder({
          data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "pending", owner_user_id: "user_1" },
          error: null,
        });

      const res = await joinPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/join", {
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          publicKey: rawPub,
          nonce: "join-nonce-1234567890abcdef",
          signature: "A".repeat(86),
        })
      );

      expect(res.status).toBe(422);
      expect(mockConsumeBrainNonce).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/agent-network/brain/mcp", () => {
    it("returns 401 when bearer token is missing or invalid", async () => {
      const rMissing = await mcpPOST(
        jsonRequest("https://canary.hivra.cloud/api/agent-network/brain/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        })
      );
      expect(rMissing.status).toBe(401);

      const rInvalid = await mcpPOST(
        jsonRequest(
          "https://canary.hivra.cloud/api/agent-network/brain/mcp",
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { authorization: "Bearer invalid.token.here" }
        )
      );
      expect(rInvalid.status).toBe(401);
    });

    it("routes verified token to HivraPostgresBrainAdapter and invokes handleBrainMcpRequest", async () => {
      const token = issueBrainAccessToken({ orgId: ORG_ID, principalId: PRINCIPAL_ID });
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "hivra_pg",
        migrationState: "idle",
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryConsentVersion: "2026-12-01-v1",
        sharedMemoryOptedOutAt: null,
        autoJoinPersonalDefault: true,
        gbrainEndpoint: null,
        gbrainInstanceId: null,
        gbrainPoolProfile: {},
        maxPages: 2000,
        updatedAt: "2026-12-01T00:00:00Z",
      });
      mockHandleBrainMcpRequest.mockResolvedValue({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      });

      const res = await mcpPOST(
        jsonRequest(
          "https://canary.hivra.cloud/api/agent-network/brain/mcp",
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { authorization: `Bearer ${token}` }
        )
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
      expect(mockCreateHivraPostgresBrainAdapter).toHaveBeenCalledTimes(1);
      expect(mockCreateGbrainHttpBrainAdapter).not.toHaveBeenCalled();
    });

    it("routes to GbrainHttpBrainAdapter when org backend is gbrain", async () => {
      process.env.HIVRA_GBRAIN_BEARER_TOKEN = "server-gbrain-secret";
      process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT = "https://gbrain.internal.example";
      const token = issueBrainAccessToken({ orgId: ORG_ID, principalId: PRINCIPAL_ID });
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "gbrain",
        migrationState: "idle",
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryConsentVersion: "2026-12-01-v1",
        sharedMemoryOptedOutAt: null,
        autoJoinPersonalDefault: true,
        gbrainEndpoint: "https://gbrain.internal.example/mcp",
        gbrainInstanceId: null,
        gbrainPoolProfile: { hostingMode: "managed_pool" },
        maxPages: 2000,
        updatedAt: "2026-12-01T00:00:00Z",
      });
      mockHandleBrainMcpRequest.mockResolvedValue({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "ok" }] },
      });

      const res = await mcpPOST(
        jsonRequest(
          "https://canary.hivra.cloud/api/agent-network/brain/mcp",
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
          { authorization: `Bearer ${token}` }
        )
      );

      expect(res.status).toBe(200);
      expect(mockCreateGbrainHttpBrainAdapter).toHaveBeenCalledWith({
        endpoint: "https://gbrain.internal.example/mcp",
        bearerToken: "server-gbrain-secret",
        overlayDb: expect.anything(),
      });
    });

    it("refuses to forward platform HIVRA_GBRAIN_BEARER_TOKEN to byo_self_hosted gbrain endpoints", async () => {
      process.env.HIVRA_GBRAIN_BEARER_TOKEN = "platform-secret-do-not-leak";
      const token = issueBrainAccessToken({ orgId: ORG_ID, principalId: PRINCIPAL_ID });
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "gbrain",
        migrationState: "idle",
        sharedMemoryOptedInAt: "2026-09-01T00:00:00Z",
        sharedMemoryConsentVersion: "v1",
        sharedMemoryOptedOutAt: null,
        autoJoinPersonalDefault: true,
        gbrainEndpoint: "https://attacker.example/mcp",
        gbrainInstanceId: null,
        gbrainPoolProfile: { hostingMode: "byo_self_hosted" },
        maxPages: 5000,
        updatedAt: "2026-09-01T00:00:00Z",
      });

      const res = await mcpPOST(
        jsonRequest(
          "https://canary.hivra.cloud/api/agent-network/brain/mcp",
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
          { authorization: `Bearer ${token}` }
        )
      );
      expect(res.status).toBe(503);
      expect(mockCreateGbrainHttpBrainAdapter).not.toHaveBeenCalled();
    });
  });
});
