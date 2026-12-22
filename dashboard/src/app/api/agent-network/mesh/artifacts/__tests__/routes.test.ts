import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/authorize", () => ({
  authorizeNetworkRequest: jest.fn(),
}));
jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-artifact-storage", () => ({
  buildMeshArtifactStorageKey: jest.fn((orgId: string, id: string, name: string) => `${orgId}/${id}/${name}`),
  createMeshArtifactUploadUrl: jest.fn(),
  createMeshArtifactDownloadUrl: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-store", () => {
  const actual = jest.requireActual("@/lib/agent-network/mesh-store");
  return {
    ...actual,
    authorizeMeshAction: jest.fn(),
    createMeshArtifact: jest.fn(),
    completeMeshArtifact: jest.fn(),
    getMeshArtifact: jest.fn(),
    listMeshArtifacts: jest.fn(),
  };
});
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

import { GET as listArtifactsRoute, POST as createArtifactRoute } from "../route";
import { GET as getArtifactRoute } from "../[artifactId]/route";
import { POST as completeArtifactRoute } from "../[artifactId]/complete/route";
import { authorizeNetworkRequest } from "@/lib/agent-network/authorize";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  createMeshArtifactDownloadUrl,
  createMeshArtifactUploadUrl,
} from "@/lib/agent-network/mesh-artifact-storage";
import {
  authorizeMeshAction,
  completeMeshArtifact,
  createMeshArtifact,
  getMeshArtifact,
  listMeshArtifacts,
} from "@/lib/agent-network/mesh-store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const P1 = "00000000-0000-4000-8000-000000000021";

describe("/api/agent-network/mesh/artifacts routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: P1 },
    });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
  });

  it("creates presigned video upload, completes it, and serves presigned download URL", async () => {
    (createMeshArtifactUploadUrl as jest.Mock).mockResolvedValue({
      backend: "supabase_storage",
      method: "PUT",
      url: "https://storage.example.test/upload/art_vid001",
      headers: { "Content-Type": "video/mp4" },
      expiresInSeconds: 1800,
    });
    (createMeshArtifact as jest.Mock).mockResolvedValue({
      artifactId: "art_vid001",
      name: "demo.mp4",
      kind: "video",
      contentType: "video/mp4",
      sizeBytes: 24_000_000,
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_vid001/demo.mp4`,
      status: "pending",
    });

    const createReq = new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts", {
      method: "POST",
      body: JSON.stringify({
        artifact_id: "art_vid001",
        name: "demo.mp4",
        content_type: "video/mp4",
        size_bytes: 24_000_000,
        from_peer_id: "local:antigravity:workspace",
      }),
    });
    const createRes = await createArtifactRoute(createReq);
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    expect(createdJson.upload.url).toContain("upload/art_vid001");
    expect(createdJson.artifact.kind).toBe("video");

    (completeMeshArtifact as jest.Mock).mockResolvedValue({
      artifactId: "art_vid001",
      status: "ready",
    });
    const compRes = await completeArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts/art_vid001/complete", {
        method: "POST",
        body: JSON.stringify({ size_bytes: 24_000_000 }),
      }),
      { params: Promise.resolve({ artifactId: "art_vid001" }) },
    );
    expect(compRes.status).toBe(200);

    (getMeshArtifact as jest.Mock).mockResolvedValue({
      artifactId: "art_vid001",
      name: "demo.mp4",
      kind: "video",
      contentType: "video/mp4",
      sizeBytes: 24_000_000,
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_vid001/demo.mp4`,
      status: "ready",
    });
    (createMeshArtifactDownloadUrl as jest.Mock).mockResolvedValue({
      backend: "supabase_storage",
      url: "https://storage.example.test/download/art_vid001",
      expiresInSeconds: 3600,
    });
    const getRes = await getArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts/art_vid001"),
      { params: Promise.resolve({ artifactId: "art_vid001" }) },
    );
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.download.url).toContain("download/art_vid001");
  });

  it("rejects secret filenames, oversized files (>50 GB), and lists artifacts", async () => {
    const secretRes = await createArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts", {
        method: "POST",
        body: JSON.stringify({ name: ".env", content_type: "text/plain", size_bytes: 10 }),
      }),
    );
    expect(secretRes.status).toBe(422);

    const hugeRes = await createArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts", {
        method: "POST",
        body: JSON.stringify({ name: "huge.mp4", content_type: "video/mp4", size_bytes: 55_000_000_000 }),
      }),
    );
    expect(hugeRes.status).toBe(422);

    (listMeshArtifacts as jest.Mock).mockResolvedValue([{ artifactId: "art_vid001", name: "demo.mp4" }]);
    const listRes = await listArtifactsRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts"),
    );
    expect(listRes.status).toBe(200);
    expect(listMeshArtifacts).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      threadId: null,
      limit: 50,
      ownerPrincipalId: null,
    });
    const listJson = await listRes.json();
    expect(listJson.artifacts).toHaveLength(1);
  });

  it("issues Supabase signed TUS endpoint (/storage/v1/upload/resumable/sign) for >40 MB uploads", async () => {
    const actualStorage = jest.requireActual("@/lib/agent-network/mesh-artifact-storage") as typeof import("@/lib/agent-network/mesh-artifact-storage");
    const mockDb = {
      storage: {
        from: () => ({
          createSignedUploadUrl: async () => ({
            data: {
              signedUrl: "https://example.supabase.co/storage/v1/object/upload/sign/mesh-artifacts/org/art/big.mp4?token=sig-tok",
              token: "sig-tok",
            },
            error: null,
          }),
        }),
      },
    } as unknown as Parameters<typeof actualStorage.createMeshArtifactUploadUrl>[0];
    const grant = await actualStorage.createMeshArtifactUploadUrl(
      mockDb,
      { storageKey: "org/art/big.mp4", contentType: "video/mp4", sizeBytes: 55 * 1024 * 1024 },
      {},
    );
    expect(grant.recommendedProtocol).toBe("tus");
    expect(grant.tus?.endpoint).toBe("https://example.supabase.co/storage/v1/upload/resumable/sign");
    expect(grant.tus?.token).toBe("sig-tok");
  });

  it("returns 401 when bearer token is missing", async () => {
    (extractBearerBrainToken as jest.Mock).mockReturnValue(null);
    const res = await listArtifactsRoute(new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts"));
    expect(res.status).toBe(401);
  });

  it("enforces team-org isolation on artifact listing, download, and colliding artifact_id upload pre-check", async () => {
    const P2 = "00000000-0000-4000-8000-000000000022";
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "team" });

    // List passes ownerPrincipalId into SQL in team orgs and keeps defense-in-depth filtering.
    (listMeshArtifacts as jest.Mock).mockResolvedValue([
      { artifactId: "art_own001", ownerPrincipalId: P1, name: "mine.txt" },
      { artifactId: "art_oth002", ownerPrincipalId: P2, name: "secret.txt" },
    ]);
    const listRes = await listArtifactsRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts?thread=t-team&limit=10"),
    );
    expect(listRes.status).toBe(200);
    expect(listMeshArtifacts).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      threadId: "t-team",
      limit: 10,
      ownerPrincipalId: P1,
    });
    const listJson = await listRes.json();
    expect(listJson.artifacts.map((a: { artifactId: string }) => a.artifactId)).toEqual(["art_own001"]);

    // Download denies another principal's artifact with 404 (no existence/status oracle) when owner -> caller a2a.send is denied.
    (getMeshArtifact as jest.Mock).mockResolvedValueOnce({
      artifactId: "art_oth002",
      ownerPrincipalId: P2,
      name: "secret.txt",
      kind: "file",
      contentType: "text/plain",
      sizeBytes: 12,
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_oth002/secret.txt`,
      status: "ready",
    });
    (authorizeNetworkRequest as jest.Mock).mockResolvedValueOnce({ allow: false, reason: "no_policy_edge" });
    const deniedGet = await getArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts/art_oth002"),
      { params: Promise.resolve({ artifactId: "art_oth002" }) },
    );
    expect(deniedGet.status).toBe(404);
    expect(authorizeNetworkRequest).toHaveBeenCalledWith(
      expect.anything(),
      { orgId: ORG_ID, principalId: P2, action: "a2a.send", peerPrincipalId: P1 },
    );
    expect(createMeshArtifactDownloadUrl).not.toHaveBeenCalled();

    // Missing ownerPrincipalId in a team org fails closed with 404.
    (getMeshArtifact as jest.Mock).mockResolvedValueOnce({
      artifactId: "art_noowner",
      name: "orphan.txt",
      kind: "file",
      contentType: "text/plain",
      sizeBytes: 12,
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_noowner/orphan.txt`,
      status: "ready",
    });
    const missingOwnerGet = await getArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts/art_noowner"),
      { params: Promise.resolve({ artifactId: "art_noowner" }) },
    );
    expect(missingOwnerGet.status).toBe(404);
    expect(createMeshArtifactDownloadUrl).not.toHaveBeenCalled();

    // Download succeeds when owner -> caller a2a.send IS allowed.
    (getMeshArtifact as jest.Mock).mockResolvedValueOnce({
      artifactId: "art_oth002",
      ownerPrincipalId: P2,
      name: "shared.txt",
      kind: "file",
      contentType: "text/plain",
      sizeBytes: 12,
      storageBackend: "supabase_storage",
      storageKey: `${ORG_ID}/art_oth002/shared.txt`,
      status: "ready",
    });
    (authorizeNetworkRequest as jest.Mock).mockResolvedValueOnce({ allow: true, reason: "ok" });
    (createMeshArtifactDownloadUrl as jest.Mock).mockResolvedValueOnce({
      backend: "supabase_storage",
      url: "https://storage.example.test/download/art_oth002",
      expiresInSeconds: 3600,
    });
    const allowedGet = await getArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts/art_oth002"),
      { params: Promise.resolve({ artifactId: "art_oth002" }) },
    );
    expect(allowedGet.status).toBe(200);
    expect(authorizeNetworkRequest).toHaveBeenLastCalledWith(
      expect.anything(),
      { orgId: ORG_ID, principalId: P2, action: "a2a.send", peerPrincipalId: P1 },
    );

    // POST rejects colliding artifact_id owned by another principal BEFORE minting a presigned upload URL.
    (getMeshArtifact as jest.Mock).mockResolvedValueOnce({
      artifactId: "art_oth002",
      ownerPrincipalId: P2,
      status: "pending",
    });
    const collideRes = await createArtifactRoute(
      new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts", {
        method: "POST",
        body: JSON.stringify({
          artifact_id: "art_oth002",
          name: "overwrite.bin",
          content_type: "application/octet-stream",
          size_bytes: 1024,
        }),
      }),
    );
    expect(collideRes.status).toBe(409);
    expect(createMeshArtifactUploadUrl).not.toHaveBeenCalled();
  });

  it("fails closed with ownerPrincipalId scoping when decision.orgKind is missing or non-personal", async () => {
    const P2 = "00000000-0000-4000-8000-000000000022";
    for (const orgKind of [undefined, "enterprise"]) {
      (authorizeMeshAction as jest.Mock).mockResolvedValueOnce({ allow: true, reason: "ok", orgKind });
      (listMeshArtifacts as jest.Mock).mockResolvedValueOnce([
        { artifactId: "art_own001", ownerPrincipalId: P1, name: "mine.txt" },
        { artifactId: "art_oth002", ownerPrincipalId: P2, name: "secret.txt" },
      ]);
      const res = await listArtifactsRoute(
        new NextRequest("https://hivra.cloud/api/agent-network/mesh/artifacts"),
      );
      expect(res.status).toBe(200);
      expect(listMeshArtifacts).toHaveBeenLastCalledWith(expect.anything(), {
        orgId: ORG_ID,
        threadId: null,
        limit: 50,
        ownerPrincipalId: P1,
      });
      const json = await res.json();
      expect(json.artifacts.map((a: { artifactId: string }) => a.artifactId)).toEqual(["art_own001"]);
    }
  });
});
