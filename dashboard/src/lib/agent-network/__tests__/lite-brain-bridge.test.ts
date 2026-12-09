import { verifyAgentKeyProof } from "../agent-key";
import {
  handleLiteBrainBridgeCall,
  liteAgentClientLabel,
  resolveUserSharedMemoryBackend,
} from "../lite-brain-bridge";

const mockCreateGbrainAdapter = jest.fn();
const mockCreatePgAdapter = jest.fn();
const mockHandleBrainMcpRequest = jest.fn();
const mockGetOrgBrainConfig = jest.fn();
const mockRegisterExternalBrainClient = jest.fn();
const mockConsumeBrainNonce = jest.fn();
const mockIssueBrainNonce = jest.fn();
const mockRegisterPrincipalKey = jest.fn();
const mockTransitionPrincipal = jest.fn();
const mockGrantPersonalAgentOrgWrite = jest.fn();
const mockAppendAudit = jest.fn();
const mockCreateSupabaseAuthzStore = jest.fn();

jest.mock("../brain-adapter", () => ({
  createGbrainHttpBrainAdapter: (...args: unknown[]) => mockCreateGbrainAdapter(...args),
  createHivraPostgresBrainAdapter: (...args: unknown[]) => mockCreatePgAdapter(...args),
}));

jest.mock("../brain-mcp", () => ({
  handleBrainMcpRequest: (...args: unknown[]) => mockHandleBrainMcpRequest(...args),
}));

jest.mock("../brain-store", () => ({
  getOrgBrainConfig: (...args: unknown[]) => mockGetOrgBrainConfig(...args),
  registerExternalBrainClient: (...args: unknown[]) => mockRegisterExternalBrainClient(...args),
  consumeBrainNonce: (...args: unknown[]) => mockConsumeBrainNonce(...args),
  issueBrainNonce: (...args: unknown[]) => mockIssueBrainNonce(...args),
}));

jest.mock("../brain-consent", () => ({
  grantPersonalAgentOrgWrite: (...args: unknown[]) => mockGrantPersonalAgentOrgWrite(...args),
}));

jest.mock("../store", () => ({
  AgentNetworkError: class AgentNetworkError extends Error {
    constructor(message: string, readonly status: number) {
      super(message);
    }
  },
  appendAudit: (...args: unknown[]) => mockAppendAudit(...args),
  createSupabaseAuthzStore: (...args: unknown[]) => mockCreateSupabaseAuthzStore(...args),
  registerPrincipalKey: (...args: unknown[]) => mockRegisterPrincipalKey(...args),
  transitionPrincipal: (...args: unknown[]) => mockTransitionPrincipal(...args),
}));

const ORG_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PRINCIPAL_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function makeDb(opts: {
  orgId?: string | null;
  clientPrincipalId?: string | null;
  principalState?: string | null;
  orgSettings?: { network_enabled: boolean; paused: boolean } | null;
}) {
  const settings =
    opts.orgSettings === undefined
      ? (opts.orgId ? { network_enabled: true, paused: false } : null)
      : opts.orgSettings;
  return {
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        maybeSingle: async () => {
          if (table === "hivra_orgs") {
            return { data: opts.orgId ? { id: opts.orgId } : null, error: null };
          }
          if (table === "hivra_org_settings") {
            return { data: settings, error: null };
          }
          if (table === "hivra_brain_external_clients") {
            return {
              data: opts.clientPrincipalId ? { principal_id: opts.clientPrincipalId } : null,
              error: null,
            };
          }
          if (table === "hivra_principals") {
            return {
              data: opts.principalState
                ? { id: opts.clientPrincipalId ?? PRINCIPAL_ID, state: opts.principalState }
                : null,
              error: null,
            };
          }
          return { data: null, error: null };
        },
      };
      return chain;
    },
  } as unknown as Parameters<typeof handleLiteBrainBridgeCall>[0];
}

describe("handleLiteBrainBridgeCall", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreatePgAdapter.mockReturnValue({ kind: "pg" });
    mockCreateGbrainAdapter.mockReturnValue({ kind: "gbrain" });
    mockCreateSupabaseAuthzStore.mockReturnValue({ getContext: jest.fn() });
    mockConsumeBrainNonce.mockResolvedValue(true);
    mockHandleBrainMcpRequest.mockResolvedValue({
      jsonrpc: "2.0",
      id: "1",
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });

  it("returns optedIn=false when the user has not opted into Shared Memory", async () => {
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "hivra_pg",
      sharedMemoryOptedInAt: null,
      sharedMemoryOptedOutAt: null,
    });

    const res = await handleLiteBrainBridgeCall(makeDb({ orgId: ORG_ID }), {
      ownerUserId: "user_alice",
      agentId: AGENT_ID,
      rpcBody: { jsonrpc: "2.0", id: "1", method: "tools/call" },
    });

    expect(res).toEqual({ optedIn: false, backend: null, rpc: null });
    expect(mockRegisterExternalBrainClient).not.toHaveBeenCalled();
    expect(mockHandleBrainMcpRequest).not.toHaveBeenCalled();
  });

  it("registers a real Ed25519 principal once and routes Tier A (hivra_pg) calls through handleBrainMcpRequest", async () => {
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "hivra_pg",
      gbrainEndpoint: null,
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
    });
    mockRegisterExternalBrainClient.mockResolvedValue({
      clientId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      principalId: PRINCIPAL_ID,
      nonce: "n".repeat(32),
      expiresAt: "2026-12-01T01:00:00Z",
    });

    const res = await handleLiteBrainBridgeCall(makeDb({ orgId: ORG_ID }), {
      ownerUserId: "user_alice",
      agentId: AGENT_ID,
      rpcBody: { jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "memory_brief", arguments: {} } },
    });

    expect(res.optedIn).toBe(true);
    expect(res.backend).toBe("hivra_pg");
    expect(mockRegisterExternalBrainClient).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      ownerUserId: "user_alice",
      label: liteAgentClientLabel(AGENT_ID),
      clientKind: "custom_app",
    });

    // Verify genuine Ed25519 proof of possession was passed to registerPrincipalKey
    const regCall = mockRegisterPrincipalKey.mock.calls[0]?.[1];
    expect(
      verifyAgentKeyProof({
        publicKey: regCall.publicKey,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        nonce: "n".repeat(32),
        signature: regCall.signature,
      }),
    ).toEqual({ ok: true });

    expect(mockTransitionPrincipal).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      principalId: PRINCIPAL_ID,
      to: "joined",
      actorUserId: "user_alice",
    });
    expect(mockGrantPersonalAgentOrgWrite).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      principalId: PRINCIPAL_ID,
      actorUserId: "user_alice",
    });
    expect(mockCreatePgAdapter).toHaveBeenCalled();
  });

  it("routes Tier B (gbrain) calls through createGbrainHttpBrainAdapter when gbrain is active", async () => {
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "gbrain",
      gbrainEndpoint: "https://gbrain.internal/orgs/1",
      gbrainPoolProfile: { bearerToken: "gb_secret_token_123456" },
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
    });

    const res = await handleLiteBrainBridgeCall(
      makeDb({ orgId: ORG_ID, clientPrincipalId: PRINCIPAL_ID, principalState: "joined" }),
      {
        ownerUserId: "user_alice",
        agentId: AGENT_ID,
        rpcBody: { jsonrpc: "2.0", id: "2", method: "tools/call", params: { name: "memory_recall", arguments: { query: "roadmap" } } },
      },
    );

    expect(res.optedIn).toBe(true);
    expect(res.backend).toBe("gbrain");
    expect(mockCreateGbrainAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "https://gbrain.internal/orgs/1",
        bearerToken: "gb_secret_token_123456",
      }),
    );
    expect(mockRegisterExternalBrainClient).not.toHaveBeenCalled();
  });

  it("honors revocation and never auto-rejoins a suspended principal", async () => {
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "gbrain",
      gbrainEndpoint: "https://gbrain.internal/orgs/1",
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
    });

    const res = await handleLiteBrainBridgeCall(
      makeDb({ orgId: ORG_ID, clientPrincipalId: PRINCIPAL_ID, principalState: "suspended" }),
      {
        ownerUserId: "user_alice",
        agentId: AGENT_ID,
        rpcBody: { jsonrpc: "2.0", id: "3", method: "tools/call" },
      },
    );

    expect(res).toEqual({ optedIn: false, revoked: true, backend: "gbrain", rpc: null });
    expect(mockTransitionPrincipal).not.toHaveBeenCalled();
    expect(mockHandleBrainMcpRequest).not.toHaveBeenCalled();
  });

  it("returns optedIn=false and null backend when hivra_org_settings is paused or disabled", async () => {
    mockGetOrgBrainConfig.mockResolvedValue({
      orgId: ORG_ID,
      backend: "hivra_pg",
      gbrainEndpoint: null,
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryOptedOutAt: null,
    });

    for (const orgSettings of [
      { network_enabled: true, paused: true },
      { network_enabled: false, paused: false },
      null,
    ]) {
      const db = makeDb({ orgId: ORG_ID, orgSettings });
      expect(await resolveUserSharedMemoryBackend(db, "user_alice")).toBeNull();
      const res = await handleLiteBrainBridgeCall(db, {
        ownerUserId: "user_alice",
        agentId: AGENT_ID,
        rpcBody: { jsonrpc: "2.0", id: "4", method: "tools/call" },
      });
      expect(res).toEqual({ optedIn: false, backend: null, rpc: null });
    }
    expect(mockHandleBrainMcpRequest).not.toHaveBeenCalled();
  });
});
