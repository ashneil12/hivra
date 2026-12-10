import { NextRequest } from "next/server";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn((h: string | null) => (h?.startsWith("Bearer ") ? h.slice(7) : null)),
  verifyBrainAccessToken: jest.fn(),
}));

jest.mock("@/lib/agent-network/mesh-store", () => ({
  authorizeMeshAction: jest.fn(),
}));

jest.mock("@/lib/agent-network/mesh-conversations-store", () => ({
  listMeshConversations: jest.fn(),
  upsertMeshConversation: jest.fn(),
  getMeshConversation: jest.fn(),
}));

import { verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { authorizeMeshAction } from "@/lib/agent-network/mesh-store";
import {
  getMeshConversation,
  listMeshConversations,
  upsertMeshConversation,
} from "@/lib/agent-network/mesh-conversations-store";

import { GET as listConversations } from "../route";
import { POST as syncConversations } from "../sync/route";
import { GET as readConversation } from "../[conversationId]/route";

describe("mesh conversation routes", () => {
  const orgId = "00000000-0000-4000-8000-000000000001";
  const principalId = "00000000-0000-4000-8000-000000000002";

  beforeEach(() => {
    jest.clearAllMocks();
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId, principalId },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({
      allow: true,
      reason: "personal_org",
      orgKind: "personal",
    });
  });

  it("GET /conversations lists and searches org conversations", async () => {
    (listMeshConversations as jest.Mock).mockResolvedValue([
      {
        orgId,
        conversationId: "antigravity:conv-1",
        sourcePeerId: "local:antigravity:hivra",
        sourcePrincipalId: principalId,
        agentRuntime: "antigravity",
        hostLabel: "mac",
        projectLabel: "hivra",
        title: "Build video workflow",
        summary: "Start: build video workflow",
        turnCount: 12,
        firstMessageAt: "2026-12-01T00:00:00Z",
        lastMessageAt: "2026-12-10T00:00:00Z",
        syncedAt: "2026-12-10T01:00:00Z",
        contentHash: "abc123",
        metadata: {},
      },
    ]);

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/conversations?q=video&runtime=antigravity", {
      headers: { Authorization: "Bearer hvra_brain_v1.test.sig" },
    });
    const res = await listConversations(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.count).toBe(1);
    expect(json.conversations[0].conversationId).toBe("antigravity:conv-1");
    expect(listMeshConversations).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId, query: "video", runtime: "antigravity" }),
    );
  });

  it("POST /conversations/sync upserts a batch of conversations and turns", async () => {
    (upsertMeshConversation as jest.Mock).mockResolvedValue({
      conversationId: "claude:sess-42",
    });
    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/conversations/sync", {
      method: "POST",
      headers: {
        Authorization: "Bearer hvra_brain_v1.test.sig",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        conversations: [
          {
            conversation_id: "claude:sess-42",
            agent_runtime: "claude",
            title: "Fix mesh upload",
            turns: [
              { turn_index: 0, role: "user", body_md: "Make uploads 50 GB" },
              { turn_index: 1, role: "assistant", body_md: "Done with TUS" },
            ],
          },
        ],
      }),
    });
    const res = await syncConversations(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.synced).toBe(1);
    expect(upsertMeshConversation).toHaveBeenCalledTimes(1);
  });

  it("GET /conversations/[conversationId] returns full paginated turns", async () => {
    (getMeshConversation as jest.Mock).mockResolvedValue({
      conversation: { conversationId: "antigravity:conv-1", title: "Build video workflow" },
      turns: [
        { turnIndex: 0, role: "user", authorLabel: "user", bodyMd: "Hello", createdAt: null },
        { turnIndex: 1, role: "assistant", authorLabel: "antigravity", bodyMd: "Hi!", createdAt: null },
      ],
    });

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/conversations/antigravity%3Aconv-1?offset=0&limit=50", {
      headers: { Authorization: "Bearer hvra_brain_v1.test.sig" },
    });
    const res = await readConversation(req, { params: Promise.resolve({ conversationId: "antigravity%3Aconv-1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.turn_count).toBe(2);
    expect(getMeshConversation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId, conversationId: "antigravity:conv-1", offset: 0, limit: 50 }),
    );
  });

  it("rejects missing bearer token with 401", async () => {
    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/conversations");
    const res = await listConversations(req);
    expect(res.status).toBe(401);
  });
});
