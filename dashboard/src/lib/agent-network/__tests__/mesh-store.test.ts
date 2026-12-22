import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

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
import {
  authorizeMeshAction,
  completeMeshArtifact,
  createMeshArtifact,
  enqueueMeshMessage,
  getMeshArtifact,
  listMeshArtifacts,
  listMeshHistory,
  listMeshPresence,
  MESH_DEFAULT_TTL_SECONDS,
  targetPeerSupportsCloudWake,
} from "../mesh-store";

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

  it("uses 30-day default TTL, passes inReplyTo, and lists durable history", async () => {
    const db = makeMockDb({
      rpcData: {
        org_id: ORG_ID,
        message_id: MSG_ID,
        thread_id: "t-history",
        in_reply_to: "00000000-0000-4000-8000-000000000088",
        from_principal_id: P1,
        to_principal_id: P2,
        from_peer_id: "cloud:grok-bot:post-writer",
        to_peer_id: "local:antigravity:workspace",
        kind: "answer",
        delivery_mode: "inbox",
        hop_depth: 0,
        trace_id: "trace-2",
        body_md: "Video draft ready",
        artifacts: [],
        status: "queued",
        created_at: "2026-12-09T23:00:00Z",
        expires_at: "2027-01-08T23:00:00Z",
        acked_at: null,
      },
    });
    const res = await enqueueMeshMessage(db, {
      orgId: ORG_ID,
      messageId: MSG_ID,
      threadId: "t-history",
      inReplyTo: "00000000-0000-4000-8000-000000000088",
      fromPrincipalId: P1,
      toPrincipalId: P2,
      fromPeerId: "cloud:grok-bot:post-writer",
      toPeerId: "local:antigravity:workspace",
      kind: "answer",
      deliveryMode: "inbox",
      hopDepth: 0,
      traceId: "trace-2",
      bodyMd: "Video draft ready",
    });
    expect(res.inReplyTo).toBe("00000000-0000-4000-8000-000000000088");
    expect((db.rpc as jest.Mock)).toHaveBeenCalledWith(
      "hivra_mesh_enqueue_message_v2",
      expect.objectContaining({
        p_ttl_seconds: MESH_DEFAULT_TTL_SECONDS,
        p_in_reply_to: "00000000-0000-4000-8000-000000000088",
      }),
    );

    const histDb = makeMockDb({ rpcData: [] });
    await listMeshHistory(histDb, {
      orgId: ORG_ID,
      principalId: P1,
      orgWide: true,
      threadId: "t-history",
      query: "video",
      limit: 25,
    });
    expect((histDb.rpc as jest.Mock)).toHaveBeenCalledWith(
      "hivra_mesh_list_history",
      expect.objectContaining({
        p_org_id: ORG_ID,
        p_org_wide: true,
        p_thread_id: "t-history",
        p_query: "video",
        p_limit: 25,
      }),
    );
  });

  it("checks cloud_wake capability on target local peer and blocks secret artifact filenames", async () => {
    const db = makeMockDb({
      rpcData: [
        {
          org_id: ORG_ID,
          principal_id: P2,
          peer_id: "local:antigravity:workspace",
          runtime: "antigravity",
          location: "local",
          host_label: "laptop",
          computer_id: null,
          repo_label: "hivra",
          git_branch: "canary",
          state: "idle",
          summary: "Idle — wakeable",
          capabilities: ["memory", "mesh_inbox", "cloud_wake"],
          updated_at: "2026-12-09T23:00:00Z",
          expires_at: "2026-12-09T23:01:30Z",
        },
      ],
    });
    expect(
      await targetPeerSupportsCloudWake(db, {
        orgId: ORG_ID,
        toPeerId: "local:antigravity:workspace",
        toPrincipalId: P2,
      }),
    ).toBe(true);

    await expect(
      createMeshArtifact(db, {
        orgId: ORG_ID,
        artifactId: "art_secret01",
        ownerPrincipalId: P1,
        fromPeerId: "local:antigravity:workspace",
        name: ".env.production",
        kind: "file",
        contentType: "text/plain",
        sizeBytes: 32,
        storageBackend: "supabase_storage",
        storageKey: "org/art_secret01/.env.production",
      }),
    ).rejects.toThrow(/sensitive/i);

    const artDb = makeMockDb({
      rpcData: {
        org_id: ORG_ID,
        artifact_id: "art_video001",
        owner_principal_id: P1,
        from_peer_id: "local:antigravity:workspace",
        thread_id: "t-video",
        name: "launch-demo.mp4",
        kind: "video",
        content_type: "video/mp4",
        size_bytes: 12_500_000,
        sha256: "a".repeat(64),
        storage_backend: "supabase_storage",
        storage_key: `${ORG_ID}/art_video001/launch-demo.mp4`,
        inline_content: null,
        status: "pending",
        created_at: "2026-12-09T23:00:00Z",
        expires_at: "2027-01-08T23:00:00Z",
      },
    });
    const created = await createMeshArtifact(artDb, {
      orgId: ORG_ID,
      artifactId: "art_video001",
      ownerPrincipalId: P1,
      fromPeerId: "local:antigravity:workspace",
      threadId: "t-video",
      name: "launch-demo.mp4",
      kind: "video",
      contentType: "video/mp4",
      sizeBytes: 12_500_000,
      sha256: "a".repeat(64),
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_video001/launch-demo.mp4`,
    });
    expect(created.kind).toBe("video");
    expect(created.sizeBytes).toBe(12_500_000);

    await completeMeshArtifact(artDb, {
      orgId: ORG_ID,
      artifactId: "art_video001",
      ownerPrincipalId: P1,
      sizeBytes: 12_500_000,
    });
    const fetched = await getMeshArtifact(artDb, { orgId: ORG_ID, artifactId: "art_video001" });
    expect(fetched?.artifactId).toBe("art_video001");
  });

  it("omits p_owner_principal_id when null/undefined, forwards valid UUID when scoped, and sanitizes limit", async () => {
    const listDb = makeMockDb({ rpcData: [] });

    await listMeshArtifacts(listDb, {
      orgId: ORG_ID,
      threadId: "t-team",
      limit: 20,
      ownerPrincipalId: P1,
    });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: "t-team",
      p_limit: 20,
      p_owner_principal_id: P1,
    });

    await listMeshArtifacts(listDb, {
      orgId: ORG_ID,
      limit: 500,
    });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: null,
      p_limit: 100,
    });

    await listMeshArtifacts(listDb, {
      orgId: ORG_ID,
      limit: Number.NaN,
      ownerPrincipalId: null,
    });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: null,
      p_limit: 50,
    });

    await listMeshArtifacts(listDb, { orgId: ORG_ID, limit: 12.9 });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: null,
      p_limit: 12,
    });

    await listMeshArtifacts(listDb, { orgId: ORG_ID, limit: 0 });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: null,
      p_limit: 1,
    });

    await listMeshArtifacts(listDb, { orgId: ORG_ID, limit: -5 });
    expect(listDb.rpc as jest.Mock).toHaveBeenLastCalledWith("hivra_mesh_list_artifacts", {
      p_org_id: ORG_ID,
      p_thread_id: null,
      p_limit: 1,
    });
  });

  it("rejects empty, whitespace, or malformed ownerPrincipalId fail-closed without calling RPC", async () => {
    const listDb = makeMockDb({ rpcData: [] });
    for (const badOwner of ["", "   ", "not-a-uuid"]) {
      await expect(
        listMeshArtifacts(listDb, { orgId: ORG_ID, ownerPrincipalId: badOwner }),
      ).rejects.toMatchObject({ status: 422, code: "HN422" });
    }
    expect(listDb.rpc as jest.Mock).not.toHaveBeenCalled();
  });

  it("falls back to legacy 3-arg RPC on PGRST202/42883 during rolling deploy and filters rows fail-closed by owner", async () => {
    const fallbackRows = [
      {
        org_id: ORG_ID,
        artifact_id: "art_own001",
        owner_principal_id: P1.toUpperCase(),
        from_peer_id: "local:a",
        thread_id: "t-team",
        name: "mine.txt",
        kind: "file",
        content_type: "text/plain",
        size_bytes: 10,
        sha256: null,
        storage_backend: "inline",
        storage_key: null,
        inline_content: null,
        status: "ready",
        created_at: "2026-12-22T00:00:00Z",
        expires_at: null,
      },
      {
        org_id: ORG_ID,
        artifact_id: "art_oth002",
        owner_principal_id: P2,
        from_peer_id: "local:b",
        thread_id: "t-team",
        name: "secret.txt",
        kind: "file",
        content_type: "text/plain",
        size_bytes: 10,
        sha256: null,
        storage_backend: "inline",
        storage_key: null,
        inline_content: null,
        status: "ready",
        created_at: "2026-12-22T00:01:00Z",
        expires_at: null,
      },
    ];

    for (const missingCode of ["PGRST202", "42883"]) {
      const rpc = jest
        .fn()
        .mockResolvedValueOnce({ data: null, error: { code: missingCode, message: "function not found" } })
        .mockResolvedValueOnce({ data: fallbackRows, error: null });
      const db = { rpc } as unknown as SupabaseClient;

      const records = await listMeshArtifacts(db, {
        orgId: ORG_ID,
        threadId: "t-team",
        limit: 10,
        ownerPrincipalId: P1,
      });

      expect(rpc).toHaveBeenNthCalledWith(1, "hivra_mesh_list_artifacts", {
        p_org_id: ORG_ID,
        p_thread_id: "t-team",
        p_limit: 10,
        p_owner_principal_id: P1,
      });
      expect(rpc).toHaveBeenNthCalledWith(2, "hivra_mesh_list_artifacts", {
        p_org_id: ORG_ID,
        p_thread_id: "t-team",
        p_limit: 10,
      });
      expect(records.map((r) => r.artifactId)).toEqual(["art_own001"]);
    }

    // Non-signature errors must fail closed without falling back.
    const errRpc = jest
      .fn()
      .mockResolvedValueOnce({ data: null, error: { code: "57014", message: "statement timeout" } });
    const errDb = { rpc: errRpc } as unknown as SupabaseClient;
    await expect(
      listMeshArtifacts(errDb, { orgId: ORG_ID, ownerPrincipalId: P1 }),
    ).rejects.toMatchObject({ status: 500 });
    expect(errRpc).toHaveBeenCalledTimes(1);
  });
});
