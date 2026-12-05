import { createHash } from "node:crypto";

jest.mock("../authorize", () => ({
  authorizeNetworkRequest: jest.fn(),
}));
jest.mock("../store", () => {
  const actual = jest.requireActual("../store");
  return {
    ...actual,
    appendAudit: jest.fn().mockResolvedValue(undefined),
  };
});

import { authorizeNetworkRequest } from "../authorize";
import { appendAudit } from "../store";
import { authorizeMeshAction, enqueueMeshMessage, listMeshPresence } from "../mesh-store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const P1 = "00000000-0000-4000-8000-000000000021";
const P2 = "00000000-0000-4000-8000-000000000022";
const MSG_ID = "00000000-0000-4000-8000-000000000099";

function makeMockDb({
  orgKind = "personal",
  targetState = "joined",
  rpcData = null,
  rpcError = null,
}: {
  orgKind?: string;
  targetState?: string | null;
  rpcData?: unknown;
  rpcError?: unknown;
} = {}) {
  return {
    from: jest.fn((table: string) => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: jest.fn(() => ({
            maybeSingle: jest.fn().mockResolvedValue({ data: targetState ? { state: targetState } : null, error: null }),
          })),
          maybeSingle: jest.fn().mockResolvedValue({ data: { kind: orgKind }, error: null }),
        })),
      })),
    })),
    rpc: jest.fn().mockResolvedValue({ data: rpcData, error: rpcError }),
  } as unknown as Parameters<typeof authorizeMeshAction>[0];
}

describe("mesh-store", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("allows personal org sibling principals automatically once opted in", async () => {
    (authorizeNetworkRequest as jest.Mock).mockResolvedValue({ allow: true, reason: "ok" });
    const db = makeMockDb({ orgKind: "personal", targetState: "joined" });
    const res = await authorizeMeshAction(db, { getContext: jest.fn() }, {
      orgId: ORG_ID,
      principalId: P1,
      peerPrincipalId: P2,
      action: "send",
    });
    expect(res.allow).toBe(true);
    expect(res.reason).toBe("personal_org_mesh");
    expect(authorizeNetworkRequest).toHaveBeenCalledWith(
      expect.objectContaining({ getContext: expect.any(Function) }),
      expect.objectContaining({ orgId: ORG_ID, principalId: P1, action: "brain.read" }),
    );
  });

  it("enforces NET-4 default-deny a2a.send edge on team orgs", async () => {
    (authorizeNetworkRequest as jest.Mock)
      .mockResolvedValueOnce({ allow: true, reason: "ok" })
      .mockResolvedValueOnce({ allow: false, reason: "edge_denied" });
    const db = makeMockDb({ orgKind: "team" });
    const res = await authorizeMeshAction(db, { getContext: jest.fn() }, {
      orgId: ORG_ID,
      principalId: P1,
      peerPrincipalId: P2,
      action: "send",
    });
    expect(res.allow).toBe(false);
    expect(res.reason).toBe("edge_denied");
  });

  it("rejects hop_depth > 3 (SM-M3) and secret-bearing payloads", async () => {
    const db = makeMockDb();
    await expect(
      enqueueMeshMessage(db, {
        orgId: ORG_ID,
        messageId: MSG_ID,
        threadId: "t1",
        fromPrincipalId: P1,
        toPrincipalId: P2,
        fromPeerId: "local:claude-code:app",
        toPeerId: "cloud:hermes:main",
        kind: "note",
        deliveryMode: "inbox",
        hopDepth: 4,
        traceId: "trace-1",
        bodyMd: "hello",
      }),
    ).rejects.toThrow(/hop_depth/);

    await expect(
      enqueueMeshMessage(db, {
        orgId: ORG_ID,
        messageId: MSG_ID,
        threadId: "t1",
        fromPrincipalId: P1,
        toPrincipalId: P2,
        fromPeerId: "local:claude-code:app",
        toPeerId: "cloud:hermes:main",
        kind: "note",
        deliveryMode: "inbox",
        hopDepth: 0,
        traceId: "trace-1",
        bodyMd: "use key sk-ant-api03-abcdefghijklmnopqrstuv",
      }),
    ).rejects.toThrow(/secret/i);
  });

  it("enqueues clean messages with untrustedFraming=true and appends audit digest", async () => {
    const db = makeMockDb({
      rpcData: {
        org_id: ORG_ID,
        message_id: MSG_ID,
        thread_id: "t1",
        from_principal_id: P1,
        to_principal_id: P2,
        from_peer_id: "local:claude-code:app",
        to_peer_id: "cloud:hermes:main",
        kind: "question",
        delivery_mode: "inbox",
        hop_depth: 1,
        trace_id: "trace-1",
        body_md: "What branch is deployed?",
        artifacts: [],
        status: "queued",
        created_at: "2026-12-04T19:00:00Z",
        expires_at: "2026-12-04T19:15:00Z",
        acked_at: null,
      },
    });
    const res = await enqueueMeshMessage(db, {
      orgId: ORG_ID,
      messageId: MSG_ID,
      threadId: "t1",
      fromPrincipalId: P1,
      toPrincipalId: P2,
      fromPeerId: "local:claude-code:app",
      toPeerId: "cloud:hermes:main",
      kind: "question",
      deliveryMode: "inbox",
      hopDepth: 1,
      traceId: "trace-1",
      bodyMd: "What branch is deployed?",
    });
    expect(res.untrustedFraming).toBe(true);
    expect(appendAudit).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        action: "mesh.message.send",
        digest: createHash("sha256").update("What branch is deployed?", "utf8").digest("hex"),
      }),
    );
  });

  it("maps listMeshPresence rows cleanly", async () => {
    const db = makeMockDb({
      rpcData: [
        {
          org_id: ORG_ID,
          principal_id: P1,
          peer_id: "local:claude-code:app",
          runtime: "claude-code",
          location: "local",
          host_label: "laptop",
          computer_id: null,
          repo_label: "app",
          git_branch: "main",
          state: "working",
          summary: "Editing",
          capabilities: ["memory", "mesh_inbox"],
          updated_at: "2026-12-04T19:00:00Z",
          expires_at: "2026-12-04T19:01:30Z",
        },
      ],
    });
    const peers = await listMeshPresence(db, ORG_ID);
    expect(peers).toHaveLength(1);
    expect(peers[0].peerId).toBe("local:claude-code:app");
  });
});
