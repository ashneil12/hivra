import { NextRequest } from "next/server";

jest.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: jest.fn(() => ({ success: true })),
  getIP: jest.fn(() => "127.0.0.1"),
}));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: jest.fn(() => null),
}));
jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    resolveHubUserId: jest.fn(),
    isDirectCliTokenRequest: jest.fn(() => true),
  };
});
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn(() => true),
}));
jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/agent-network/brain-consent", () => ({
  SHARED_MEMORY_CONSENT_VERSION: "v1",
  optInPersonalSharedMemory: jest.fn(),
}));
jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainConfig: jest.fn(),
  registerExternalBrainClient: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-store", () => {
  const actual = jest.requireActual("@/lib/agent-network/mesh-store");
  return {
    ...actual,
    authorizeMeshAction: jest.fn(),
    createMeshJoinRequest: jest.fn(),
    lookupMeshJoinRequestByCode: jest.fn(),
    resolveMeshJoinRequest: jest.fn(),
    pollMeshJoinRequest: jest.fn(),
    listMeshPresence: jest.fn(),
    removeMeshPresence: jest.fn(),
  };
});
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  appendAudit: jest.fn().mockResolvedValue(undefined),
  createSupabaseAuthzStore: jest.fn(() => ({})),
  transitionPrincipal: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: jest.fn(() => ({
            maybeSingle: jest.fn().mockResolvedValue({
              data: { id: "00000000-0000-4000-8000-000000000010", kind: "personal", personal_owner_user_id: "user_1" },
              error: null,
            }),
          })),
          maybeSingle: jest.fn().mockResolvedValue({
            data: { id: "00000000-0000-4000-8000-000000000010", kind: "personal", personal_owner_user_id: "user_1" },
            error: null,
          }),
        })),
      })),
    })),
  },
}));

import { POST as startJoin } from "../route";
import { GET as pollJoin } from "../[requestId]/route";
import { GET as lookupByCode } from "../by-code/[code]/route";
import { POST as approveJoin } from "../approve/route";
import { POST as removePeerRoute } from "../../peers/remove/route";

import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { getOrgBrainConfig, registerExternalBrainClient } from "@/lib/agent-network/brain-store";
import {
  authorizeMeshAction,
  createMeshJoinRequest,
  listMeshPresence,
  lookupMeshJoinRequestByCode,
  pollMeshJoinRequest,
  removeMeshPresence,
  resolveMeshJoinRequest,
} from "@/lib/agent-network/mesh-store";
import { transitionPrincipal } from "@/lib/agent-network/store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const REQ_ID = "00000000-0000-4000-8000-000000000077";
const P1 = "00000000-0000-4000-8000-000000000021";
const P2 = "00000000-0000-4000-8000-000000000022";

describe("/api/agent-network/mesh/join-requests & /peers/remove routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("starts a self-join request, previews by code, approves, and polls single-use nonce", async () => {
    (createMeshJoinRequest as jest.Mock).mockResolvedValue({
      requestId: REQ_ID,
      userCode: "K7M2-9P4Q",
      name: "Post Writer",
      runtime: "grok-bot",
      alias: "post-writer",
      location: "cloud",
      status: "pending",
      createdAt: "2026-12-09T23:30:00Z",
      expiresAt: "2026-12-09T23:40:00Z",
    });

    const startRes = await startJoin(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests", {
        method: "POST",
        body: JSON.stringify({ name: "Post Writer", runtime: "grok-bot", alias: "post-writer" }),
      }),
    );
    expect(startRes.status).toBe(201);
    const startJson = await startRes.json();
    expect(startJson.user_code).toBe("K7M2-9P4Q");
    expect(startJson.approve_url).toContain("/dashboard/mesh-join?code=K7M2-9P4Q");
    expect(startJson.poll_token).toHaveLength(64);

    (resolveHubUserId as jest.Mock).mockResolvedValue({
      userId: "user_1",
      authMethod: "cli_token",
      scopes: ["hosts:read", "hosts:write"],
    });
    (lookupMeshJoinRequestByCode as jest.Mock).mockResolvedValue({
      requestId: REQ_ID,
      userCode: "K7M2-9P4Q",
      name: "Post Writer",
      runtime: "grok-bot",
      alias: "post-writer",
      location: "cloud",
      status: "pending",
      createdAt: "2026-12-09T23:30:00Z",
      expiresAt: "2026-12-09T23:40:00Z",
    });

    const previewRes = await lookupByCode(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests/by-code/K7M2-9P4Q"),
      { params: Promise.resolve({ code: "K7M2-9P4Q" }) },
    );
    expect(previewRes.status).toBe(200);

    (getOrgBrainConfig as jest.Mock).mockResolvedValue({ sharedMemoryOptedInAt: "2026-12-01T00:00:00Z", sharedMemoryOptedOutAt: null });
    (registerExternalBrainClient as jest.Mock).mockResolvedValue({
      clientId: "00000000-0000-4000-8000-000000000033",
      principalId: P2,
      nonce: "nonce-one-time-123",
      expiresAt: "2026-12-09T23:45:00Z",
    });
    (resolveMeshJoinRequest as jest.Mock).mockResolvedValue({
      requestId: REQ_ID,
      userCode: "K7M2-9P4Q",
      name: "Post Writer",
      runtime: "grok-bot",
      alias: "post-writer",
      location: "cloud",
      status: "approved",
    });

    const appRes = await approveJoin(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests/approve", {
        method: "POST",
        body: JSON.stringify({ user_code: "K7M2-9P4Q", decision: "approve" }),
      }),
    );
    expect(appRes.status).toBe(200);
    const appJson = await appRes.json();
    expect(appJson.status).toBe("approved");
    expect(appJson.peer_id).toBe("cloud:grok-bot:post-writer");

    (pollMeshJoinRequest as jest.Mock).mockResolvedValue({
      requestId: REQ_ID,
      status: "approved",
      orgId: ORG_ID,
      principalId: P2,
      joinNonce: "nonce-one-time-123",
      peerId: "cloud:grok-bot:post-writer",
      name: "Post Writer",
      runtime: "grok-bot",
      alias: "post-writer",
      location: "cloud",
      expiresAt: "2026-12-09T23:40:00Z",
    });

    const pollRes = await pollJoin(
      new NextRequest(`https://hivra.cloud/api/agent-network/mesh/join-requests/${REQ_ID}`, {
        headers: { "x-hivra-poll-token": startJson.poll_token },
      }),
      { params: Promise.resolve({ requestId: REQ_ID }) },
    );
    expect(pollRes.status).toBe(200);
    const pollJson = await pollRes.json();
    expect(pollJson.status).toBe("approved");
    expect(pollJson.nonce).toBe("nonce-one-time-123");
    expect(pollJson.principal_id).toBe(P2);
  });

  it("allows a personal-org sibling agent to remove and revoke another peer, and blocks cross-agent removal in team orgs", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValueOnce({ allow: true, reason: "ok", orgKind: "personal" });
    (listMeshPresence as jest.Mock).mockResolvedValue([
      { peerId: "cloud:grok-bot:post-writer", principalId: P2 },
    ]);
    (removeMeshPresence as jest.Mock).mockResolvedValue(1);

    const res = await removePeerRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/peers/remove", {
        method: "POST",
        body: JSON.stringify({ peer_id: "cloud:grok-bot:post-writer", reason: "done" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.removed).toBe(true);
    expect(json.revoked).toBe(true);
    expect(transitionPrincipal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: ORG_ID, principalId: P2, to: "left" }),
    );

    // Team org: sibling agent cannot revoke another agent
    (authorizeMeshAction as jest.Mock).mockResolvedValueOnce({ allow: true, reason: "ok", orgKind: "team" });
    const teamRes = await removePeerRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/peers/remove", {
        method: "POST",
        body: JSON.stringify({ peer_id: "cloud:grok-bot:post-writer", principal_id: P2 }),
      }),
    );
    expect(teamRes.status).toBe(403);
  });

  it("rejects by-code lookup when CLI token lacks hosts:read scope (real hasCliScope)", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValueOnce({
      userId: "user_1",
      authMethod: "cli_token",
      scopes: ["computers:read"],
    });

    const res = await lookupByCode(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests/by-code/K7M2-9P4Q"),
      { params: Promise.resolve({ code: "K7M2-9P4Q" }) },
    );
    expect(res.status).toBe(403);
    expect(lookupMeshJoinRequestByCode).not.toHaveBeenCalled();
  });

  it("blocks a CLI token from silently re-opting an opted-out user into Shared Memory during join approval", async () => {
    (resolveHubUserId as jest.Mock).mockResolvedValueOnce({
      userId: "user_1",
      authMethod: "cli_token",
      scopes: ["hosts:write"],
    });
    (lookupMeshJoinRequestByCode as jest.Mock).mockResolvedValueOnce({
      requestId: REQ_ID,
      userCode: "K7M2-9P4Q",
      name: "Post Writer",
      runtime: "grok-bot",
      alias: "post-writer",
      location: "cloud",
      status: "pending",
      createdAt: "2026-12-09T23:30:00Z",
      expiresAt: "2026-12-09T23:40:00Z",
    });
    (getOrgBrainConfig as jest.Mock).mockResolvedValueOnce({
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: "2026-12-10T00:00:00Z",
    });

    const res = await approveJoin(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests/approve", {
        method: "POST",
        body: JSON.stringify({ user_code: "K7M2-9P4Q", decision: "approve" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(registerExternalBrainClient).not.toHaveBeenCalled();
  });
});
