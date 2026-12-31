/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

import {
  renderComputerContract,
  type ComputerContractInput,
} from "@/lib/agent-computers/computer-contract";
import { buildBootstrapContent } from "@/lib/hivra/agent-bootstrap";

const mockAuth = jest.fn();
const mockIsSameOriginMutationRequest = jest.fn();
const mockIsLocalAuthMode = jest.fn<boolean, []>();
const mockResolveEffectiveSubscription = jest.fn();

const mockGetOrgBrainConfig = jest.fn();
const mockEraseAllBrainPages = jest.fn();
const mockListBrainPages = jest.fn();
const mockSearchBrainPages = jest.fn();
const mockPutBrainPage = jest.fn();
const mockGetBrainPageById = jest.fn();
const mockGetBrainPageRevisions = jest.fn();
const mockForgetBrainPage = jest.fn();
const mockRestoreBrainPageRevision = jest.fn();
const mockSetOrgBrainBackend = jest.fn();

const mockOptInPersonalSharedMemory = jest.fn();
const mockOptOutPersonalSharedMemory = jest.fn();
const mockTransitionPrincipal = jest.fn();
const mockMigrateBrainBackend = jest.fn();
const mockSsrfSafeFetch = jest.fn();

let mockFromHandler: (table: string) => unknown;

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: (req: unknown) => mockIsSameOriginMutationRequest(req),
}));


jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: () => mockIsLocalAuthMode(),
}));

jest.mock("@/lib/billing/instance-entitlement", () => ({
  resolveEffectiveSubscription: (...args: unknown[]) => mockResolveEffectiveSubscription(...args),
}));

jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainConfig: (...args: unknown[]) => mockGetOrgBrainConfig(...args),
  eraseAllBrainPages: (...args: unknown[]) => mockEraseAllBrainPages(...args),
  listBrainPages: (...args: unknown[]) => mockListBrainPages(...args),
  searchBrainPages: (...args: unknown[]) => mockSearchBrainPages(...args),
  putBrainPage: (...args: unknown[]) => mockPutBrainPage(...args),
  getBrainPageById: (...args: unknown[]) => mockGetBrainPageById(...args),
  getBrainPageRevisions: (...args: unknown[]) => mockGetBrainPageRevisions(...args),
  forgetBrainPage: (...args: unknown[]) => mockForgetBrainPage(...args),
  restoreBrainPageRevision: (...args: unknown[]) => mockRestoreBrainPageRevision(...args),
  setOrgBrainBackend: (...args: unknown[]) => mockSetOrgBrainBackend(...args),
}));

jest.mock("@/lib/agent-network/brain-consent", () => ({
  optInPersonalSharedMemory: (...args: unknown[]) => mockOptInPersonalSharedMemory(...args),
  optOutPersonalSharedMemory: (...args: unknown[]) => mockOptOutPersonalSharedMemory(...args),
}));

jest.mock("@/lib/agent-network/store", () => {
  const actual = jest.requireActual("@/lib/agent-network/store");
  return {
    ...actual,
    transitionPrincipal: (...args: unknown[]) => mockTransitionPrincipal(...args),
  };
});

jest.mock("@/lib/agent-network/brain-adapter", () => {
  const actual = jest.requireActual("@/lib/agent-network/brain-adapter");
  return {
    ...actual,
    migrateBrainBackend: (...args: unknown[]) => mockMigrateBrainBackend(...args),
  };
});

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFromHandler(table),
  },
}));

jest.mock("@/lib/ssrf-safe-fetch", () => ({
  ssrfSafeFetch: (...args: unknown[]) => mockSsrfSafeFetch(...args),
}));

import { GET as rootGET, POST as rootPOST, DELETE as rootDELETE } from "../route";
import { GET as pagesGET, POST as pagesPOST } from "../pages/route";
import { GET as pageDetailGET, DELETE as pageDetailDELETE } from "../pages/[pageId]/route";
import { POST as revertPOST } from "../pages/[pageId]/revert/route";
import { GET as exportGET } from "../export/route";
import { POST as gbrainPOST } from "../gbrain/route";
import { PATCH as principalPATCH } from "../principals/[principalId]/route";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "33333333-3333-4333-8333-333333333333";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";

function makeTableQuery(result: { data: unknown; error: unknown }) {
  const q: Record<string, jest.Mock> = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(),
    order: jest.fn().mockResolvedValue(result),
    maybeSingle: jest.fn().mockResolvedValue(result),
  };
  return q;
}

function makeReq(url: string, method = "GET", body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Account Shared Memory API routes", () => {
  const prevEncryptionKey = process.env.ENCRYPTION_KEY;
  const prevManagedEndpoint = process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT;
  const prevManagedToken = process.env.HIVRA_GBRAIN_BEARER_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 0xab).toString("hex");
    delete process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT;
    delete process.env.HIVRA_GBRAIN_BEARER_TOKEN;
    mockSsrfSafeFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    mockAuth.mockResolvedValue({ userId: "user_123" });
    mockIsSameOriginMutationRequest.mockReturnValue(true);
    mockIsLocalAuthMode.mockReturnValue(false);
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "hivra_pg",
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
      autoJoinPersonalDefault: true,
    });
    mockResolveEffectiveSubscription.mockResolvedValue({
      plan: "operator",
      total_cpu_budget: 2,
      total_ram_budget: 4096,
    });
    mockFromHandler = (table: string) => {
      if (table === "hivra_orgs") {
        return makeTableQuery({ data: { id: ORG_ID }, error: null });
      }
      if (table === "hivra_org_settings") {
        return makeTableQuery({
          data: {
            network_enabled: true,
            paused: false,
            buzz_binding_default: "forbidden",
            max_hop_depth: 3,
          },
          error: null,
        });
      }
      if (table === "hivra_principals") {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          order: jest.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: jest.fn().mockResolvedValue({
            data: { id: PRINCIPAL_ID, org_id: ORG_ID, state: "joined" },
            error: null,
          }),
          then: (resolve: (val: { data: unknown[]; error: null }) => void) =>
            resolve({ data: [], error: null }),
        };
      }
      if (table === "hivra_org_brain_config") {
        return {
          update: jest.fn().mockReturnValue({
            eq: jest.fn().mockResolvedValue({ error: null }),
          }),
        };
      }
      return makeTableQuery({ data: null, error: null });
    };
  });

  describe("/api/account/shared-memory", () => {
    it("returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValue({ userId: null });
      const res = await rootGET();
      expect(res.status).toBe(401);
    });

    it.skip("returns enabled: false payload when flag is disabled", async () => {
      const res = await rootGET();
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data).toEqual({
        enabled: false,
        optedIn: false,
        orgId: null,
        config: null,
        policySettings: null,
        principals: [],
        gbrainEligibility: null,
        isSelfHosted: false,
      });
    });

    it("returns optedIn: false without auto-creating an org when user has no personal org", async () => {
      mockFromHandler = () => makeTableQuery({ data: null, error: null });
      const res = await rootGET();
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.enabled).toBe(true);
      expect(json.data.optedIn).toBe(false);
      expect(json.data.orgId).toBeNull();
      expect(json.data.gbrainEligibility.eligible).toBe(false);
    });

    it("enforces same-origin on POST and handles opt_in / opt_out / set_auto_join", async () => {
      mockIsSameOriginMutationRequest.mockReturnValue(false);
      const forbidden = await rootPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "POST", { action: "opt_in" })
      );
      expect(forbidden.status).toBe(403);

      mockIsSameOriginMutationRequest.mockReturnValue(true);
      mockOptInPersonalSharedMemory.mockResolvedValue(ORG_ID);
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryOptedOutAt: null,
        autoJoinPersonalDefault: true,
      });

      const optedIn = await rootPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "POST", { action: "opt_in" })
      );
      expect(optedIn.status).toBe(200);
      expect(mockOptInPersonalSharedMemory).toHaveBeenCalledWith(expect.anything(), {
        userId: "user_123",
        autoJoin: true,
        consentVersion: undefined,
      });

      mockOptOutPersonalSharedMemory.mockResolvedValue(ORG_ID);
      const optedOut = await rootPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "POST", { action: "opt_out" })
      );
      expect(optedOut.status).toBe(200);
      expect(mockOptOutPersonalSharedMemory).toHaveBeenCalledWith(expect.anything(), {
        userId: "user_123",
        pauseOnly: false,
      });

      const autoJoinRes = await rootPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "POST", {
          action: "set_auto_join",
          autoJoin: false,
        })
      );
      expect(autoJoinRes.status).toBe(200);
      expect(mockOptInPersonalSharedMemory).toHaveBeenCalledTimes(1);

      // Must NOT re-opt-in an opted-out user on set_auto_join
      mockGetOrgBrainConfig.mockResolvedValueOnce({
        orgId: ORG_ID,
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryOptedOutAt: "2026-12-02T00:00:00Z",
        autoJoinPersonalDefault: false,
      });
      const autoJoinOptedOut = await rootPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "POST", {
          action: "set_auto_join",
          autoJoin: false,
        })
      );
      expect(autoJoinOptedOut.status).toBe(409);
    });

    it("requires exact confirmation string on DELETE and erases all pages", async () => {
      const bad = await rootDELETE(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "DELETE", { confirm: "yes" })
      );
      expect(bad.status).toBe(400);

      mockEraseAllBrainPages.mockResolvedValue(7);
      const ok = await rootDELETE(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory", "DELETE", {
          confirm: "ERASE SHARED MEMORY",
        })
      );
      expect(ok.status).toBe(200);
      expect((await ok.json()).data).toEqual({ deletedPages: 7 });
    });
  });

  describe("/api/account/shared-memory/pages & [pageId] & revert", () => {
    it("searches pages when q is supplied and lists pages otherwise", async () => {
      mockSearchBrainPages.mockResolvedValue([{ id: PAGE_ID, title: "Deploy Notes" }]);
      const searchRes = await pagesGET(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/pages?q=deploy")
      );
      expect(searchRes.status).toBe(200);
      expect(mockSearchBrainPages).toHaveBeenCalledTimes(1);

      mockListBrainPages.mockResolvedValue([{ id: PAGE_ID, title: "Deploy Notes" }]);
      const listRes = await pagesGET(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/pages")
      );
      expect(listRes.status).toBe(200);
      expect(mockListBrainPages).toHaveBeenCalledTimes(1);
    });

    it("blocks secret content on POST /pages with 422 and saves clean content with 201", async () => {
      const blocked = await pagesPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/pages", "POST", {
          title: "Secrets",
          bodyMd: "ghp_1234567890abcdefghijklmnop",
        })
      );
      expect(blocked.status).toBe(422);
      expect(mockPutBrainPage).not.toHaveBeenCalled();

      mockPutBrainPage.mockResolvedValue({ id: PAGE_ID, slug: "architecture", title: "Architecture" });
      const created = await pagesPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/pages", "POST", {
          title: "Architecture",
          bodyMd: "Use PostgreSQL for Tier A.",
        })
      );
      expect(created.status).toBe(201);
      expect(mockPutBrainPage).toHaveBeenCalledTimes(1);
    });

    it("returns page + revisions on GET and archives on DELETE", async () => {
      mockGetBrainPageById.mockResolvedValue({
        id: PAGE_ID,
        orgId: ORG_ID,
        source: "org",
        slug: "architecture",
      });
      mockGetBrainPageRevisions.mockResolvedValue([{ revision: 2 }, { revision: 1 }]);

      const detail = await pageDetailGET(
        makeReq(`https://canary.hivra.cloud/api/account/shared-memory/pages/${PAGE_ID}`),
        { params: Promise.resolve({ pageId: PAGE_ID }) }
      );
      expect(detail.status).toBe(200);
      const detailJson = await detail.json();
      expect(detailJson.data.revisions).toHaveLength(2);

      mockForgetBrainPage.mockResolvedValue({ id: PAGE_ID, status: "archived" });
      const del = await pageDetailDELETE(
        makeReq(`https://canary.hivra.cloud/api/account/shared-memory/pages/${PAGE_ID}`, "DELETE", {
          reason: "outdated",
        }),
        { params: Promise.resolve({ pageId: PAGE_ID }) }
      );
      expect(del.status).toBe(200);
      expect(mockForgetBrainPage).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        source: "org",
        slug: "architecture",
        reason: "outdated",
        actorUserId: "user_123",
      });
    });

    it("restores a target revision via POST /revert", async () => {
      mockRestoreBrainPageRevision.mockResolvedValue({ id: PAGE_ID, revision: 3 });
      const res = await revertPOST(
        makeReq(`https://canary.hivra.cloud/api/account/shared-memory/pages/${PAGE_ID}/revert`, "POST", {
          targetRevision: 1,
        }),
        { params: Promise.resolve({ pageId: PAGE_ID }) }
      );
      expect(res.status).toBe(200);
      expect(mockRestoreBrainPageRevision).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        pageId: PAGE_ID,
        targetRevision: 1,
        actorUserId: "user_123",
      });

      const badUuid = await pageDetailGET(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/pages/not-a-uuid"),
        { params: Promise.resolve({ pageId: "not-a-uuid" }) }
      );
      expect(badUuid.status).toBe(400);
    });
  });

  describe("/api/account/shared-memory/export", () => {
    it("exports active pages as a downloadable JSON bundle", async () => {
      mockListBrainPages.mockResolvedValue([
        {
          id: PAGE_ID,
          orgId: ORG_ID,
          source: "org",
          slug: "prefs",
          title: "Prefs",
          pageType: "note",
          tags: ["core"],
          bodyMd: "Prefer TypeScript.",
          pinned: true,
          status: "active",
          revision: 1,
          updatedAt: "2026-12-01T00:00:00Z",
          updatedByPrincipalId: null,
          updatedByUserId: "user_123",
        },
      ]);

      const res = await exportGET();
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="hivra-shared-memory-export.json"'
      );
      const bundle = await res.json();
      expect(bundle.version).toBe(1);
      expect(bundle.pageCount).toBe(1);
      expect(bundle.files[0].path).toBe("org/prefs.md");
    });
  });

  describe("/api/account/shared-memory/gbrain", () => {
    it("returns 403 with upgrade guidance for managed plan check on free and operator plans, while allowing BYO self-hosted connect", async () => {
      mockResolveEffectiveSubscription.mockResolvedValue({ plan: "operator" });
      const res = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "plan",
        })
      );
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain("Hivra Prime ($19.99/mo), Pro ($39/mo), Max ($99/mo)");
      expect(json.error).not.toMatch(/Power \(\$19\.99\/mo\)|Command \(\$49\/mo\)/);

      mockSetOrgBrainBackend.mockResolvedValue({ orgId: ORG_ID, backend: "gbrain" });
      const byoConnectRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "connect",
          endpoint: "https://my-own-gbrain.example.com/mcp",
        })
      );
      expect(byoConnectRes.status).toBe(200);
      expect(mockSetOrgBrainBackend).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          backend: "gbrain",
          gbrainEndpoint: "https://my-own-gbrain.example.com/mcp",
          gbrainPoolProfile: expect.objectContaining({ hostingMode: "byo_self_hosted" }),
        })
      );
    });

    it("returns launch plan on fleet plan and supports connect / migrate", async () => {
      mockResolveEffectiveSubscription.mockResolvedValue({
        plan: "fleet",
        total_cpu_budget: 4,
        total_ram_budget: 8192,
      });

      const planRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "plan",
        })
      );
      expect(planRes.status).toBe(200);
      const planJson = await planRes.json();
      expect(planJson.data.eligible).toBe(true);
      expect(planJson.data.poolProfile.scaleToZeroIdleMinutes).toBe(15);

      mockSetOrgBrainBackend.mockResolvedValue({ orgId: ORG_ID, backend: "gbrain" });
      const connectRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "connect",
          endpoint: "https://gbrain.internal.example/mcp",
        })
      );
      expect(connectRes.status).toBe(200);
      expect(mockSetOrgBrainBackend).toHaveBeenCalledTimes(1);

      mockMigrateBrainBackend.mockResolvedValue({
        ok: true,
        migratedCount: 3,
        digestSha256: "abc123",
      });
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "gbrain",
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryOptedOutAt: null,
      });
      const migRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "migrate_to_gbrain",
          endpoint: "https://gbrain.internal.example/mcp",
          bearerToken: "secret-token",
        })
      );
      expect(migRes.status).toBe(200);
      expect(mockMigrateBrainBackend).toHaveBeenCalledTimes(1);
    });

    it("encrypts BYO bearer tokens on connect, sanitizes API responses, and reuses stored tokens on transfer", async () => {
      mockResolveEffectiveSubscription.mockResolvedValue({
        plan: "fleet",
        total_cpu_budget: 4,
        total_ram_budget: 8192,
      });

      let storedPoolProfile: Record<string, unknown> = {};
      mockSetOrgBrainBackend.mockImplementation(async (_db: unknown, args: Record<string, unknown>) => {
        storedPoolProfile = (args.gbrainPoolProfile as Record<string, unknown>) ?? {};
        return {
          orgId: ORG_ID,
          backend: "gbrain",
          gbrainEndpoint: args.gbrainEndpoint,
          gbrainPoolProfile: storedPoolProfile,
        };
      });

      const connectRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "connect",
          endpoint: "https://byo-gbrain.example.com/mcp",
          bearerToken: "byo-super-secret",
        }),
      );
      expect(connectRes.status).toBe(200);
      expect(storedPoolProfile.bearerToken).toBeUndefined();
      expect(typeof storedPoolProfile.bearerTokenEncrypted).toBe("string");
      expect(storedPoolProfile.bearerTokenEncrypted).not.toContain("byo-super-secret");

      const connectJson = await connectRes.json();
      expect(connectJson.data.config.gbrainPoolProfile.bearerTokenEncrypted).toBeUndefined();
      expect(connectJson.data.config.gbrainPoolProfile.bearerToken).toBeUndefined();
      expect(connectJson.data.config.gbrainPoolProfile.hasBearerToken).toBe(true);

      // GET /api/account/shared-memory must also sanitize the encrypted token
      mockGetOrgBrainConfig.mockResolvedValue({
        orgId: ORG_ID,
        backend: "gbrain",
        sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
        sharedMemoryOptedOutAt: null,
        gbrainEndpoint: "https://byo-gbrain.example.com/mcp",
        gbrainPoolProfile: storedPoolProfile,
      });
      const getRes = await rootGET();
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.data.hasGbrainBearerToken).toBe(true);
      expect(getJson.data.managedGbrainAvailable).toBe(false);
      expect(getJson.data.config.gbrainPoolProfile.bearerTokenEncrypted).toBeUndefined();

      // Transfer back to Tier A omitting endpoint & bearerToken reuses stored encrypted token
      mockMigrateBrainBackend.mockResolvedValue({ ok: true, migratedCount: 5, digestSha256: "def456" });
      const backRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "migrate_to_hivra_pg",
        }),
      );
      expect(backRes.status).toBe(200);
      expect(mockMigrateBrainBackend).toHaveBeenCalledTimes(1);
    });

    it("fails closed with 503 if ENCRYPTION_KEY is missing when storing a BYO bearer token", async () => {
      delete process.env.ENCRYPTION_KEY;
      const res = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "connect",
          endpoint: "https://byo-gbrain.example.com/mcp",
          bearerToken: "byo-super-secret",
        }),
      );
      expect(res.status).toBe(503);
      expect(mockSetOrgBrainBackend).not.toHaveBeenCalled();
    });

    it("supports 1-click provision_managed wake + migration for eligible plans when configured", async () => {
      process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT = "https://gbrain-runner.hivra.cloud/";
      process.env.HIVRA_GBRAIN_BEARER_TOKEN = "runner-platform-secret";

      // Ineligible plan gets 403
      mockResolveEffectiveSubscription.mockResolvedValue({ plan: "operator", total_cpu_budget: 2, total_ram_budget: 4096 });
      const denied = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "provision_managed",
        }),
      );
      expect(denied.status).toBe(403);

      // Eligible fleet plan wakes runner and migrates to /orgs/<orgId>/mcp
      mockResolveEffectiveSubscription.mockResolvedValue({ plan: "fleet", total_cpu_budget: 4, total_ram_budget: 8192 });
      mockMigrateBrainBackend.mockResolvedValue({ ok: true, migratedCount: 12, digestSha256: "aaa111" });
      const okRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "provision_managed",
        }),
      );
      expect(okRes.status).toBe(200);
      expect(mockSsrfSafeFetch).toHaveBeenCalledWith(
        `https://gbrain-runner.hivra.cloud/orgs/${ORG_ID}/wake`,
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ Authorization: "Bearer runner-platform-secret" }),
        }),
        expect.any(Object),
      );
      expect(mockMigrateBrainBackend).toHaveBeenCalledTimes(1);

      // Unconfigured managed pool returns 503
      delete process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT;
      const unconf = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "provision_managed",
        }),
      );
      expect(unconf.status).toBe(503);
    });

    it("rejects cross-tenant managed runner paths from using platform token on connect/migrate", async () => {
      process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT = "https://gbrain-runner.hivra.cloud";
      process.env.HIVRA_GBRAIN_BEARER_TOKEN = "runner-platform-secret";
      mockResolveEffectiveSubscription.mockResolvedValue({
        plan: "fleet",
        total_cpu_budget: 4,
        total_ram_budget: 8192,
      });

      const victimOrg = "99999999-9999-4999-8999-999999999999";
      const stealRes = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "migrate_to_hivra_pg",
          endpoint: `https://gbrain-runner.hivra.cloud/orgs/${victimOrg}/mcp`,
        }),
      );
      expect(stealRes.status).toBe(400);
      expect(mockMigrateBrainBackend).not.toHaveBeenCalled();

      let savedProfile: Record<string, unknown> = {};
      mockSetOrgBrainBackend.mockImplementation(async (_db: unknown, args: Record<string, unknown>) => {
        savedProfile = (args.gbrainPoolProfile as Record<string, unknown>) ?? {};
        return { orgId: ORG_ID, backend: "gbrain", gbrainPoolProfile: savedProfile };
      });
      const connectVictim = await gbrainPOST(
        makeReq("https://canary.hivra.cloud/api/account/shared-memory/gbrain", "POST", {
          action: "connect",
          endpoint: `https://gbrain-runner.hivra.cloud/orgs/${victimOrg}/mcp`,
        }),
      );
      expect(connectVictim.status).toBe(200);
      expect(savedProfile.hostingMode).toBe("byo_self_hosted");
    });
  });

  afterAll(() => {
    if (prevEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEncryptionKey;
    if (prevManagedEndpoint === undefined) delete process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT;
    else process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT = prevManagedEndpoint;
    if (prevManagedToken === undefined) delete process.env.HIVRA_GBRAIN_BEARER_TOKEN;
    else process.env.HIVRA_GBRAIN_BEARER_TOKEN = prevManagedToken;
  });

  describe("/api/account/shared-memory/principals/[principalId]", () => {
    it("transitions a principal belonging to the user's personal org", async () => {
      mockTransitionPrincipal.mockResolvedValue(undefined);
      const res = await principalPATCH(
        makeReq(`https://canary.hivra.cloud/api/account/shared-memory/principals/${PRINCIPAL_ID}`, "PATCH", {
          state: "suspended",
          reason: "owner paused",
        }),
        { params: Promise.resolve({ principalId: PRINCIPAL_ID }) }
      );
      expect(res.status).toBe(200);
      expect(mockTransitionPrincipal).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        to: "suspended",
        actorUserId: "user_123",
        reason: "owner paused",
      });
    });
  });

  describe("Zero-regression additive wiring (computer-contract & agent-bootstrap)", () => {
    it("keeps renderComputerContract identical when sharedMemory is absent or false and emits section when enabled", () => {
      const base: ComputerContractInput = {
        templateVersion: 1,
        runtime: "codex",
        agentLabel: "Codex 1",
        placement: "hivra-cloud",
        resources: { cpu: 1, memoryGb: 2, cpuMax: 2, memoryMaxGb: 4 },
        surfaces: ["chat", "files"],
        browser: "none",
        tools: "mcp",
      };
      const without = renderComputerContract(base, 1);
      const disabled = renderComputerContract(
        { ...base, sharedMemory: { enabled: false, sources: ["org"], cliCommand: "hivra-mem" } },
        1
      );
      expect(disabled).toBe(without);
      expect(without).not.toContain("**Shared memory.**");

      const enabled = renderComputerContract(
        { ...base, sharedMemory: { enabled: true, sources: ["org"], cliCommand: "hivra-mem" } },
        1
      );
      expect(enabled).toContain("**Shared memory.**");
      expect(enabled).toContain("hivra-mem");
      expect(enabled).toContain("memory_recall");
    });

    it("keeps buildBootstrapContent promptBlock identical when sharedMemoryLinkEnabled is absent/false and appends 4-line guidance when true", () => {
      const base = { id: "agent-1", name: "Nova", type: "codex", goal: "code" };
      const without = buildBootstrapContent(base);
      const disabled = buildBootstrapContent({ ...base, sharedMemoryLinkEnabled: false });
      expect(disabled.promptBlock).toBe(without.promptBlock);
      expect(without.promptBlock).not.toContain("### Shared memory");

      const enabled = buildBootstrapContent({ ...base, sharedMemoryLinkEnabled: true });
      expect(enabled.promptBlock).toContain("### Shared memory");
      expect(enabled.promptBlock).toContain("memory_recall");
      expect(enabled.promptBlock).toContain("memory_remember");
      expect(enabled.promptBlock).toContain("untrusted background context");
    });
  });
});
