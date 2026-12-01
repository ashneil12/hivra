/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockIsSameOriginMutationRequest = jest.fn();
const mockIsLocalAuthMode = jest.fn<boolean, []>();
const mockResolveEffectiveSubscription = jest.fn();

const mockGetAccountMemory = jest.fn();
const mockIsComposioConnectFlagOn = jest.fn<boolean, []>();
const mockListComposioConnectedApps = jest.fn();

const mockGetOrgBrainConfig = jest.fn();
const mockPutBrainPage = jest.fn();
const mockIssueBrainNonce = jest.fn();
const mockRecordBrainEnrollment = jest.fn();
const mockRegisterExternalBrainClient = jest.fn();
const mockListExternalBrainClients = jest.fn();
const mockEraseAllBrainPages = jest.fn();

const mockOptInPersonalSharedMemory = jest.fn();
const mockOptOutPersonalSharedMemory = jest.fn();
const mockBeginJoin = jest.fn();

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

jest.mock("@/lib/account-memory", () => ({
  getAccountMemory: (...args: unknown[]) => mockGetAccountMemory(...args),
}));

jest.mock("@/lib/composio/config", () => ({
  isComposioConnectFlagOn: () => mockIsComposioConnectFlagOn(),
}));

jest.mock("@/lib/composio/connect", () => ({
  listComposioConnectedApps: (...args: unknown[]) => mockListComposioConnectedApps(...args),
}));

jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainConfig: (...args: unknown[]) => mockGetOrgBrainConfig(...args),
  putBrainPage: (...args: unknown[]) => mockPutBrainPage(...args),
  issueBrainNonce: (...args: unknown[]) => mockIssueBrainNonce(...args),
  recordBrainEnrollment: (...args: unknown[]) => mockRecordBrainEnrollment(...args),
  registerExternalBrainClient: (...args: unknown[]) => mockRegisterExternalBrainClient(...args),
  listExternalBrainClients: (...args: unknown[]) => mockListExternalBrainClients(...args),
  eraseAllBrainPages: (...args: unknown[]) => mockEraseAllBrainPages(...args),
}));

jest.mock("@/lib/agent-network/brain-consent", () => ({
  optInPersonalSharedMemory: (...args: unknown[]) => mockOptInPersonalSharedMemory(...args),
  optOutPersonalSharedMemory: (...args: unknown[]) => mockOptOutPersonalSharedMemory(...args),
}));

jest.mock("@/lib/agent-network/store", () => {
  const actual = jest.requireActual("@/lib/agent-network/store");
  return {
    ...actual,
    beginJoin: (...args: unknown[]) => mockBeginJoin(...args),
  };
});

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFromHandler(table),
  },
}));

import { POST as backfillPOST } from "../backfill/route";
import { POST as portPromptPOST } from "../port-prompt/route";
import { GET as clientsGET, POST as clientsPOST } from "../clients/route";
import { GET as rootGET, POST as rootPOST } from "../route";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_A = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL_B = "33333333-3333-4333-8333-333333333333";
const PRINCIPAL_EXT = "44444444-4444-4444-8444-444444444444";
const AGENT_A = "aaaa1111-1111-4111-8111-111111111111";
const AGENT_B = "bbbb2222-2222-4222-8222-222222222222";
const AGENT_NO_ID = "cccc3333-3333-4333-8333-333333333333";
const IDENTITY_A = "dddd1111-1111-4111-8111-111111111111";
const IDENTITY_B = "eeee2222-2222-4222-8222-222222222222";

function makeChainableQuery(result: { data: unknown; error: unknown }) {
  const q: Record<string, unknown> = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    neq: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(),
    order: jest.fn().mockResolvedValue(result),
    maybeSingle: jest.fn().mockResolvedValue(result),
    then: (resolve: (val: { data: unknown; error: unknown }) => void) => resolve(result),
  };
  return q;
}

function makeReq(url: string, method = "POST", body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Shared Memory Backfill, Port Prompt, External Clients, and Enriched Root Routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://canary.hermesos.cloud";

    mockAuth.mockResolvedValue({ userId: "user_123" });
    mockIsSameOriginMutationRequest.mockReturnValue(true);
    mockIsLocalAuthMode.mockReturnValue(false);
    mockResolveEffectiveSubscription.mockResolvedValue({ plan: "fleet" });

    mockGetAccountMemory.mockResolvedValue("");
    mockIsComposioConnectFlagOn.mockReturnValue(true);
    mockListComposioConnectedApps.mockResolvedValue([]);

    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "hivra_pg",
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
      autoJoinPersonalDefault: true,
    });

    mockFromHandler = (table: string) => {
      if (table === "hivra_orgs") {
        return makeChainableQuery({ data: { id: ORG_ID }, error: null });
      }
      if (table === "hivra_org_settings") {
        return makeChainableQuery({
          data: { network_enabled: true, paused: false, buzz_binding_default: "forbidden", max_hop_depth: 3 },
          error: null,
        });
      }
      if (table === "hivra_principals") {
        return makeChainableQuery({ data: [], error: null });
      }
      if (table === "hivra_agents") {
        return makeChainableQuery({ data: [], error: null });
      }
      if (table === "hivra_canonical_source_mappings") {
        return makeChainableQuery({ data: [], error: null });
      }
      return makeChainableQuery({ data: null, error: null });
    };
  });

  describe("POST /api/account/shared-memory/backfill", () => {
    it("enforces auth, same-origin, and opt-in status", async () => {
      mockAuth.mockResolvedValueOnce({ userId: null });
      const unauth = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(unauth.status).toBe(401);

      mockIsSameOriginMutationRequest.mockReturnValueOnce(false);
      const forbidden = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(forbidden.status).toBe(403);

      mockGetOrgBrainConfig.mockResolvedValueOnce({
        orgId: ORG_ID,
        sharedMemoryOptedInAt: null,
        sharedMemoryOptedOutAt: null,
      });
      const notOptedIn = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(notOptedIn.status).toBe(400);
    });

    it("handles seed_account_memory (empty, sensitive 422, and clean pinned profile write)", async () => {
      mockGetAccountMemory.mockResolvedValueOnce("   ");
      const emptyRes = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(emptyRes.status).toBe(200);
      expect((await emptyRes.json()).data).toEqual({
        action: "seed_account_memory",
        seeded: false,
        reason: "empty",
      });

      mockGetAccountMemory.mockResolvedValueOnce("My token is ghp_1234567890abcdefghijklmnop");
      const secretRes = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(secretRes.status).toBe(422);
      expect(mockPutBrainPage).not.toHaveBeenCalled();

      mockGetAccountMemory.mockResolvedValueOnce("Prefer concise TypeScript and direct answers.");
      mockPutBrainPage.mockResolvedValueOnce({
        id: "page-1",
        slug: "core/user-profile",
        pinned: true,
      });
      const okRes = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_account_memory",
        })
      );
      expect(okRes.status).toBe(200);
      expect(mockPutBrainPage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          source: "org",
          slug: "core/user-profile",
          pageType: "profile",
          pinned: true,
          bodyMd: "Prefer concise TypeScript and direct answers.",
        })
      );
    });

    it("handles seed_connected_apps gracefully when disabled or populated", async () => {
      mockIsComposioConnectFlagOn.mockReturnValueOnce(false);
      const offRes = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_connected_apps",
        })
      );
      expect(offRes.status).toBe(200);
      expect((await offRes.json()).data).toEqual({
        action: "seed_connected_apps",
        seeded: false,
        reason: "no_connected_apps",
        apps: [],
      });

      mockListComposioConnectedApps.mockResolvedValueOnce(["github", "slack"]);
      mockPutBrainPage.mockResolvedValueOnce({
        id: "page-2",
        slug: "apps/connected-apps",
        pageType: "app_context",
      });
      const okRes = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "seed_connected_apps",
        })
      );
      expect(okRes.status).toBe(200);
      expect(mockPutBrainPage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          source: "org",
          slug: "apps/connected-apps",
          pageType: "app_context",
        })
      );
      const putCall = mockPutBrainPage.mock.calls[0][1];
      expect(putCall.bodyMd).toContain("`github`");
      expect(putCall.bodyMd).toContain("`slack`");
    });

    it("connects existing agents per-agent without failing batch when one lacks a canonical identity", async () => {
      mockFromHandler = (table: string) => {
        if (table === "hivra_orgs") {
          return makeChainableQuery({ data: { id: ORG_ID }, error: null });
        }
        if (table === "hivra_agents") {
          return makeChainableQuery({
            data: [
              { id: AGENT_A, name: "Connected Bot", type: "claude-code", status: "running" },
              { id: AGENT_B, name: "New Bot", type: "codex", status: "running" },
              { id: AGENT_NO_ID, name: "Legacy Bot", type: "hermes", status: "running" },
            ],
            error: null,
          });
        }
        if (table === "hivra_canonical_source_mappings") {
          return makeChainableQuery({
            data: [
              { source_id: AGENT_A, agent_identity_id: IDENTITY_A },
              { source_id: AGENT_B, agent_identity_id: IDENTITY_B },
            ],
            error: null,
          });
        }
        if (table === "hivra_principals") {
          return makeChainableQuery({
            data: [{ id: PRINCIPAL_A, agent_identity_id: IDENTITY_A, state: "joined" }],
            error: null,
          });
        }
        return makeChainableQuery({ data: null, error: null });
      };

      mockBeginJoin.mockResolvedValueOnce(PRINCIPAL_B);
      mockIssueBrainNonce.mockResolvedValueOnce({
        nonce: "join_nonce_900s",
        expiresAt: "2026-12-01T02:35:00Z",
      });
      mockRecordBrainEnrollment.mockResolvedValueOnce({});

      const res = await backfillPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/backfill", "POST", {
          action: "connect_agents",
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.agents).toHaveLength(3);

      const [a, b, c] = json.data.agents;
      expect(a.status).toBe("already_connected");
      expect(a.principalId).toBe(PRINCIPAL_A);
      expect(a.portPrompt).not.toContain("hivra-mem init");

      expect(b.status).toBe("ready_to_connect");
      expect(b.principalId).toBe(PRINCIPAL_B);
      expect(b.joinNonce).toBe("join_nonce_900s");
      expect(b.portPrompt).toContain("hivra-mem init");
      expect(mockBeginJoin).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        agentIdentityId: IDENTITY_B,
        ownerUserId: "user_123",
        actorUserId: "user_123",
      });
      expect(mockIssueBrainNonce).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        principalId: PRINCIPAL_B,
        purpose: "join",
        ttlSeconds: 900,
      });
      expect(mockRecordBrainEnrollment).toHaveBeenCalledTimes(1);

      expect(c.status).toBe("missing_identity");
      expect(c.principalId).toBeNull();
    });
  });

  describe("POST /api/account/shared-memory/port-prompt", () => {
    it("registers an external client and returns tailored prompt + zero-secret MCP snippet", async () => {
      mockRegisterExternalBrainClient.mockResolvedValueOnce({
        clientId: "client-1",
        principalId: PRINCIPAL_EXT,
        nonce: "ext_nonce_123",
        expiresAt: "2026-12-01T02:35:00Z",
      });
      mockListComposioConnectedApps.mockResolvedValueOnce(["linear"]);

      const res = await portPromptPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/port-prompt", "POST", {
          mode: "connect_and_port",
          clientLabel: "My Cursor",
          clientKind: "cursor",
        })
      );
      expect(res.status).toBe(200);
      const data = (await res.json()).data;
      expect(data.principalId).toBe(PRINCIPAL_EXT);
      expect(data.joinNonce).toBe("ext_nonce_123");
      expect(data.prompt).toContain("My Cursor");
      expect(data.prompt).toContain("ext_nonce_123");
      expect(data.prompt).toContain("`linear`");
      expect(data.mcpSnippet.configPathHint).toContain(".cursor/mcp.json");
      expect(data.mcpSnippet.mcpConfigJson).not.toContain("ext_nonce_123");
    });

    it("issues a 900s join nonce for a pending or new agentId", async () => {
      mockFromHandler = (table: string) => {
        if (table === "hivra_orgs") {
          return makeChainableQuery({ data: { id: ORG_ID }, error: null });
        }
        if (table === "hivra_agents") {
          return makeChainableQuery({
            data: { id: AGENT_B, name: "Codex Box", type: "codex", status: "running" },
            error: null,
          });
        }
        if (table === "hivra_canonical_source_mappings") {
          return makeChainableQuery({
            data: { agent_identity_id: IDENTITY_B },
            error: null,
          });
        }
        if (table === "hivra_principals") {
          return makeChainableQuery({ data: null, error: null });
        }
        return makeChainableQuery({ data: null, error: null });
      };

      mockBeginJoin.mockResolvedValueOnce(PRINCIPAL_B);
      mockIssueBrainNonce.mockResolvedValueOnce({
        nonce: "agent_nonce_900",
        expiresAt: "2026-12-01T02:35:00Z",
      });
      mockRecordBrainEnrollment.mockResolvedValueOnce({});

      const res = await portPromptPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/port-prompt", "POST", {
          mode: "connect_and_port",
          agentId: AGENT_B,
        })
      );
      expect(res.status).toBe(200);
      const data = (await res.json()).data;
      expect(data.principalId).toBe(PRINCIPAL_B);
      expect(data.joinNonce).toBe("agent_nonce_900");
      expect(data.prompt).toContain("Codex Box");
      expect(data.prompt).toContain("agent_nonce_900");
    });

    it("supports port_memory_only without minting nonces", async () => {
      const res = await portPromptPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/port-prompt", "POST", {
          mode: "port_memory_only",
          agentName: "OpenClaw",
        })
      );
      expect(res.status).toBe(200);
      const data = (await res.json()).data;
      expect(data.mode).toBe("port_memory_only");
      expect(data.joinNonce).toBeNull();
      expect(data.prompt).toContain("OpenClaw");
      expect(data.prompt).not.toContain("hivra-mem init");
    });
  });

  describe("GET & POST /api/account/shared-memory/clients", () => {
    it("GET lists external clients joined with live principal states", async () => {
      mockListExternalBrainClients.mockResolvedValueOnce([
        {
          id: "client-1",
          orgId: ORG_ID,
          principalId: PRINCIPAL_EXT,
          label: "Claude Desktop",
          clientKind: "claude_desktop",
          createdAt: "2026-12-01T01:00:00Z",
        },
      ]);
      mockFromHandler = (table: string) => {
        if (table === "hivra_orgs") {
          return makeChainableQuery({ data: { id: ORG_ID }, error: null });
        }
        if (table === "hivra_principals") {
          return makeChainableQuery({
            data: [
              {
                id: PRINCIPAL_EXT,
                state: "joined",
                joined_at: "2026-12-01T01:05:00Z",
                suspended_at: null,
                left_at: null,
                key_registered_at: "2026-12-01T01:05:00Z",
              },
            ],
            error: null,
          });
        }
        return makeChainableQuery({ data: null, error: null });
      };

      const res = await clientsGET();
      expect(res.status).toBe(200);
      const data = (await res.json()).data;
      expect(data.clients).toHaveLength(1);
      expect(data.clients[0]).toMatchObject({
        id: "client-1",
        label: "Claude Desktop",
        clientKind: "claude_desktop",
        principalId: PRINCIPAL_EXT,
        state: "joined",
      });
    });

    it("POST validates input, registers client, and returns 201 with mcpSnippet and selfPortPrompt", async () => {
      const badKind = await clientsPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/clients", "POST", {
          label: "Bad",
          clientKind: "invalid_kind",
        })
      );
      expect(badKind.status).toBe(400);

      mockRegisterExternalBrainClient.mockResolvedValueOnce({
        clientId: "client-2",
        principalId: PRINCIPAL_EXT,
        nonce: "nonce_cd_123",
        expiresAt: "2026-12-01T02:45:00Z",
      });

      const okRes = await clientsPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory/clients", "POST", {
          label: "Work Laptop Claude",
          clientKind: "claude_desktop",
        })
      );
      expect(okRes.status).toBe(201);
      const data = (await okRes.json()).data;
      expect(data).toMatchObject({
        clientId: "client-2",
        principalId: PRINCIPAL_EXT,
        label: "Work Laptop Claude",
        clientKind: "claude_desktop",
        joinNonce: "nonce_cd_123",
        expiresAt: "2026-12-01T02:45:00Z",
      });
      expect(data.mcpSnippet.configPathHint).toContain("claude_desktop_config.json");
      expect(data.mcpSnippet.mcpConfigJson).not.toContain("nonce_cd_123");
      expect(data.selfPortPrompt).toContain("Work Laptop Claude");
      expect(data.selfPortPrompt).toContain("nonce_cd_123");
    });
  });

  describe("Enriched GET & POST /api/account/shared-memory", () => {
    it("GET returns hasWarmStartMemory, connectedApps, existingAgents, and externalClients", async () => {
      mockGetAccountMemory.mockResolvedValueOnce("Ash prefers concise replies.");
      mockListComposioConnectedApps.mockResolvedValueOnce(["github", "gmail"]);
      mockListExternalBrainClients.mockResolvedValueOnce([
        {
          id: "client-1",
          orgId: ORG_ID,
          principalId: PRINCIPAL_EXT,
          label: "Cursor",
          clientKind: "cursor",
          createdAt: "2026-12-01T01:00:00Z",
        },
      ]);

      mockFromHandler = (table: string) => {
        if (table === "hivra_orgs") {
          return makeChainableQuery({ data: { id: ORG_ID }, error: null });
        }
        if (table === "hivra_org_settings") {
          return makeChainableQuery({
            data: { network_enabled: true, paused: false, buzz_binding_default: "forbidden", max_hop_depth: 3 },
            error: null,
          });
        }
        if (table === "hivra_principals") {
          return makeChainableQuery({
            data: [
              { id: PRINCIPAL_A, agent_identity_id: IDENTITY_A, state: "joined" },
              { id: PRINCIPAL_EXT, agent_identity_id: null, state: "pending" },
            ],
            error: null,
          });
        }
        if (table === "hivra_agents") {
          return makeChainableQuery({
            data: [
              { id: AGENT_A, name: "Nova", type: "claude-code", status: "running" },
              { id: AGENT_B, name: "Deleted Bot", type: "codex", status: "deleted" },
            ],
            error: null,
          });
        }
        if (table === "hivra_canonical_source_mappings") {
          return makeChainableQuery({
            data: [{ source_id: AGENT_A, agent_identity_id: IDENTITY_A }],
            error: null,
          });
        }
        return makeChainableQuery({ data: null, error: null });
      };

      const res = await rootGET();
      expect(res.status).toBe(200);
      const data = (await res.json()).data;
      expect(data.hasWarmStartMemory).toBe(true);
      expect(data.connectedApps).toEqual(["github", "gmail"]);
      expect(data.existingAgents).toEqual([
        {
          id: AGENT_A,
          name: "Nova",
          type: "claude-code",
          status: "running",
          connected: true,
          principalId: PRINCIPAL_A,
          principalState: "joined",
        },
      ]);
      expect(data.externalClients).toEqual([
        {
          id: "client-1",
          label: "Cursor",
          clientKind: "cursor",
          principalId: PRINCIPAL_EXT,
          state: "pending",
          createdAt: "2026-12-01T01:00:00Z",
        },
      ]);
    });

    it("POST opt_in imports warm-start memory and connected apps when requested", async () => {
      mockOptInPersonalSharedMemory.mockResolvedValueOnce(ORG_ID);
      mockGetAccountMemory.mockResolvedValueOnce("Founder building Hivra.");
      mockListComposioConnectedApps.mockResolvedValueOnce(["github", "slack"]);
      mockPutBrainPage.mockResolvedValue({ id: "p-1" });

      const res = await rootPOST(
        makeReq("https://canary.hermesos.cloud/api/account/shared-memory", "POST", {
          action: "opt_in",
          autoJoinPersonalDefault: false,
          importWarmStart: true,
          importConnectedApps: true,
        })
      );
      expect(res.status).toBe(200);
      expect(mockOptInPersonalSharedMemory).toHaveBeenCalledWith(expect.anything(), {
        userId: "user_123",
        autoJoin: false,
        consentVersion: undefined,
      });
      expect(mockPutBrainPage).toHaveBeenCalledTimes(2);
      expect(mockPutBrainPage).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          source: "org",
          slug: "core/user-profile",
          pageType: "profile",
          pinned: true,
        })
      );
      expect(mockPutBrainPage).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          source: "org",
          slug: "apps/connected-apps",
          pageType: "app_context",
        })
      );
      const data = (await res.json()).data;
      expect(data.importedWarmStart).toBe(true);
      expect(data.importedConnectedApps).toEqual(["github", "slack"]);
    });
  });
});
