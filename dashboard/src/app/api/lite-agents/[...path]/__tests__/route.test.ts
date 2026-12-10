import { GET, PATCH, POST } from "../route";

const mockAuth = jest.fn();
const mockCallLiteWorker = jest.fn();
const mockCallLiteWorkerStream = jest.fn();
const mockResolveEntitlement = jest.fn();
const mockRateLimit = jest.fn();
const mockReadOwnerByokVaultKey = jest.fn();
const mockUpsertOwnerByokVaultKey = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/flag", () => ({
  isFreeCloudAgentEnabled: () => true,
}));

jest.mock("@/lib/lite-agents/byok-providers", () => {
  const actual = jest.requireActual("@/lib/lite-agents/byok-providers");
  return {
    ...actual,
    readOwnerByokVaultKey: (...args: unknown[]) => mockReadOwnerByokVaultKey(...args),
    upsertOwnerByokVaultKey: (...args: unknown[]) => mockUpsertOwnerByokVaultKey(...args),
  };
});

jest.mock("@/lib/lite-agents/client", () => ({
  liteWorkerConfig: () => ({ url: "https://worker.example.test", secret: "s".repeat(40) }),
  callLiteWorker: (...args: unknown[]) => mockCallLiteWorker(...args),
  callLiteWorkerStream: (...args: unknown[]) => mockCallLiteWorkerStream(...args),
}));

jest.mock("@/lib/lite-agents/entitlement", () => ({
  resolveLiteAgentEntitlement: (...args: unknown[]) => mockResolveEntitlement(...args),
}));

jest.mock("@/lib/authenticated-rate-limit", () => ({
  RATE_LIMIT_PRESETS: {
    messageWrite: { limit: 60, windowMs: 60_000 },
    settingsWrite: { limit: 30, windowMs: 60_000 },
  },
  enforceAuthenticatedRouteRateLimit: (...args: unknown[]) => mockRateLimit(...args),
}));

const mockResolveUserSharedMemoryBackend = jest.fn().mockResolvedValue(null);
jest.mock("@/lib/agent-network/lite-brain-bridge", () => ({
  resolveUserSharedMemoryBackend: (...args: unknown[]) => mockResolveUserSharedMemoryBackend(...args),
}));

jest.mock("@/lib/lite-agents/compute-bridge", () => ({
  ensureLiteCloudSandbox: jest.fn(),
}));

jest.mock("@/lib/lite-agents/compute-targets", () => ({
  listLiteComputeTargets: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

jest.mock("@/lib/logger", () => ({
  log: { warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const AGENT = "00000000-0000-4000-8000-000000000001";
const WATCH = "00000000-0000-4000-8000-000000000002";

function makeReq(method: string, body?: unknown) {
  return new Request("https://hivra.test/api/lite-agents/test", {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("lite-agents proxy route tier limit enforcement", () => {
  const prevRequire = process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_test_1" });
    mockRateLimit.mockReturnValue(null);
    mockCallLiteWorker.mockResolvedValue({ status: 200, body: { ok: true } });
    process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT = "1";
  });

  afterAll(() => {
    if (prevRequire === undefined) delete process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT;
    else process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT = prevRequire;
  });

  it("strips client-supplied quota fields and injects free-tier watch limits on POST /watches", async () => {
    mockResolveEntitlement.mockResolvedValue({
      allowed: true,
      tier: "free",
      maxAgents: 1,
      dailyCronQuota: 3,
    });

    const res = await POST(
      makeReq("POST", {
        title: "Hermes",
        sourceUrl: "NousResearch/hermes-agent",
        maxActiveWatches: 999,
        minWatchIntervalMinutes: 1,
        dailyCronLimit: 999,
        maxAgents: 99,
      }),
      { params: Promise.resolve({ path: ["agents", AGENT, "watches"] }) },
    );

    expect(res.status).toBe(200);
    const forwardedBody = mockCallLiteWorker.mock.calls[0][4];
    expect(forwardedBody).toEqual({
      title: "Hermes",
      sourceUrl: "NousResearch/hermes-agent",
      maxActiveWatches: 1,
      minWatchIntervalMinutes: 1440,
    });
  });

  it("injects server-side dailyCronLimit on watch checks and strips spoofed limits on PATCH", async () => {
    mockResolveEntitlement.mockResolvedValue({
      allowed: true,
      tier: "paid",
      maxAgents: 5,
      dailyCronQuota: 20,
    });

    await POST(
      makeReq("POST", { dailyCronLimit: 9999 }),
      { params: Promise.resolve({ path: ["agents", AGENT, "watches", WATCH, "check"] }) },
    );
    expect(mockCallLiteWorker.mock.calls[0][4]).toEqual({ dailyCronLimit: 20 });

    await PATCH(
      makeReq("PATCH", { enabled: true, maxActiveWatches: 100, minWatchIntervalMinutes: 5 }),
      { params: Promise.resolve({ path: ["agents", AGENT, "watches", WATCH] }) },
    );
    expect(mockCallLiteWorker.mock.calls[1][4]).toEqual({
      enabled: true,
      maxActiveWatches: 10,
      minWatchIntervalMinutes: 60,
    });
  });

  it("enriches GET /watches with tier limits", async () => {
    mockResolveEntitlement.mockResolvedValue({
      allowed: true,
      tier: "builder",
      maxAgents: 5,
      dailyCronQuota: 20,
    });
    mockCallLiteWorker.mockResolvedValue({
      status: 200,
      body: { watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } },
    });

    const res = await GET(makeReq("GET"), {
      params: Promise.resolve({ path: ["agents", AGENT, "watches"] }),
    });
    const json = await res.json();
    expect(json.limits).toEqual({ maxActive: 10, minIntervalMinutes: 60 });
  });
  it("resolves saved Vault key server-side on PATCH /agents/:id without browser handling the secret", async () => {
    mockResolveEntitlement.mockResolvedValue({ allowed: true, tier: "free", maxAgents: 1, dailyCronQuota: 3 });
    mockReadOwnerByokVaultKey.mockResolvedValue({
      ok: true,
      key: {
        id: "00000000-0000-4000-8000-000000000088",
        providerId: "anthropic",
        headerValue: "sk-ant-api03-vaultsecret9911",
        keyPreview: "sk-ant-...9911",
      },
    });

    const res = await PATCH(
      makeReq("PATCH", {
        ownKey: {
          vaultKeyId: "00000000-0000-4000-8000-000000000088",
          model: "claude-opus-4-7",
        },
      }),
      { params: Promise.resolve({ path: ["agents", AGENT] }) },
    );

    expect(res.status).toBe(200);
    expect(mockReadOwnerByokVaultKey).toHaveBeenCalledWith("user_test_1", "00000000-0000-4000-8000-000000000088");
    expect(mockCallLiteWorker.mock.calls[0][4]).toEqual({
      ownKey: {
        vaultKeyId: "00000000-0000-4000-8000-000000000088",
        providerId: "anthropic",
        wire: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-api03-vaultsecret9911",
        model: "claude-opus-4-7",
      },
    });
  });

  it("syncs pasted key to Hivra Vault when saveToVault is true and rejects Claude OAuth tokens", async () => {
    mockResolveEntitlement.mockResolvedValue({ allowed: true, tier: "free", maxAgents: 1, dailyCronQuota: 3 });

    const oauthRes = await PATCH(
      makeReq("PATCH", {
        ownKey: {
          providerId: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-ant-oat01-consumer-token",
          saveToVault: true,
        },
      }),
      { params: Promise.resolve({ path: ["agents", AGENT] }) },
    );
    expect(oauthRes.status).toBe(400);
    expect(mockCallLiteWorker).not.toHaveBeenCalled();

    mockUpsertOwnerByokVaultKey.mockResolvedValue({
      ok: true,
      vaultKeyId: "00000000-0000-4000-8000-000000000077",
      keyPreview: "sk-ant-...4455",
    });

    const okRes = await PATCH(
      makeReq("PATCH", {
        ownKey: {
          providerId: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-ant-api03-freshkey4455",
          saveToVault: true,
        },
      }),
      { params: Promise.resolve({ path: ["agents", AGENT] }) },
    );
    expect(okRes.status).toBe(200);
    expect(mockUpsertOwnerByokVaultKey).toHaveBeenCalledWith(
      "user_test_1",
      "anthropic",
      "sk-ant-api03-freshkey4455",
    );
    const forwarded = mockCallLiteWorker.mock.calls[0][4];
    expect(forwarded.ownKey.saveToVault).toBeUndefined();
    expect(forwarded.ownKey.vaultKeyId).toBe("00000000-0000-4000-8000-000000000077");
  });

  it("pipes Worker text/event-stream directly through on streaming /messages requests", async () => {
    mockAuth.mockResolvedValue({ userId: "user_test_1" });
    mockRateLimit.mockReturnValue(null);
    mockResolveEntitlement.mockResolvedValue({ allowed: true, tier: "free", maxAgents: 1, dailyCronQuota: 3 });

    const encoder = new TextEncoder();
    const workerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: delta\ndata: {"delta":"Hi!"}\n\n'));
        controller.enqueue(encoder.encode('event: done\ndata: {"reply":{"id":1,"role":"assistant","content":"Hi!","bubbles":["Hi!"]}}\n\n'));
        controller.close();
      },
    });
    mockCallLiteWorkerStream.mockResolvedValue(
      new Response(workerStream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      }),
    );

    const req = new Request("https://canary.hermesos.cloud/api/lite-agents/agents/a1/sessions/s1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ content: "Hello", stream: true }),
    });
    const res = await POST(req, { params: Promise.resolve({ path: ["agents", AGENT, "sessions", "s1", "messages"] }) });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const body = await res.text();
    expect(body).toContain('event: delta\ndata: {"delta":"Hi!"}');
    expect(mockCallLiteWorker).not.toHaveBeenCalled();
  });

  it("clears stale sharedMemoryConnected and sharedMemoryBackend on GET /agents/:id when shared memory is paused or off", async () => {
    mockResolveEntitlement.mockResolvedValue({ allowed: true, tier: "free", maxAgents: 1, dailyCronQuota: 3 });
    mockResolveUserSharedMemoryBackend.mockResolvedValue(null);
    mockCallLiteWorker.mockResolvedValue({
      status: 200,
      body: {
        agent: {
          id: AGENT,
          name: "Pip",
          sharedMemoryConnected: true,
          sharedMemoryBackend: "hivra_pg",
        },
      },
    });

    const res = await GET(makeReq("GET"), {
      params: Promise.resolve({ path: ["agents", AGENT] }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.agent.sharedMemoryConnected).toBe(false);
    expect(json.agent.sharedMemoryBackend).toBeNull();
  });
});
