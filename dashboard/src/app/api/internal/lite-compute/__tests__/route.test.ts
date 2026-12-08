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
const mockFindAllowance = jest.fn();
const mockLoadRequestForAgent = jest.fn();
const mockTransition = jest.fn();
const mockHostRelayStatus = jest.fn();
const mockMintBridgeTicket = jest.fn();
const mockExecViaRelay = jest.fn();
const mockDecryptSecret = jest.fn();
const mockExecuteGvisor = jest.fn();
const mockMutateGvisor = jest.fn();
const mockReserveManagedGvisor = jest.fn();
const mockCheckManagedGvisorAuthority = jest.fn();
const mockLoadOwnedRow = jest.fn();
const mockRunLinkedCommand = jest.fn();
const mockWakeAgentForUserAction = jest.fn();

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
  findAllowance: (...args: unknown[]) => mockFindAllowance(...args),
  loadRequestForAgent: (...args: unknown[]) => mockLoadRequestForAgent(...args),
  transition: (...args: unknown[]) => mockTransition(...args),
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
  mutateGvisorComputer: (...args: unknown[]) => mockMutateGvisor(...args),
  reserveAndDispatchManagedGvisor: (...args: unknown[]) => mockReserveManagedGvisor(...args),
  GvisorComputerError: class GvisorComputerError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
}));

jest.mock("@/lib/hivra/managed-gvisor-authority", () => ({
  checkManagedGvisorLaunchAuthority: (...args: unknown[]) => mockCheckManagedGvisorAuthority(...args),
}));

jest.mock("@/lib/agent-links/store", () => ({
  loadOwnedRow: (...args: unknown[]) => mockLoadOwnedRow(...args),
}));

jest.mock("@/lib/agent-links/exec", () => ({
  runLinkedCommand: (...args: unknown[]) => mockRunLinkedCommand(...args),
  execRefusalCopy: (reason: string) => `Refused: ${reason}`,
}));

jest.mock("@/lib/hivra/sleep-aware", () => ({
  wakeAgentForUserAction: (...args: unknown[]) => mockWakeAgentForUserAction(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          neq: () => ({
            order: () => ({
              limit: async () => ({
                data: [
                  {
                    id: "22222222-2222-4222-8222-222222222222",
                    name: "Dev Sandbox",
                    type: "linux-terminal",
                    status: "running",
                    computer_profile: "linux-terminal",
                    computer_substrate: "gvisor",
                    infrastructure_binding_token_enforced: null,
                  },
                  {
                    id: "44444444-4444-4444-8444-444444444444",
                    name: "Cloud Linux Box",
                    type: "linux-desktop",
                    status: "running",
                    computer_profile: "ubuntu-server",
                    computer_substrate: "proxmox-kvm",
                    infrastructure_binding_token_enforced: true,
                  },
                  {
                    id: "55555555-5555-4555-8555-555555555555",
                    name: "openbot",
                    type: "github-app",
                    status: "running",
                    computer_profile: null,
                    computer_substrate: "proxmox-kvm",
                    infrastructure_binding_token_enforced: true,
                  },
                ],
                error: null,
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
const CLOUD_VM_ID = "44444444-4444-4444-8444-444444444444";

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
    mockResolvePerks.mockResolvedValue({ paidPlan: "command" });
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

  it("lists connected home computers, gVisor sandboxes, and eligible cloud computers", async () => {
    const res = await POST(signedReq({ action: "list_targets" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.canUseHomeComputer).toBe(true);
    expect(json.canUseCloudSandbox).toBe(true);
    expect(json.targets).toEqual([
      { id: COMPUTER_ID, kind: "home_computer", name: "Ash's Mac", label: "Home computer", online: true, status: "online" },
      { id: SANDBOX_ID, kind: "gvisor_sandbox", name: "Dev Sandbox", label: "gVisor sandbox", online: true, status: "running" },
      { id: CLOUD_VM_ID, kind: "cloud_computer", name: "Cloud Linux Box", label: "Linux computer", online: true, status: "running" },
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

  it("executes bounded commands on a Hivra Cloud Linux computer via runLinkedCommand", async () => {
    mockLoadOwnedRow.mockResolvedValue({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      status: "running",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    mockRunLinkedCommand.mockResolvedValue({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("Linux cloud-box 6.8.0\n", "utf8"),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 120,
    });

    const res = await POST(
      signedReq({ action: "exec_cloud_computer", computerId: CLOUD_VM_ID, argv: ["uname", "-a"] }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      ok: true,
      kind: "cloud_computer",
      stdout: "Linux cloud-box 6.8.0\n",
      exitCode: 0,
      durationMs: 120,
    });
    expect(mockRunLinkedCommand).toHaveBeenCalledWith(
      "user_alice",
      expect.objectContaining({ id: CLOUD_VM_ID }),
      { command: "'uname' '-a'", timeoutSeconds: 45 },
    );
  });

  it("maps cloud computer refusals and missing computers to clean HTTP errors", async () => {
    mockLoadOwnedRow.mockResolvedValueOnce(null);
    const missing = await POST(
      signedReq({ action: "exec_cloud_computer", computerId: CLOUD_VM_ID, argv: ["uname"] }),
    );
    expect(missing.status).toBe(404);

    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      status: "stopped",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    mockRunLinkedCommand.mockResolvedValueOnce({ status: "refused", reason: "computer_not_running" });
    const stopped = await POST(
      signedReq({ action: "exec_cloud_computer", computerId: CLOUD_VM_ID, argv: ["uname"] }),
    );
    expect(stopped.status).toBe(409);
    expect(await stopped.json()).toMatchObject({ ok: false, error: "Refused: computer_not_running" });
  });

  it("refuses home_computer exec without server-side approval/allowance or Builder+ entitlement", async () => {
    mockFindAllowance.mockResolvedValueOnce(null);
    const noApproval = await POST(
      signedReq({ action: "exec_home", computerId: COMPUTER_ID, argv: ["ls"], ownerApproved: false }),
    );
    expect(noApproval.status).toBe(403);
    expect(mockExecViaRelay).not.toHaveBeenCalled();

    // Even with untrusted ownerApproved: true, missing server-side allowance/approvalId must fail closed.
    mockFindAllowance.mockResolvedValueOnce(null);
    const forgedFlag = await POST(
      signedReq({ action: "exec_home", computerId: COMPUTER_ID, argv: ["ls"], ownerApproved: true }),
    );
    expect(forgedFlag.status).toBe(403);
    expect(mockExecViaRelay).not.toHaveBeenCalled();

    mockResolveHostRelay.mockResolvedValueOnce({ allowed: false });
    const noTier = await POST(
      signedReq({ action: "exec_home", computerId: COMPUTER_ID, argv: ["ls"], ownerApproved: true }),
    );
    expect(noTier.status).toBe(403);
    expect(mockExecViaRelay).not.toHaveBeenCalled();
  });

  it("mints a single-use ticket and runs on home computer via host relay when server-side allowance is active", async () => {
    mockFindAllowance.mockResolvedValueOnce({
      id: "allow-1",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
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
        cwd: "/workspace/Projects",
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
      expect.objectContaining({ argv: ["ls"], cwd: "/workspace/Projects" }),
    );
  });

  it("returns an already-running cloud sandbox immediately on ensure_sandbox", async () => {
    const res = await POST(signedReq({ action: "ensure_sandbox", agentName: "Pip" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      ok: true,
      status: "ready",
      created: false,
      target: { id: SANDBOX_ID, kind: "gvisor_sandbox", online: true },
    });
    expect(mockReserveManagedGvisor).not.toHaveBeenCalled();
  });

  it("wakes a running/napping cloud computer, rejects non-computers, and returns computer_stopped guidance for powered-off ones", async () => {
    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      name: "Ubuntu Desktop",
      status: "running",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    mockWakeAgentForUserAction.mockResolvedValueOnce({ ok: true, woke: true, cold: false });
    const woke = await POST(signedReq({ action: "start_cloud_computer", computerId: CLOUD_VM_ID }));
    expect(woke.status).toBe(200);
    expect(await woke.json()).toMatchObject({
      ok: true,
      status: "ready",
      target: { id: CLOUD_VM_ID, kind: "cloud_computer", online: true },
    });
    expect(mockWakeAgentForUserAction).toHaveBeenCalledWith(CLOUD_VM_ID, { waitMs: 25_000 });

    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      name: "openbot",
      type: "github-app",
      status: "running",
      computer_profile: null,
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    const nonComputer = await POST(signedReq({ action: "start_cloud_computer", computerId: CLOUD_VM_ID }));
    expect(nonComputer.status).toBe(400);

    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      name: "Ubuntu Desktop",
      status: "stopped",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    const stopped = await POST(signedReq({ action: "start_cloud_computer", computerId: CLOUD_VM_ID }));
    expect(stopped.status).toBe(409);
    expect(await stopped.json()).toMatchObject({
      ok: false,
      code: "computer_stopped",
      manageUrl: "/dashboard/computers",
    });
  });

  it("starts and polls detached background jobs on cloud computers and rejects invalid job IDs", async () => {
    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      status: "running",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    mockRunLinkedCommand.mockResolvedValueOnce({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("HIVRA_DETACHED_PID=4217\n"),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 18,
    });
    const started = await POST(
      signedReq({
        action: "start_detached_job",
        targetKind: "cloud_computer",
        targetId: CLOUD_VM_ID,
        argv: ["npm", "test"],
        workdir: "/workspace/app",
      }),
    );
    expect(started.status).toBe(200);
    const startJson = await started.json();
    expect(startJson).toMatchObject({
      ok: true,
      targetKind: "cloud_computer",
      targetId: CLOUD_VM_ID,
      pid: 4217,
      status: "running",
    });
    expect(startJson.jobId).toMatch(/^job-[0-9a-f]{16}$/);

    const badPoll = await POST(
      signedReq({
        action: "poll_detached_job",
        targetKind: "cloud_computer",
        targetId: CLOUD_VM_ID,
        jobId: "../etc/passwd",
      }),
    );
    expect(badPoll.status).toBe(400);

    mockLoadOwnedRow.mockResolvedValueOnce({
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      status: "running",
      computer_profile: "ubuntu-server",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    });
    mockRunLinkedCommand.mockResolvedValueOnce({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("HIVRA_JOB_STATE=finished\nHIVRA_JOB_EXIT=0\n---HIVRA_JOB_LOG---\nAll 12 tests passed.\n"),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 14,
    });
    const polled = await POST(
      signedReq({
        action: "poll_detached_job",
        targetKind: "cloud_computer",
        targetId: CLOUD_VM_ID,
        jobId: startJson.jobId,
      }),
    );
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({
      ok: true,
      jobId: startJson.jobId,
      state: "finished",
      exitCode: 0,
      output: "All 12 tests passed.\n",
    });
  });

  it("supports computer_see and computer_action on cloud computers and gates home computers behind ownerApproved", async () => {
    const fakeJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    const cloudRow = {
      id: CLOUD_VM_ID,
      user_id: "user_alice",
      status: "running",
      computer_profile: "ubuntu-desktop",
      computer_substrate: "proxmox-kvm",
      infrastructure_binding_token_enforced: true,
    };

    mockLoadOwnedRow.mockResolvedValueOnce(cloudRow);
    mockRunLinkedCommand.mockResolvedValueOnce({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from(
        `HIVRA_CUA_JSON ${JSON.stringify({
          ok: true,
          imageDataUrl: fakeJpeg,
          screenWidth: 1920,
          screenHeight: 1080,
          imageWidth: 1280,
          imageHeight: 720,
          display: "x11::0",
          activeWindow: "Google Chrome",
          bytes: 120,
        })}\n`,
      ),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 42,
    });

    const seeRes = await POST(
      signedReq({
        action: "computer_see",
        targetKind: "cloud_computer",
        targetId: CLOUD_VM_ID,
      }),
    );
    expect(seeRes.status).toBe(200);
    expect(await seeRes.json()).toMatchObject({
      ok: true,
      kind: "cloud_computer",
      imageDataUrl: fakeJpeg,
      screenWidth: 1920,
      screenHeight: 1080,
      imageWidth: 1280,
      imageHeight: 720,
      activeWindow: "Google Chrome",
    });

    mockLoadOwnedRow.mockResolvedValueOnce(cloudRow);
    mockRunLinkedCommand.mockResolvedValueOnce({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from(
        `HIVRA_CUA_JSON ${JSON.stringify({
          ok: true,
          action: "key",
          completedSteps: 3,
          display: "x11::0",
          mappedX: 960,
          mappedY: 540,
          screenshot: {
            imageDataUrl: fakeJpeg,
            screenWidth: 1920,
            screenHeight: 1080,
            imageWidth: 1280,
            imageHeight: 720,
            display: "x11::0",
            frameHash: "a1b2c3d4e5f60718",
            bytes: 120,
          },
        })}\n`,
      ),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 28,
    });

    const actRes = await POST(
      signedReq({
        action: "computer_action",
        targetKind: "cloud_computer",
        targetId: CLOUD_VM_ID,
        steps: [
          { type: "click", x: 640, y: 360 },
          { type: "type", text: "hivra.cloud" },
          { type: "key", keys: "Return" },
        ],
        imageWidth: 1280,
        imageHeight: 720,
      }),
    );
    expect(actRes.status).toBe(200);
    expect(mockRunLinkedCommand).toHaveBeenCalledTimes(2);
    expect(await actRes.json()).toMatchObject({
      ok: true,
      kind: "cloud_computer",
      action: "key",
      completedSteps: 3,
      mappedX: 960,
      mappedY: 540,
      screenshot: {
        imageDataUrl: fakeJpeg,
        imageWidth: 1280,
        imageHeight: 720,
        frameHash: "a1b2c3d4e5f60718",
      },
    });

    const unapprovedHome = await POST(
      signedReq({
        action: "computer_see",
        targetKind: "home_computer",
        targetId: COMPUTER_ID,
      }),
    );
    expect(unapprovedHome.status).toBe(403);
    expect(await unapprovedHome.json()).toEqual({ ok: false, status: 403, error: "owner_approval_required" });

    mockIsLocalBridgeEnabled.mockReturnValue(true);
    mockResolveHostRelay.mockResolvedValue({ allowed: true });
    mockLoadComputer.mockResolvedValueOnce({
      id: COMPUTER_ID,
      revoked_at: null,
      bridge_key_encrypted: "enc",
    });
    mockFindAllowance.mockResolvedValueOnce({
      id: "allow-cua-1",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    mockDecryptSecret.mockReturnValueOnce("a".repeat(64));
    mockMintBridgeTicket.mockReturnValueOnce("ticket-cua");
    mockExecViaRelay.mockResolvedValueOnce({
      ok: true,
      exitCode: 0,
      stdout: `HIVRA_CUA_JSON ${JSON.stringify({
        ok: true,
        imageDataUrl: fakeJpeg,
        screenWidth: 1440,
        screenHeight: 900,
        imageWidth: 1280,
        imageHeight: 800,
        display: "macos:macos",
        bytes: 120,
      })}\n`,
      stderr: "",
      truncated: false,
    });

    const approvedHome = await POST(
      signedReq({
        action: "computer_see",
        targetKind: "home_computer",
        targetId: COMPUTER_ID,
        ownerApproved: true,
      }),
    );
    expect(approvedHome.status).toBe(200);
    expect(mockMintBridgeTicket).toHaveBeenCalledWith(
      "a".repeat(64),
      expect.objectContaining({ maxOutputBytes: 240_000 }),
    );
  });
});
