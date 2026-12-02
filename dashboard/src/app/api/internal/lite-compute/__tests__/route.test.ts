import {
  LITE_COMPUTE_CALLBACK_PATH,
  LITE_COMPUTE_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockResolvePerks = jest.fn();
const mockResolveHostRelay = jest.fn();
const mockIsLocalBridgeEnabled = jest.fn();
const mockLoadComputers = jest.fn();
const mockLoadComputer = jest.fn();
const mockHostRelayStatus = jest.fn();
const mockMintBridgeTicket = jest.fn();
const mockExecViaRelay = jest.fn();
const mockDecryptSecret = jest.fn();
const mockExecuteGvisor = jest.fn();

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/canary-qa", () => ({
  readCanaryLiteQaConfig: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/billing/holder-perks", () => ({
  resolveHolderPerks: (...args: unknown[]) => mockResolvePerks(...args),
}));

jest.mock("@/lib/infrastructure/host-relay-entitlement", () => ({
  resolveHostRelayEntitlement: (...args: unknown[]) => mockResolveHostRelay(...args),
}));

jest.mock("@/lib/local-bridge/flag", () => ({
  isLocalBridgeEnabled: () => mockIsLocalBridgeEnabled(),
}));

jest.mock("@/lib/local-bridge/store", () => ({
  loadComputers: (...args: unknown[]) => mockLoadComputers(...args),
  loadComputer: (...args: unknown[]) => mockLoadComputer(...args),
}));

jest.mock("@/lib/infrastructure/host-relay", () => ({
  hostRelayStatus: (...args: unknown[]) => mockHostRelayStatus(...args),
  mintBridgeTicket: (...args: unknown[]) => mockMintBridgeTicket(...args),
  execViaRelay: (...args: unknown[]) => mockExecViaRelay(...args),
  HostRelayError: class HostRelayError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
}));

jest.mock("@/lib/crypto", () => ({
  decryptSecret: (...args: unknown[]) => mockDecryptSecret(...args),
}));

jest.mock("@/lib/hivra/gvisor-computer-service", () => ({
  executeGvisorComputerCommand: (...args: unknown[]) => mockExecuteGvisor(...args),
  GvisorComputerError: class GvisorComputerError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            neq: () => ({
              order: () => ({
                limit: async () => ({
                  data: [
                    {
                      id: "22222222-2222-4222-8222-222222222222",
                      name: "Dev Sandbox",
                      status: "running",
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    }),
  },
}));

import { POST } from "../route";

const SECRET = "s".repeat(64);
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const SANDBOX_ID = "22222222-2222-4222-8222-222222222222";
const COMPUTER_ID = "33333333-3333-4333-8333-333333333333";

function signedReq(payload: Record<string, unknown>, secret = SECRET) {
  const body = JSON.stringify(payload);
  const headers = liteSignatureHeaders(
    secret,
    "POST",
    LITE_COMPUTE_CALLBACK_PATH,
    "user_alice",
    body,
    Date.now(),
    LITE_COMPUTE_SIGNATURE_VERSION,
  );
  return new Request("https://canary.hermesos.cloud/api/internal/lite-compute", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hivra-agent": AGENT_ID, ...headers },
    body,
  });
}

describe("POST /api/internal/lite-compute", () => {
  const prevUrl = process.env.HIVRA_LITE_AGENT_URL;
  const prevSecret = process.env.HIVRA_LITE_AGENT_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.hivra.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
    mockIsLocalBridgeEnabled.mockReturnValue(true);
    mockResolvePerks.mockResolvedValue({ paidPlan: true, vmTier: null });
    mockResolveHostRelay.mockResolvedValue({ allowed: true });
    mockLoadComputers.mockResolvedValue([
      { id: COMPUTER_ID, label: "Ash's Mac", revoked_at: null, bridge_key_encrypted: "enc" },
    ]);
    mockLoadComputer.mockResolvedValue({
      id: COMPUTER_ID,
      label: "Ash's Mac",
      revoked_at: null,
      bridge_key_encrypted: "enc",
    });
    mockHostRelayStatus.mockResolvedValue({ online: true });
    mockDecryptSecret.mockReturnValue("a".repeat(64));
    mockMintBridgeTicket.mockReturnValue("ticket-123");
  });

  afterAll(() => {
    if (prevUrl === undefined) delete process.env.HIVRA_LITE_AGENT_URL;
    else process.env.HIVRA_LITE_AGENT_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.HIVRA_LITE_AGENT_SECRET;
    else process.env.HIVRA_LITE_AGENT_SECRET = prevSecret;
  });

  it("fails closed with 404 on unsigned or wrongly signed requests", async () => {
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-compute", {
      method: "POST",
      body: JSON.stringify({ action: "list_targets" }),
    });
    expect((await POST(unsigned)).status).toBe(404);
    expect((await POST(signedReq({ action: "list_targets" }, "x".repeat(64)))).status).toBe(404);
  });

  it("lists both connected home computers and gVisor sandboxes", async () => {
    const res = await POST(signedReq({ action: "list_targets" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.canUseHomeComputer).toBe(true);
    expect(json.canUseCloudSandbox).toBe(true);
    expect(json.targets).toEqual([
      { id: COMPUTER_ID, kind: "home_computer", name: "Ash's Mac", online: true, status: "online" },
      { id: SANDBOX_ID, kind: "gvisor_sandbox", name: "Dev Sandbox", online: true, status: "running" },
    ]);
  });

  it("executes bounded commands on a gVisor sandbox via executeGvisorComputerCommand", async () => {
    mockExecuteGvisor.mockResolvedValue({ stdout: "hello sandbox\n", stderr: "", exitCode: 0, truncated: false });

    const res = await POST(
      signedReq({ action: "exec_sandbox", sandboxId: SANDBOX_ID, argv: ["echo", "hello sandbox"] }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, kind: "gvisor_sandbox", stdout: "hello sandbox\n", exitCode: 0 });
    expect(mockExecuteGvisor).toHaveBeenCalledWith("user_alice", SANDBOX_ID, ["echo", "hello sandbox"]);
  });

  it("refuses home_computer exec without ownerApproved=true or Builder+ entitlement", async () => {
    const noApproval = await POST(
      signedReq({ action: "exec_home", computerId: COMPUTER_ID, argv: ["ls"], ownerApproved: false }),
    );
    expect(noApproval.status).toBe(403);
    expect(mockExecViaRelay).not.toHaveBeenCalled();

    mockResolveHostRelay.mockResolvedValueOnce({ allowed: false });
    const noTier = await POST(
      signedReq({ action: "exec_home", computerId: COMPUTER_ID, argv: ["ls"], ownerApproved: true }),
    );
    expect(noTier.status).toBe(403);
    expect(mockExecViaRelay).not.toHaveBeenCalled();
  });

  it("mints a single-use ticket and runs on home computer via host relay when ownerApproved=true", async () => {
    mockExecViaRelay.mockResolvedValue({
      ok: true,
      stdout: "README.md\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
      durationMs: 42,
    });

    const res = await POST(
      signedReq({
        action: "exec_home",
        computerId: COMPUTER_ID,
        argv: ["ls"],
        cwd: "/Users/ash/Projects",
        ownerApproved: true,
      }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, kind: "home_computer", stdout: "README.md\n", exitCode: 0 });
    expect(mockMintBridgeTicket).toHaveBeenCalled();
    expect(mockExecViaRelay).toHaveBeenCalledWith(
      COMPUTER_ID,
      "ticket-123",
      expect.objectContaining({ argv: ["ls"], cwd: "/Users/ash/Projects" }),
    );
  });
});
