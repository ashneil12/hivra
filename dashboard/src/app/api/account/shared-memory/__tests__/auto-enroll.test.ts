import { NextRequest } from "next/server";

jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: jest.fn(),
  isDirectCliTokenRequest: jest.fn((_req, resolved) => resolved?.authMethod === "cli_token"),
  hasCliScope: jest.fn((resolved, scope) => {
    if (!resolved) return false;
    if (resolved.authMethod !== "cli_token") return true;
    if (!Array.isArray(resolved.scopes)) return true;
    return resolved.scopes.includes(scope);
  }),
}));
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn(() => true),
}));
jest.mock("@/lib/agent-network/brain-consent", () => ({
  SHARED_MEMORY_CONSENT_VERSION: "2026-12-01-v1",
  optInPersonalSharedMemory: jest.fn(),
}));
jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainConfig: jest.fn(),
  issueBrainNonce: jest.fn(),
  listExternalBrainClients: jest.fn(),
  registerExternalBrainClient: jest.fn(),
}));

interface MockQueryChain {
  eq: jest.Mock<MockQueryChain, unknown[]>;
  maybeSingle: jest.Mock;
}
const mockMaybeSingle = jest.fn();
const mockEq: jest.Mock<MockQueryChain, unknown[]> = jest.fn((): MockQueryChain => ({
  eq: mockEq,
  maybeSingle: mockMaybeSingle,
}));
const mockSelect = jest.fn(() => ({ eq: mockEq }));
const mockFrom = jest.fn((..._args: unknown[]) => ({ select: mockSelect }));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

import { POST } from "../clients/auto-enroll/route";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { optInPersonalSharedMemory } from "@/lib/agent-network/brain-consent";
import {
  getOrgBrainConfig,
  issueBrainNonce,
  listExternalBrainClients,
  registerExternalBrainClient,
} from "@/lib/agent-network/brain-store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const PRINCIPAL_ID = "00000000-0000-4000-8000-000000000020";
const CLIENT_ID = "00000000-0000-4000-8000-000000000030";

describe("POST /api/account/shared-memory/clients/auto-enroll", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when unauthenticated", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue(null);
    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "My Laptop", clientKind: "claude_code" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("returns 409 consent_required before opt-in when acceptConsent is false (SM-M1)", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_1", authMethod: "cli_token" });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });

    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "My Laptop", clientKind: "claude_code", acceptConsent: false }),
    });
    const res = await POST(req);
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.details?.code ?? json.code).toBe("consent_required");
    expect(optInPersonalSharedMemory).not.toHaveBeenCalled();
  });

  it("opts in when acceptConsent is true and registers a new external client", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_1", authMethod: "cli_token" });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
    (optInPersonalSharedMemory as jest.Mock).mockResolvedValue(ORG_ID);
    (getOrgBrainConfig as jest.Mock).mockResolvedValue({
      sharedMemoryOptedInAt: "2026-12-04T19:00:00Z",
      sharedMemoryOptedOutAt: null,
    });
    (listExternalBrainClients as jest.Mock).mockResolvedValue([]);
    (registerExternalBrainClient as jest.Mock).mockResolvedValue({
      clientId: CLIENT_ID,
      principalId: PRINCIPAL_ID,
      nonce: "nonce_abc",
      expiresAt: "2026-12-04T19:15:00Z",
    });

    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "My Laptop", clientKind: "claude_code", acceptConsent: true }),
    });
    const res = await POST(req);
    expect(res.status).toBe(201);
    const json = await res.json();
    const data = json.data ?? json;
    expect(data.orgId).toBe(ORG_ID);
    expect(data.principalId).toBe(PRINCIPAL_ID);
    expect(data.joinNonce).toBe("nonce_abc");
    expect(data.reused).toBe(false);
    expect(optInPersonalSharedMemory).toHaveBeenCalledTimes(1);
  });

  it("idempotently reuses an existing pending client with matching kind and label", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_1", authMethod: "cli_token", scopes: ["hosts:write"] });
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { id: ORG_ID }, error: null })
      .mockResolvedValueOnce({ data: { state: "pending" }, error: null });
    (getOrgBrainConfig as jest.Mock).mockResolvedValue({
      sharedMemoryOptedInAt: "2026-12-04T19:00:00Z",
      sharedMemoryOptedOutAt: null,
    });
    (listExternalBrainClients as jest.Mock).mockResolvedValue([
      {
        id: CLIENT_ID,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        userId: "user_1",
        label: "My Laptop",
        clientKind: "codex",
        createdAt: "2026-12-04T18:00:00Z",
      },
    ]);
    (issueBrainNonce as jest.Mock).mockResolvedValue({
      nonce: "nonce_reused",
      expiresAt: "2026-12-04T19:15:00Z",
    });

    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "my laptop", clientKind: "codex" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    const data = json.data ?? json;
    expect(data.reused).toBe(true);
    expect(data.joinNonce).toBe("nonce_reused");
    expect(registerExternalBrainClient).not.toHaveBeenCalled();
  });

  it("registers a fresh client instead of issuing a dead join nonce when an existing client is already joined", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_1", authMethod: "cli_token", scopes: ["hosts:write"] });
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { id: ORG_ID }, error: null })
      .mockResolvedValueOnce({ data: { state: "joined" }, error: null });
    (getOrgBrainConfig as jest.Mock).mockResolvedValue({
      sharedMemoryOptedInAt: "2026-12-04T19:00:00Z",
      sharedMemoryOptedOutAt: null,
    });
    (listExternalBrainClients as jest.Mock).mockResolvedValue([
      {
        id: CLIENT_ID,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        userId: "user_1",
        label: "My Laptop",
        clientKind: "codex",
        createdAt: "2026-12-04T18:00:00Z",
      },
    ]);
    (registerExternalBrainClient as jest.Mock).mockResolvedValue({
      clientId: "00000000-0000-4000-8000-000000000099",
      principalId: "00000000-0000-4000-8000-000000000088",
      nonce: "nonce_fresh",
      expiresAt: "2026-12-04T19:15:00Z",
    });

    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "my laptop", clientKind: "codex" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(201);
    const json = await res.json();
    const data = json.data ?? json;
    expect(data.reused).toBe(false);
    expect(data.joinNonce).toBe("nonce_fresh");
    expect(issueBrainNonce).not.toHaveBeenCalled();
    expect(registerExternalBrainClient).toHaveBeenCalledTimes(1);
  });

  it("rejects hub:read-only CLI tokens lacking hosts:write scope with 403", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValue({
      userId: "user_1",
      authMethod: "cli_token",
      scopes: ["hosts:read", "computers:read"],
    });
    const req = new NextRequest("https://hivra.cloud/api/account/shared-memory/clients/auto-enroll", {
      method: "POST",
      body: JSON.stringify({ label: "My Laptop", clientKind: "claude_code", acceptConsent: true }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(optInPersonalSharedMemory).not.toHaveBeenCalled();
  });
});
