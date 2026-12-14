import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-store", () => ({
  MESH_DEFAULT_TTL_SECONDS: null,
  MESH_MAX_TTL_SECONDS: 315_360_000,
  MESH_VALID_STATES: ["working", "idle", "blocked", "done", "offline"],
  MESH_VALID_KINDS: ["note", "question", "answer", "handoff", "status_ping"],
  MESH_VALID_DELIVERY_MODES: ["inbox", "wake_sync", "wake_async"],
  authorizeMeshAction: jest.fn(),
  upsertMeshPresence: jest.fn(),
  listMeshPresence: jest.fn(),
  enqueueMeshMessage: jest.fn(),
  listMeshInbox: jest.fn(),
  listMeshHistory: jest.fn(),
  targetPeerSupportsCloudWake: jest.fn().mockResolvedValue(false),
  ackMeshMessage: jest.fn(),
}));
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

import { GET as getPresence, POST as postPresence, maxDuration as presenceMaxDuration } from "../presence/route";
import { GET as getMessages, POST as postMessage, maxDuration as messagesMaxDuration } from "../messages/route";
import { POST as ackMessage } from "../messages/[messageId]/ack/route";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  ackMeshMessage,
  authorizeMeshAction,
  enqueueMeshMessage,
  listMeshHistory,
  listMeshInbox,
  listMeshPresence,
  targetPeerSupportsCloudWake,
  upsertMeshPresence,
} from "@/lib/agent-network/mesh-store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const P1 = "00000000-0000-4000-8000-000000000021";
const P2 = "00000000-0000-4000-8000-000000000022";
const SPOOFED = "00000000-0000-4000-8000-0000000000ff";
const MSG_ID = "00000000-0000-4000-8000-000000000099";

describe("/api/agent-network/mesh/* routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when bearer token is missing", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue(null);
    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence");
    const res = await getPresence(req);
    expect(res.status).toBe(401);
  });

  it("stamps principalId strictly from verified token on POST /presence and POST /messages (SM-M7)", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (upsertMeshPresence as jest.Mock).mockResolvedValue({ peerId: "local:claude-code:app", principalId: P1 });
    (enqueueMeshMessage as jest.Mock).mockResolvedValue({ messageId: MSG_ID, fromPrincipalId: P1 });

    const pReq = new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
      method: "POST",
      body: JSON.stringify({
        principal_id: SPOOFED,
        peer_id: "local:claude-code:app",
        runtime: "claude-code",
        location: "local",
        state: "working",
      }),
    });
    const pRes = await postPresence(pReq);
    expect(pRes.status).toBe(200);
    expect(upsertMeshPresence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ principalId: P1, orgId: ORG_ID }),
    );

    const mReq = new NextRequest("https://hivra.cloud/api/agent-network/mesh/messages", {
      method: "POST",
      body: JSON.stringify({
        from_principal_id: SPOOFED,
        to_principal_id: P2,
        from_peer_id: "local:claude-code:app",
        to_peer_id: "cloud:hermes:main",
        body: "sync check",
      }),
    });
    const mRes = await postMessage(mReq);
    expect(mRes.status).toBe(201);
    expect(enqueueMeshMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fromPrincipalId: P1, toPrincipalId: P2 }),
    );
  });

  it("returns 403 when B1 authorization denies and acks messages cleanly", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValueOnce({ allow: false, reason: "principal_suspended" });

    const denied = await getPresence(new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence"));
    expect(denied.status).toBe(403);

    (authorizeMeshAction as jest.Mock).mockResolvedValueOnce({ allow: true, reason: "ok" });
    (ackMeshMessage as jest.Mock).mockResolvedValue({ messageId: MSG_ID, status: "delivered" });
    const ackRes = await ackMessage(
      new NextRequest(`https://hivra.cloud/api/agent-network/mesh/messages/${MSG_ID}/ack`, {
        method: "POST",
        body: JSON.stringify({ status: "delivered" }),
      }),
      { params: Promise.resolve({ messageId: MSG_ID }) },
    );
    expect(ackRes.status).toBe(200);
    expect(listMeshPresence).not.toHaveBeenCalled();
  });

  it("clamps cloud -> local deliveryMode to inbox server-side (SM-M6)", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (enqueueMeshMessage as jest.Mock).mockResolvedValue({ messageId: MSG_ID, deliveryMode: "inbox" });

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/messages", {
      method: "POST",
      body: JSON.stringify({
        to_principal_id: P2,
        from_peer_id: "cloud:hermes:main",
        to_peer_id: "local:claude-code:app",
        delivery_mode: "wake_sync",
        body: "check status",
      }),
    });
    const res = await postMessage(req);
    expect(res.status).toBe(201);
    expect(enqueueMeshMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deliveryMode: "inbox" }),
    );
  });

  it("allows cloud -> local wake_async in personal org when target advertises cloud_wake", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (targetPeerSupportsCloudWake as jest.Mock).mockResolvedValueOnce(true);
    (enqueueMeshMessage as jest.Mock).mockResolvedValue({ messageId: MSG_ID, deliveryMode: "wake_async" });

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/messages", {
      method: "POST",
      body: JSON.stringify({
        to_principal_id: P2,
        from_peer_id: "cloud:grok-bot:post-writer",
        to_peer_id: "local:antigravity:workspace",
        kind: "question",
        delivery_mode: "wake_async",
        body: "What did we decide in the video chat?",
      }),
    });
    const res = await postMessage(req);
    expect(res.status).toBe(201);
    expect(enqueueMeshMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deliveryMode: "wake_async" }),
    );
  });

  it("exports bounded maxDuration <= 15s on mesh presence and messages routes", () => {
    expect(presenceMaxDuration).toBeGreaterThan(0);
    expect(presenceMaxDuration).toBeLessThanOrEqual(15);
    expect(messagesMaxDuration).toBeGreaterThan(0);
    expect(messagesMaxDuration).toBeLessThanOrEqual(15);
  });

  it("supports deduplicated batched POST /presence with single authorization and strict token principalId (SM-M7)", async () => {
    const batchPrincipal = "00000000-0000-4000-8000-000000000031";
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: batchPrincipal },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (upsertMeshPresence as jest.Mock).mockImplementation(async (_db, input) => ({
      peerId: input.peerId,
      principalId: input.principalId,
      state: input.state,
    }));

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
      method: "POST",
      body: JSON.stringify({
        peers: [
          { principal_id: SPOOFED, peer_id: "local:codex:a", runtime: "codex", location: "local", state: "idle" },
          { principal_id: SPOOFED, peer_id: "local:codex:a", runtime: "codex", location: "local", state: "working" },
          { principal_id: SPOOFED, peer_id: "local:codex:b", runtime: "codex", location: "local", state: "idle" },
        ],
      }),
    });
    const res = await postPresence(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.peers).toHaveLength(2);
    expect(authorizeMeshAction).toHaveBeenCalledTimes(1);
    expect(upsertMeshPresence).toHaveBeenCalledTimes(2);
    expect(upsertMeshPresence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: ORG_ID, principalId: batchPrincipal, peerId: "local:codex:a", state: "working" }),
    );
    expect(upsertMeshPresence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: ORG_ID, principalId: batchPrincipal, peerId: "local:codex:b", state: "idle" }),
    );

    // Reject empty or oversized batches (>25) before authorizing
    const emptyRes = await postPresence(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
        method: "POST",
        body: JSON.stringify({ peers: [] }),
      }),
    );
    expect(emptyRes.status).toBe(400);

    const oversizedRes = await postPresence(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
        method: "POST",
        body: JSON.stringify({
          peers: Array.from({ length: 26 }, (_, i) => ({ peer_id: `local:codex:p-${i}` })),
        }),
      }),
    );
    expect(oversizedRes.status).toBe(400);
    expect(authorizeMeshAction).toHaveBeenCalledTimes(1);
  });

  it("rate limits excessive POST /presence requests per principal with 429 and Retry-After before hitting DB", async () => {
    const noisyPrincipal = "00000000-0000-4000-8000-000000000032";
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: noisyPrincipal },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (upsertMeshPresence as jest.Mock).mockResolvedValue({ peerId: "local:codex:spam", principalId: noisyPrincipal });

    let limitedRes: Response | null = null;
    for (let i = 0; i < 65; i += 1) {
      const res = await postPresence(
        new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
          method: "POST",
          body: JSON.stringify({ peer_id: "local:codex:spam", runtime: "codex", location: "local", state: "working" }),
        }),
      );
      if (res.status === 429) {
        limitedRes = res;
        break;
      }
    }
    expect(limitedRes).not.toBeNull();
    expect(Number(limitedRes?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(authorizeMeshAction).toHaveBeenCalledTimes(60);
    expect(upsertMeshPresence).toHaveBeenCalledTimes(60);
  });

  it("rejects invalid batch items (400), oversized bodies (413), aborted requests (499), and rate-limits GET /presence & GET /messages", async () => {
    const pEdge = "00000000-0000-4000-8000-000000000033";
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: pEdge },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (listMeshPresence as jest.Mock).mockResolvedValue([]);
    (listMeshInbox as jest.Mock).mockResolvedValue([]);

    // Invalid element inside batch returns 400 before authorizeMeshAction
    const badItemRes = await postPresence(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
        method: "POST",
        body: JSON.stringify({ peers: [{ peer_id: "local:ok:1" }, { peer_id: "   " }] }),
      }),
    );
    expect(badItemRes.status).toBe(400);
    expect(authorizeMeshAction).not.toHaveBeenCalled();

    // Oversized body > 64 KiB returns 413 before authorizeMeshAction
    const hugeRes = await postPresence(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
        method: "POST",
        body: JSON.stringify({ peer_id: "local:ok:1", summary: "x".repeat(70_000) }),
      }),
    );
    expect(hugeRes.status).toBe(413);
    expect(authorizeMeshAction).not.toHaveBeenCalled();

    // Pre-aborted request returns 499 before authorizeMeshAction
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await postPresence(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence", {
        method: "POST",
        signal: ac.signal,
        body: JSON.stringify({ peer_id: "local:ok:1" }),
      }),
    );
    expect(abortedRes.status).toBe(499);
    expect(authorizeMeshAction).not.toHaveBeenCalled();

    // GET /presence rate limit (120/min) returns 429 + Retry-After
    let getPresenceLimited: Response | null = null;
    for (let i = 0; i < 125; i += 1) {
      const r = await getPresence(new NextRequest("https://hivra.cloud/api/agent-network/mesh/presence"));
      if (r.status === 429) {
        getPresenceLimited = r;
        break;
      }
    }
    expect(getPresenceLimited?.status).toBe(429);
    expect(Number(getPresenceLimited?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // GET /messages rate limit (120/min) returns 429 + Retry-After
    let getMsgLimited: Response | null = null;
    for (let i = 0; i < 125; i += 1) {
      const r = await getMessages(new NextRequest("https://hivra.cloud/api/agent-network/mesh/messages"));
      if (r.status === 429) {
        getMsgLimited = r;
        break;
      }
    }
    expect(getMsgLimited?.status).toBe(429);
    expect(Number(getMsgLimited?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("queries durable history and threads via GET /messages?history=1 and ?thread=", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (listMeshHistory as jest.Mock).mockResolvedValue([
      { messageId: MSG_ID, threadId: "t-1", bodyMd: "Earlier decision" },
    ]);

    const req = new NextRequest("https://hivra.cloud/api/agent-network/mesh/messages?history=1&thread=t-1&q=decision");
    const res = await getMessages(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.history).toBe(true);
    expect(json.messages).toHaveLength(1);
    expect(listMeshHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        principalId: P1,
        orgWide: true,
        threadId: "t-1",
        query: "decision",
      }),
    );
  });
});
