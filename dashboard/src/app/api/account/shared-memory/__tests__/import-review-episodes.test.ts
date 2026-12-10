/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockIsSameOriginMutationRequest = jest.fn();

const mockGetOrgBrainConfig = jest.fn();
const mockPutBrainPage = jest.fn();
const mockUpsertBrainPageEmbedding = jest.fn();
const mockGetBrainEpisodeView = jest.fn();
const mockZoomBrainEpisode = jest.fn();
const mockListBrainEpisodePrincipals = jest.fn();
const mockListBrainProposals = jest.fn();
const mockResolveBrainProposal = jest.fn();
const mockGetBrainMorningBrief = jest.fn();
const mockGenerateTextEmbedding = jest.fn();
const mockRunBrainCuratorScan = jest.fn();

let mockFromHandler: (table: string) => unknown;

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: (req: unknown) => mockIsSameOriginMutationRequest(req),
}));

jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainConfig: (...args: unknown[]) => mockGetOrgBrainConfig(...args),
  putBrainPage: (...args: unknown[]) => mockPutBrainPage(...args),
  upsertBrainPageEmbedding: (...args: unknown[]) => mockUpsertBrainPageEmbedding(...args),
  getBrainEpisodeView: (...args: unknown[]) => mockGetBrainEpisodeView(...args),
  zoomBrainEpisode: (...args: unknown[]) => mockZoomBrainEpisode(...args),
  listBrainEpisodePrincipals: (...args: unknown[]) => mockListBrainEpisodePrincipals(...args),
  listBrainProposals: (...args: unknown[]) => mockListBrainProposals(...args),
  resolveBrainProposal: (...args: unknown[]) => mockResolveBrainProposal(...args),
  getBrainMorningBrief: (...args: unknown[]) => mockGetBrainMorningBrief(...args),
}));

jest.mock("@/lib/agent-network/brain-embeddings", () => ({
  generateTextEmbedding: (...args: unknown[]) => mockGenerateTextEmbedding(...args),
}));

jest.mock("@/lib/agent-network/brain-dream-curator", () => ({
  runBrainCuratorScan: (...args: unknown[]) => mockRunBrainCuratorScan(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFromHandler(table),
  },
}));

import { POST as importPOST } from "../import/route";
import { GET as reviewGET, POST as reviewPOST } from "../review/route";
import { GET as episodesGET } from "../episodes/route";
import { GET as morningBriefGET } from "../morning-brief/route";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "22222222-2222-4222-8222-222222222222";
const PROPOSAL_ID = "33333333-3333-4333-8333-333333333333";
const PRINCIPAL_ID = "44444444-4444-4444-8444-444444444444";
const NODE_ID = "55555555-5555-4555-8555-555555555555";
const CHILD_NODE_ID = "66666666-6666-4666-8666-666666666666";

function makeChainableQuery(result: { data: unknown; error: unknown }) {
  return {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue(result),
  };
}

function makeReq(url: string, method = "GET", body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function setupOptedInOrg() {
  mockFromHandler = () =>
    makeChainableQuery({ data: { id: ORG_ID }, error: null });
  mockGetOrgBrainConfig.mockResolvedValue({
    orgId: ORG_ID,
    backend: "hivra_pg",
    sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
    sharedMemoryOptedOutAt: null,
  });
}

describe("Shared Memory Wave 4 Account API Routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_11111111" });
    mockIsSameOriginMutationRequest.mockReturnValue(true);
    setupOptedInOrg();
  });

  describe("POST /api/account/shared-memory/import", () => {
    it("rejects unauthenticated and cross-origin requests", async () => {
      mockAuth.mockResolvedValueOnce({ userId: null });
      const res401 = await importPOST(
        makeReq("https://hivra.test/api/account/shared-memory/import", "POST", {
          provider: "chatgpt",
          rawText: "hello",
        })
      );
      expect(res401.status).toBe(401);

      mockIsSameOriginMutationRequest.mockReturnValueOnce(false);
      const res403 = await importPOST(
        makeReq("https://hivra.test/api/account/shared-memory/import", "POST", {
          provider: "chatgpt",
          rawText: "hello",
        })
      );
      expect(res403.status).toBe(403);
    });

    it("supports dryRun without writing pages and reports skippedSensitive", async () => {
      const rawText = [
        "# Preferences",
        "Always prefer strict TypeScript.",
        "",
        "# Secret",
        "ghp_1234567890abcdefghijklmnopqrstuv",
      ].join("\n");

      const res = await importPOST(
        makeReq("https://hivra.test/api/account/shared-memory/import", "POST", {
          provider: "claude",
          rawText,
          dryRun: true,
        })
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.dryRun).toBe(true);
      expect(json.data.importedCount).toBe(0);
      expect(json.data.pages).toHaveLength(1);
      expect(json.data.skippedSensitive).toHaveLength(1);
      expect(mockPutBrainPage).not.toHaveBeenCalled();
    });

    it("writes parsed pages and indexes embeddings best-effort", async () => {
      mockPutBrainPage.mockResolvedValue({
        id: PAGE_ID,
        orgId: ORG_ID,
        source: "org",
        slug: "imported/markdown-my-project",
        title: "My Project",
        bodyMd: "Building Hivra.",
        pageType: "project",
        tags: ["imported", "markdown"],
      });
      mockGenerateTextEmbedding.mockResolvedValue({
        model: "local-trigram-v1",
        vector: [0.5, 0.5],
      });
      mockUpsertBrainPageEmbedding.mockResolvedValue(undefined);

      const res = await importPOST(
        makeReq("https://hivra.test/api/account/shared-memory/import", "POST", {
          provider: "markdown",
          rawText: "# My Project\nBuilding Hivra.",
        })
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.dryRun).toBe(false);
      expect(json.data.importedCount).toBe(1);
      expect(mockPutBrainPage).toHaveBeenCalledTimes(1);
      expect(mockGenerateTextEmbedding).toHaveBeenCalledTimes(1);
      expect(mockUpsertBrainPageEmbedding).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          pageId: PAGE_ID,
          model: "local-trigram-v1",
        })
      );
    });
  });

  describe("GET & POST /api/account/shared-memory/review", () => {
    it("returns proposals and status counts on GET", async () => {
      mockListBrainProposals.mockResolvedValue([
        { id: PROPOSAL_ID, status: "pending", title: "Merge duplicate" },
        { id: PAGE_ID, status: "approved", title: "Archive stale" },
      ]);

      const res = await reviewGET(
        makeReq("https://hivra.test/api/account/shared-memory/review?status=pending")
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.proposals).toHaveLength(1);
      expect(json.data.proposals[0].id).toBe(PROPOSAL_ID);
      expect(json.data.counts).toEqual({
        pending: 1,
        approved: 1,
        rejected: 0,
        undone: 0,
      });
    });

    it("runs curator scan on POST action=scan", async () => {
      mockRunBrainCuratorScan.mockResolvedValue({
        created: [{ id: PROPOSAL_ID, status: "pending", title: "Lesson" }],
        scannedPages: 12,
        scannedEpisodes: 5,
      });

      const res = await reviewPOST(
        makeReq("https://hivra.test/api/account/shared-memory/review", "POST", {
          action: "scan",
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({
        action: "scan",
        created: [{ id: PROPOSAL_ID, status: "pending", title: "Lesson" }],
        scannedPages: 12,
        scannedEpisodes: 5,
      });
      expect(mockRunBrainCuratorScan).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    });

    it("resolves approve/reject/undo proposals on POST and rejects invalid UUIDs", async () => {
      const badRes = await reviewPOST(
        makeReq("https://hivra.test/api/account/shared-memory/review", "POST", {
          action: "approve",
          proposalId: "not-a-uuid",
        })
      );
      expect(badRes.status).toBe(400);

      mockResolveBrainProposal.mockResolvedValue({
        id: PROPOSAL_ID,
        status: "approved",
        title: "Merge duplicate",
      });

      const okRes = await reviewPOST(
        makeReq("https://hivra.test/api/account/shared-memory/review", "POST", {
          action: "approve",
          proposalId: PROPOSAL_ID,
        })
      );
      expect(okRes.status).toBe(200);
      const json = await okRes.json();
      expect(json.data.action).toBe("approve");
      expect(json.data.proposal.status).toBe("approved");
      expect(mockResolveBrainProposal).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        proposalId: PROPOSAL_ID,
        decision: "approve",
        actorUserId: "user_11111111",
      });
    });
  });

  describe("GET /api/account/shared-memory/episodes", () => {
    it("lists principals when no query params are provided", async () => {
      mockListBrainEpisodePrincipals.mockResolvedValue([PRINCIPAL_ID]);
      const res = await episodesGET(
        makeReq("https://hivra.test/api/account/shared-memory/episodes")
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ principals: [PRINCIPAL_ID] });
    });

    it("returns episode view when principalId is provided", async () => {
      const fakeNodes = [{ id: NODE_ID, principalId: PRINCIPAL_ID, level: 0, summaryLine: "Started" }];
      mockGetBrainEpisodeView.mockResolvedValue(fakeNodes);

      const res = await episodesGET(
        makeReq(
          `https://hivra.test/api/account/shared-memory/episodes?principalId=${PRINCIPAL_ID}`
        )
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ principalId: PRINCIPAL_ID, nodes: fakeNodes });
    });

    it("returns zoomed episode node and children when nodeId is provided", async () => {
      const zoomResult = {
        node: { id: NODE_ID, level: 1, summaryLine: "Rollup" },
        children: [{ id: CHILD_NODE_ID, level: 0, summaryLine: "Leaf" }],
      };
      mockZoomBrainEpisode.mockResolvedValue(zoomResult);

      const res = await episodesGET(
        makeReq(
          `https://hivra.test/api/account/shared-memory/episodes?nodeId=${NODE_ID}`
        )
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ zoom: zoomResult });
    });

    it("returns 400 on malformed UUID params", async () => {
      const res = await episodesGET(
        makeReq("https://hivra.test/api/account/shared-memory/episodes?nodeId=bad")
      );
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/account/shared-memory/morning-brief", () => {
    it("returns morning brief for opted-in personal org", async () => {
      const brief = {
        orgId: ORG_ID,
        generatedAt: "2026-12-01T08:00:00Z",
        pendingProposals: [],
        recentResolvedProposals: [],
        recentPages: [],
        activeHandoffs: [],
        episodeCount24h: 3,
        pageCount: 7,
      };
      mockGetBrainMorningBrief.mockResolvedValue(brief);

      const res = await morningBriefGET();
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ brief });
      expect(mockGetBrainMorningBrief).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
      });
    });

    it("returns null brief when shared memory is not enabled", async () => {
      mockGetOrgBrainConfig.mockResolvedValueOnce(null);
      const res = await morningBriefGET();
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ brief: null });
      expect(mockGetBrainMorningBrief).not.toHaveBeenCalled();
    });
  });

  it("rejects imports exceeding MAX_IMPORT_PAGES with 413", async () => {
    setupOptedInOrg();
    const manyItems = Array.from({ length: 105 }, (_, i) => ({
      title: `Note ${i}`,
      content: `Memory item number ${i} with unique content.`,
    }));
    const res = await importPOST(
      makeReq("https://canary.hivra.cloud/api/account/shared-memory/import", "POST", {
        provider: "chatgpt",
        rawText: JSON.stringify(manyItems),
      }),
    );
    expect(res.status).toBe(413);
    expect(mockPutBrainPage).not.toHaveBeenCalled();
  });
});
