import { GET, PATCH, POST } from "../route";

const mockAuth = jest.fn();
const mockCallLiteWorker = jest.fn();
const mockResolveEntitlement = jest.fn();
const mockRateLimit = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/flag", () => ({
  isFreeCloudAgentEnabled: () => true,
}));

jest.mock("@/lib/lite-agents/client", () => ({
  liteWorkerConfig: () => ({ url: "https://worker.example.test", secret: "s".repeat(40) }),
  callLiteWorker: (...args: unknown[]) => mockCallLiteWorker(...args),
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

jest.mock("@/lib/agent-network/lite-brain-bridge", () => ({
  resolveUserSharedMemoryBackend: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/lite-agents/compute-bridge", () => ({
  ensureLiteCloudSandbox: jest.fn(),
}));

jest.mock("@/lib/lite-agents/compute-targets", () => ({
  listLiteComputeTargets: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: null,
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
});
