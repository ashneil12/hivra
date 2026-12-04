import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-store", () => ({
  MESH_VALID_STATES: ["working", "idle", "blocked", "done", "offline"],
  MESH_VALID_KINDS: ["note", "question", "answer", "handoff", "status_ping"],
  MESH_VALID_DELIVERY_MODES: ["inbox", "wake_sync", "wake_async"],
  authorizeMeshAction: jest.fn(),
  upsertMeshPresence: jest.fn(),
  listMeshPresence: jest.fn(),
  enqueueMeshMessage: jest.fn(),
  listMeshInbox: jest.fn(),
  ackMeshMessage: jest.fn(),
}));
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

import { GET as getPresence, POST as postPresence } from "../presence/route";
import { POST as postMessage } from "../messages/route";
import { POST as ackMessage } from "../messages/[messageId]/ack/route";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  ackMeshMessage,
  authorizeMeshAction,
  enqueueMeshMessage,
  listMeshPresence,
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
});
