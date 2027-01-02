/** @jest-environment node */
jest.mock("server-only", () => ({}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

const mockFrom = jest.fn();
const mockRpc = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));
const mockWake = jest.fn();
jest.mock("@/lib/hivra/sleep-aware", () => ({ wakeAgentForUserAction: (...args: unknown[]) => mockWake(...args) }));
const mockRunWithStdin = jest.fn();
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScriptWithStdin: (...args: unknown[]) => mockRunWithStdin(...args),
}));
const mockContext = jest.fn();
jest.mock("@/lib/hivra/agent-execution-context", () => ({ resolveHivraAgentExecutionContext: (...args: unknown[]) => mockContext(...args) }));
const mockGvisor = jest.fn();
jest.mock("@/lib/hivra/gvisor-computer-service", () => ({ executeGvisorComputerCommand: (...args: unknown[]) => mockGvisor(...args) }));

import { execRefusalCopy, runLinkedCommand } from "../exec";
import { resetAgentLastActivityThrottleForTests } from "@/lib/hivra/agent-last-activity";
import type { OwnedRow } from "../store";

// A linked command on a computer that is asleep: it wakes the computer first
// (the owner's agent asked for it), and says so plainly if it is still waking.

const computer = {
  id: "22222222-2222-4222-8222-222222222222", user_id: "owner", type: "linux-desktop", computer_profile: "ubuntu-desktop",
  status: "running", computer_substrate: "proxmox-kvm", infrastructure_binding_token_enforced: true, vmid: 1113,
} as unknown as OwnedRow;
const request = { command: "uname -a", timeoutSeconds: 10 };

function makeMaybeSingleChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ["select", "eq", "neq"]) chain[m] = jest.fn(() => chain);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  return chain;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFrom.mockReturnValue(makeMaybeSingleChain({ data: null, error: null }));
  mockWake.mockResolvedValue({ ok: true, woke: false, cold: false });
  mockContext.mockResolvedValue({ infrastructureBindingTagEnforced: true, infrastructureBindingTag: `hivra-bind-${"a".repeat(32)}`, env: {} });
  mockRunWithStdin.mockResolvedValue({ ok: true, stdout: "HIVRA_LINK_EXEC_REFUSED guest_unreachable\n", stderr: "" });
});

it("wakes a Proxmox computer before running anything on it", async () => {
  await runLinkedCommand("owner", computer, request);
  expect(mockWake).toHaveBeenCalledWith(computer.id);
  expect(mockWake.mock.invocationCallOrder[0]).toBeLessThan(mockRunWithStdin.mock.invocationCallOrder[0]);
});

it("refuses with computer_asleep, and sends nothing to the host, while the computer is still waking", async () => {
  mockWake.mockResolvedValue({ ok: false, reason: "waking", status: 503, code: "computer_asleep", message: "x" });
  expect(await runLinkedCommand("owner", computer, request)).toEqual({ status: "refused", reason: "computer_asleep" });
  expect(mockContext).not.toHaveBeenCalled();
  expect(mockRunWithStdin).not.toHaveBeenCalled();
});

it("never wakes for a computer that is not running, or a sandbox", async () => {
  expect(await runLinkedCommand("owner", { ...computer, status: "stopped" } as OwnedRow, request)).toEqual({ status: "refused", reason: "computer_not_running" });
  mockGvisor.mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" });
  await runLinkedCommand("owner", { ...computer, computer_substrate: "gvisor" } as OwnedRow, request);
  expect(mockWake).not.toHaveBeenCalled();
});

it("has plain copy for the asleep refusal, without dashes", () => {
  const copy = execRefusalCopy("computer_asleep");
  expect(copy).toMatch(/waking up/);
  expect(copy).not.toMatch(/[-–—]/);
});

it("refuses host-root QGA exec on encrypted locked-down Proxmox computers (row metadata, DB posture, and DB lookup failure)", async () => {
  const encrypted = { ...computer, encryption_tier: "standard-encrypted" } as unknown as OwnedRow;
  expect(await runLinkedCommand("owner", encrypted, request)).toEqual({ status: "refused", reason: "accessd_required" });
  expect(mockWake).not.toHaveBeenCalled();
  expect(mockContext).not.toHaveBeenCalled();
  expect(mockRunWithStdin).not.toHaveBeenCalled();
  expect(execRefusalCopy("accessd_required")).not.toMatch(/[-–—]/);

  // Realistic LINK_ROW_COLUMNS row (hivra_agents carries no encryption_tier) blocked via hivra_instance_encryption_keys BEFORE waking VM.
  mockFrom.mockReturnValueOnce(
    makeMaybeSingleChain({
      data: { encryption_tier: "standard-encrypted", lockdown_verified_at: "2026-12-29T07:00:00Z" },
      error: null,
    }),
  );
  expect(await runLinkedCommand("owner", computer, request)).toEqual({ status: "refused", reason: "accessd_required" });
  expect(mockWake).not.toHaveBeenCalled();
  expect(mockContext).not.toHaveBeenCalled();
  expect(mockRunWithStdin).not.toHaveBeenCalled();

  // Fail closed when hivra_instance_encryption_keys lookup errors.
  mockFrom.mockReturnValueOnce(makeMaybeSingleChain({ data: null, error: { message: "db timeout" } }));
  expect(await runLinkedCommand("owner", computer, request)).toEqual({ status: "refused", reason: "computer_unreachable" });
  expect(mockWake).not.toHaveBeenCalled();
  expect(mockContext).not.toHaveBeenCalled();
  expect(mockRunWithStdin).not.toHaveBeenCalled();
});

it("stamps last_activity_at when a Proxmox linked command runs and skips on refusal", async () => {
  resetAgentLastActivityThrottleForTests();
  mockRpc.mockResolvedValue({ data: true, error: null });

  // Refused command must not stamp last_activity_at.
  expect(await runLinkedCommand("owner", computer, request)).toEqual({ status: "refused", reason: "guest_unreachable" });
  expect(mockRpc).not.toHaveBeenCalled();

  // Ran command stamps last_activity_at for the owner and computer.
  mockRunWithStdin.mockResolvedValueOnce({
    ok: true,
    stdout: `HIVRA_LINK_EXEC ${JSON.stringify({
      status: "ran",
      exitCode: 0,
      stdout: Buffer.from("Linux").toString("base64"),
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 9,
      user: "bux",
    })}\n`,
    stderr: "",
  });
  const outcome = await runLinkedCommand("owner", computer, request);
  expect(outcome).toMatchObject({ status: "ran", exitCode: 0 });
  expect(mockRpc).toHaveBeenCalledWith(
    "touch_hivra_agent_last_activity",
    expect.objectContaining({ p_agent_id: computer.id, p_user_id: "owner" }),
  );
});
