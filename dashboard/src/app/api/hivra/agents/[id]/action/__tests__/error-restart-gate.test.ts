/** @jest-environment node */
import { NextRequest } from "next/server";
import { POST } from "../route";

const mockAuth = jest.fn();
const mockRpc = jest.fn();
const mockRun = jest.fn();
const mockReadiness = jest.fn();
const mockRateLimit = jest.fn();
const mockRevoke = jest.fn();
const mockLogEvent = jest.fn();
const mockValidateResources = jest.fn();
const mockCheckWakeCapacity = jest.fn();
let mockRow: Record<string, unknown>;

jest.mock("@clerk/nextjs/server", () => ({ auth: () => mockAuth() }));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      single: jest.fn(async () => ({ data: mockRow, error: null })),
      maybeSingle: jest.fn(async () => ({ data: { priority: 0 }, error: null })),
    }),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  resolveProxmoxTargetConfiguration: () => ({
    env: { PROXMOX_PRIVATE_SUBNET_PREFIX: "10.250.21", PROXMOX_VMID_START: "1090", PROXMOX_IP_LAST_OCTET_START: "90" },
  }),
  runProxmoxHostScript: (...args: unknown[]) => mockRun(...args),
  buildAgentContainerCgroupScript: () => "",
}));
jest.mock("@/lib/infrastructure/proxmox-execution-context", () => {
  class ProxmoxExecutionContextError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  }
  return { ProxmoxExecutionContextError, resolveSelfManagedProxmoxExecutionContext: jest.fn() };
});
jest.mock("@/lib/hivra/managed-provisioner-readiness", () => ({
  checkManagedHivraHostReadiness: (...args: unknown[]) => mockReadiness(...args),
}));
jest.mock("@/lib/hivra/agent-events", () => ({ logHivraAgentEvent: (...args: unknown[]) => mockLogEvent(...args) }));
jest.mock("@/lib/proxmox/wake-admission", () => ({
  checkHostWakeCapacity: (...args: unknown[]) => mockCheckWakeCapacity(...args),
}));
jest.mock("@/lib/hivra/resource-gate", () => ({
  validateAgentResources: (...args: unknown[]) => mockValidateResources(...args),
}));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/remote-computers/session-broker", () => ({
  revokeRemoteDesktopCapability: (...args: unknown[]) => mockRevoke(...args),
}));
jest.mock("@/lib/hivra/provider-agent-power", () => ({ advanceProviderAgentPower: jest.fn() }));
jest.mock("@/lib/hivra/provider-agent-power-store", () => ({
  claimProviderAgentPowerOperation: jest.fn(async () => true),
}));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: (...args: unknown[]) => mockRateLimit(...args),
}));
jest.mock("@/lib/hivra/prepared-canary-computers", () => ({
  ...jest.requireActual("@/lib/hivra/prepared-canary-computers"),
  matchPreparedCanaryComputer: jest.fn(() => null),
}));

const baseAgent = {
  id: "agent-1",
  user_id: "owner",
  name: "Hermes",
  type: "hermes",
  computer_profile: "ubuntu-desktop",
  status: "error",
  desired_state: "running",
  cpu: 2,
  ram: 4,
  cpu_max: 2,
  ram_max: 4,
  vmid: 1113,
  ip: "10.250.21.63",
  proxmox_host: "fixturenode11",
  deployment_mode: "hivra-managed",
  computer_substrate: "proxmox-kvm",
  managed_provisioner_channel: "default",
  infrastructure_binding_token_hash: "b".repeat(64),
  infrastructure_binding_token_enforced: true,
  operation_id: null,
  operation_kind: null,
  chat_url: "https://box-agent-1.example.test",
  api_token: "fixture-bearer",
  provisioned_at: "2026-11-20T00:00:00Z",
};

function send(action: "restart" | "force_restart") {
  return POST(
    new NextRequest("https://hivra.cloud/api/hivra/agents/agent-1/action", {
      method: "POST",
      headers: {
        Host: "hivra.cloud",
        Origin: "https://hivra.cloud",
        "Sec-Fetch-Site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ action }),
    }),
    { params: Promise.resolve({ id: "agent-1" }) },
  );
}

describe("restart and force_restart admission invariants", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRow = { ...baseAgent };
    mockAuth.mockResolvedValue({ userId: "owner" });
    mockRateLimit.mockReturnValue(null);
    mockReadiness.mockResolvedValue({ ok: true });
    mockRevoke.mockResolvedValue({ ok: true, revoked: true });
    mockValidateResources.mockResolvedValue({ ok: true });
    mockCheckWakeCapacity.mockResolvedValue({ ok: true, freeMb: 32_768 });
    mockRpc.mockResolvedValue({ data: true, error: null });
    mockRun.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_FORCE_STOPPED vmid=1113\n",
      stderr: "",
    });
  });

  it.each(["restart", "force_restart"] as const)(
    "%s blocks restarting an errored agent when plan agent slots are full",
    async (action) => {
      mockValidateResources.mockResolvedValueOnce({
        ok: false,
        status: 403,
        message: "Agent slot limit reached",
      });

      const res = await send(action);
      expect(res.status).toBe(403);
      expect(mockValidateResources).toHaveBeenCalledTimes(1);
      expect(mockRpc).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    },
  );

  it.each(["restart", "force_restart"] as const)(
    "%s blocks restarting an errored agent that never finished provisioning",
    async (action) => {
      mockRow = { ...baseAgent, provisioned_at: null, ip: null };

      const res = await send(action);
      expect(res.status).toBe(409);
      expect(mockRpc).not.toHaveBeenCalled();
    },
  );

  it.each(["restart", "force_restart"] as const)(
    "%s enforces host wake capacity when agent is stopped or errored",
    async (action) => {
      mockRow = { ...baseAgent, status: "stopped" };
      mockCheckWakeCapacity.mockResolvedValueOnce({ ok: false, freeMb: 256 });

      const res = await send(action);
      expect(res.status).toBe(503);
      expect(mockCheckWakeCapacity).toHaveBeenCalledTimes(1);
      expect(mockRpc).not.toHaveBeenCalled();
    },
  );

  it("does not falsely block restarting an already-running agent on host free RAM", async () => {
    mockRow = { ...baseAgent, status: "running" };
    mockCheckWakeCapacity.mockResolvedValueOnce({ ok: false, freeMb: 256 });

    const res = await send("restart");
    expect(res.status).toBe(200);
    expect(mockCheckWakeCapacity).not.toHaveBeenCalled();
    expect(mockRpc).toHaveBeenCalled();
  });
});
