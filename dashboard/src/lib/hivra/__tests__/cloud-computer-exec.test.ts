/** @jest-environment node */

const mockFrom = jest.fn();
const mockRpc = jest.fn();
const mockExecuteGvisor = jest.fn();
const mockWakeForUserAction = jest.fn();
const mockResolveExecCtx = jest.fn();
const mockRunProxmoxStdin = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));

jest.mock("@/lib/hivra/gvisor-computer-service", () => {
  class MockGvisorError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    GvisorComputerError: MockGvisorError,
    executeGvisorComputerCommand: (...args: unknown[]) => mockExecuteGvisor(...args),
  };
});

jest.mock("@/lib/hivra/sleep-aware", () => ({
  wakeForUserAction: (...args: unknown[]) => mockWakeForUserAction(...args),
  wakeAgentForUserAction: (...args: unknown[]) => mockWakeForUserAction(...args),
}));

jest.mock("@/lib/hivra/agent-execution-context", () => ({
  resolveHivraAgentExecutionContext: (...args: unknown[]) => mockResolveExecCtx(...args),
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScriptWithStdin: (...args: unknown[]) => mockRunProxmoxStdin(...args),
}));

import {
  CloudComputerExecError,
  executeCloudComputerCommand,
  supportsCloudComputerExecRow,
} from "../cloud-computer-exec";
import { resetAgentLastActivityThrottleForTests } from "../agent-last-activity";

function makeMaybeSingleChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ["select", "eq", "neq"]) chain[m] = jest.fn(() => chain);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  return chain;
}

describe("cloud-computer-exec", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("identifies proxmox-kvm and gvisor exec capability cleanly", () => {
    expect(supportsCloudComputerExecRow({ computer_substrate: "gvisor", gvisor_sandbox_id: "sbx-1" })).toBe(true);
    expect(
      supportsCloudComputerExecRow({
        computer_substrate: "proxmox-kvm",
        vmid: 412,
        infrastructure_binding_token_enforced: true,
      }),
    ).toBe(true);
    expect(
      supportsCloudComputerExecRow({
        computer_substrate: "proxmox-kvm",
        vmid: 412,
        infrastructure_binding_token_enforced: false,
      }),
    ).toBe(false);
    expect(supportsCloudComputerExecRow({ computer_substrate: "provider-vm", vmid: null })).toBe(false);
  });

  it("executes commands with up to 512 KB stdin over VMID-bound QGA on Proxmox VMs", async () => {
    const bindingTag = `hivra-bind-${"a".repeat(32)}`;
    mockFrom.mockReturnValueOnce(
      makeMaybeSingleChain({
        data: {
          id: "00000000-0000-4000-8000-000000000701",
          user_id: "user_1",
          status: "running",
          computer_substrate: "proxmox-kvm",
          vmid: 501,
          infrastructure_binding_token_enforced: true,
        },
        error: null,
      }),
    );
    mockWakeForUserAction.mockResolvedValueOnce({ ok: true, woke: false });
    mockResolveExecCtx.mockResolvedValueOnce({
      kind: "managed",
      infrastructureBindingTag: bindingTag,
      infrastructureBindingTagEnforced: true,
      env: { PROXMOX_HOST: "fixturenode1" },
    });
    const receipt = {
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("RESTORED_OK\n").toString("base64"),
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 42,
      user: "bux",
    };
    mockRunProxmoxStdin.mockResolvedValueOnce({
      ok: true,
      stdout: `HIVRA_LINK_EXEC ${JSON.stringify(receipt)}\n`,
      stderr: "",
    });

    const stdin = Buffer.from("big-bundle-payload-" + "x".repeat(25_000), "utf8");
    const out = await executeCloudComputerCommand("user_1", "00000000-0000-4000-8000-000000000701", {
      argv: ["node", "-e", "console.log('hi')"],
      stdin,
      timeoutSeconds: 60,
    });
    expect(out).toMatchObject({ exitCode: 0, stdout: "RESTORED_OK\n", substrate: "proxmox-kvm" });
    expect(mockWakeForUserAction).toHaveBeenCalledTimes(1);
    expect(mockRunProxmoxStdin).toHaveBeenCalledTimes(1);
    const [, hostStdin] = mockRunProxmoxStdin.mock.calls[0];
    expect(JSON.parse(String(hostStdin)).stdin).toBe(stdin.toString("base64"));
  });

  it("refuses stopped Proxmox VMs and rejects >2KB stdin on gVisor", async () => {
    mockFrom.mockReturnValueOnce(
      makeMaybeSingleChain({
        data: {
          id: "00000000-0000-4000-8000-000000000702",
          user_id: "user_1",
          status: "stopped",
          computer_substrate: "proxmox-kvm",
          vmid: 502,
          infrastructure_binding_token_enforced: true,
        },
        error: null,
      }),
    );
    await expect(
      executeCloudComputerCommand("user_1", "00000000-0000-4000-8000-000000000702", { command: "pwd" }),
    ).rejects.toMatchObject({ statusCode: 409, code: "not_ready" });

    mockFrom.mockReturnValueOnce(
      makeMaybeSingleChain({
        data: {
          id: "00000000-0000-4000-8000-000000000703",
          user_id: "user_1",
          status: "running",
          computer_substrate: "gvisor",
          gvisor_sandbox_id: "sbx-703",
        },
        error: null,
      }),
    );
    await expect(
      executeCloudComputerCommand("user_1", "00000000-0000-4000-8000-000000000703", {
        command: "cat",
        stdin: Buffer.alloc(4096),
      }),
    ).rejects.toThrow(CloudComputerExecError);
  });

  it("threads internal: true to executeGvisorComputerCommand so internal preview probes skip user telemetry", async () => {
    mockExecuteGvisor.mockResolvedValueOnce({ exitCode: 0, stdout: '{"error":"refused"}', stderr: "" });
    const out = await executeCloudComputerCommand("user_1", "00000000-0000-4000-8000-000000000706", {
      argv: ["python3", "-I", "-c", "print(1)"],
      computerRow: {
        id: "00000000-0000-4000-8000-000000000706",
        user_id: "user_1",
        status: "running",
        computer_substrate: "gvisor",
        gvisor_sandbox_id: "sbx-1",
      },
      internal: true,
    });
    expect(out.exitCode).toBe(0);
    expect(mockExecuteGvisor).toHaveBeenCalledWith(
      "user_1",
      "00000000-0000-4000-8000-000000000706",
      ["python3", "-I", "-c", "print(1)"],
      { internal: true },
    );

    mockExecuteGvisor.mockClear();
    mockExecuteGvisor.mockResolvedValueOnce({ exitCode: 0, stdout: "ok\n", stderr: "" });
    const userOut = await executeCloudComputerCommand("user_1", "00000000-0000-4000-8000-000000000706", {
      argv: ["echo", "ok"],
      computerRow: {
        id: "00000000-0000-4000-8000-000000000706",
        user_id: "user_1",
        status: "running",
        computer_substrate: "gvisor",
        gvisor_sandbox_id: "sbx-1",
      },
    });
    expect(userOut.exitCode).toBe(0);
    expect(mockExecuteGvisor.mock.calls[0]).toHaveLength(3);
    expect(mockExecuteGvisor).toHaveBeenCalledWith(
      "user_1",
      "00000000-0000-4000-8000-000000000706",
      ["echo", "ok"],
    );
  });

  it("stamps last_activity_at on user Proxmox KVM exec and skips it on internal preview probes", async () => {
    resetAgentLastActivityThrottleForTests();
    mockRpc.mockReset();
    mockRpc.mockResolvedValue({ data: true, error: null });
    const computerRow = {
      id: "00000000-0000-4000-8000-000000000707",
      user_id: "user_1",
      status: "running",
      computer_substrate: "proxmox-kvm",
      vmid: 507,
      infrastructure_binding_token_enforced: true,
    };
    const stdoutPayload = `HIVRA_LINK_EXEC ${JSON.stringify({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("ok").toString("base64"),
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 12,
      user: "bux",
    })}\n`;
    mockWakeForUserAction.mockResolvedValue({ ok: true, woke: false });
    mockResolveExecCtx.mockResolvedValue({
      env: {},
      infrastructureBindingTag: `hivra-bind-${"a".repeat(32)}`,
      infrastructureBindingTagEnforced: true,
    });
    mockRunProxmoxStdin.mockResolvedValue({ ok: true, stdout: stdoutPayload, stderr: "" });

    await executeCloudComputerCommand("user_1", computerRow.id, {
      command: "echo ok",
      computerRow,
      internal: true,
    });
    expect(mockRpc).not.toHaveBeenCalled();

    await executeCloudComputerCommand("user_1", computerRow.id, {
      command: "echo ok",
      computerRow,
    });
    expect(mockRpc).toHaveBeenCalledWith(
      "touch_hivra_agent_last_activity",
      expect.objectContaining({ p_agent_id: computerRow.id, p_user_id: "user_1" }),
    );
  });
});
