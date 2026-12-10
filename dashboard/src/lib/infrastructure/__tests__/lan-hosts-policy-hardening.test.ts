const mockFrom = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

import {
  isSafeAgentWorkspaceJail,
  LanHostConcurrencyError,
  LanHostPolicyViolationError,
} from "../lan-host-policy";
import { updateLanHostSettings } from "../lan-hosts";

describe("LAN host monotonic CLI policy hardening", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("accepts isolated .hivra/workspaces paths across macOS/Linux/root/Windows and blocks escapes or dot segments", () => {
    expect(isSafeAgentWorkspaceJail("~/.hivra/workspaces")).toBe(true);
    expect(isSafeAgentWorkspaceJail("/root/.hivra/workspaces")).toBe(true);
    expect(isSafeAgentWorkspaceJail("/home/spare/.hivra/workspaces")).toBe(true);
    expect(isSafeAgentWorkspaceJail("/Users/example/.hivra/workspaces/repo-a")).toBe(true);
    expect(isSafeAgentWorkspaceJail(["/Users", "Example User", ".hivra", "workspaces"].join("/"))).toBe(true);
    expect(isSafeAgentWorkspaceJail("C:\\Users\\example\\.hivra\\workspaces")).toBe(true);
    expect(isSafeAgentWorkspaceJail("C:/Users/example/.hivra/workspaces")).toBe(true);

    expect(isSafeAgentWorkspaceJail("")).toBe(false);
    expect(isSafeAgentWorkspaceJail("~")).toBe(false);
    expect(isSafeAgentWorkspaceJail("/etc")).toBe(false);
    expect(isSafeAgentWorkspaceJail("/home/spare")).toBe(false);
    expect(isSafeAgentWorkspaceJail("/home/spare/.hivra/workspaces/.")).toBe(false);
    expect(isSafeAgentWorkspaceJail("/home/spare/.hivra/workspaces/..")).toBe(false);
    expect(isSafeAgentWorkspaceJail("/home/spare/.hivra/workspaces/../../etc")).toBe(false);
    expect(isSafeAgentWorkspaceJail("~/.ssh")).toBe(false);
  });

  it("enforces monotonic cli_token rules including offline lock, subnet lock, tilde-to-home narrowing, and CAS conflicts", async () => {
    const makeChain = (
      existingSettings: Record<string, unknown>,
      updatedSettings?: Record<string, unknown>,
      options: { updatedAt?: string; updateRow?: unknown } = {},
    ) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            neq: () => ({
              maybeSingle: jest.fn().mockResolvedValue({
                data: {
                  id: "00000000-0000-4000-8000-000000000011",
                  node_id: "node-11",
                  name: "Spare",
                  hostname: "spare",
                  platform: "linux",
                  arch: "x64",
                  lan_addresses: [],
                  daemon_port: 41235,
                  ssh_port: 22,
                  capabilities: {},
                  settings: existingSettings,
                  status: "online",
                  last_seen_at: "2026-12-07T00:00:00.000Z",
                  paired_at: "2026-12-07T00:00:00.000Z",
                  ...(options.updatedAt !== undefined ? { updated_at: options.updatedAt } : {}),
                },
                error: null,
              }),
            }),
          }),
        }),
      }),
      update: () => {
        const resultObj = {
          select: () => ({
            maybeSingle: jest.fn().mockResolvedValue({
              data:
                "updateRow" in options
                  ? options.updateRow
                  : {
                      id: "00000000-0000-4000-8000-000000000011",
                      node_id: "node-11",
                      name: "Spare",
                      hostname: "spare",
                      platform: "linux",
                      arch: "x64",
                      lan_addresses: [],
                      daemon_port: 41235,
                      ssh_port: 22,
                      capabilities: {},
                      settings: updatedSettings ?? existingSettings,
                      status: "online",
                      last_seen_at: "2026-12-07T00:00:00.000Z",
                      paired_at: "2026-12-07T00:00:00.000Z",
                    },
              error: null,
            }),
          }),
        };
        const eqUpdatedAt = jest.fn(() => resultObj);
        const eqUser = jest.fn(() => ({ ...resultObj, eq: eqUpdatedAt }));
        const eqId = jest.fn(() => ({ eq: eqUser }));
        return { eq: eqId };
      },
    });

    mockFrom.mockReturnValueOnce(makeChain({ maxAgentCpu: 1, maxAgentMemoryGb: 2, workspaceRoot: "" }));
    await expect(
      updateLanHostSettings(
        "user_1",
        "00000000-0000-4000-8000-000000000011",
        { maxAgentCpu: 2 },
        { enforceCliHardeningOnly: true },
      ),
    ).rejects.toThrow(LanHostPolicyViolationError);

    mockFrom.mockReturnValueOnce(makeChain({ agentEgressPolicy: "offline" }));
    await expect(
      updateLanHostSettings(
        "user_1",
        "00000000-0000-4000-8000-000000000011",
        { agentEgressPolicy: "internet-no-lan" },
        { enforceCliHardeningOnly: true },
      ),
    ).rejects.toThrow(LanHostPolicyViolationError);

    mockFrom.mockReturnValueOnce(
      makeChain({ agentIsolationMode: "docker-subnet", agentSubnetCidr: "10.240.42.0/24" }),
    );
    await expect(
      updateLanHostSettings(
        "user_1",
        "00000000-0000-4000-8000-000000000011",
        { agentSubnetCidr: "10.240.99.0/24" },
        { enforceCliHardeningOnly: true },
      ),
    ).rejects.toThrow(LanHostPolicyViolationError);

    mockFrom.mockReturnValueOnce(makeChain({ workspaceRoot: "/home/spare/.hivra/workspaces/proj-a" }));
    await expect(
      updateLanHostSettings(
        "user_1",
        "00000000-0000-4000-8000-000000000011",
        { workspaceRoot: "/home/spare/.hivra/workspaces" },
        { enforceCliHardeningOnly: true },
      ),
    ).rejects.toThrow(LanHostPolicyViolationError);

    mockFrom.mockReturnValue(
      makeChain(
        { agentIsolationMode: "host", workspaceRoot: "~/.hivra/workspaces" },
        { agentIsolationMode: "docker-subnet", workspaceRoot: "/home/spare/.hivra/workspaces/proj-a" },
      ),
    );
    const narrowed = await updateLanHostSettings(
      "user_1",
      "00000000-0000-4000-8000-000000000011",
      { workspaceRoot: "/home/spare/.hivra/workspaces/proj-a" },
      { enforceCliHardeningOnly: true },
    );
    expect(narrowed?.settings?.workspaceRoot).toBe("/home/spare/.hivra/workspaces/proj-a");

    mockFrom.mockReturnValue(
      makeChain(
        { maxAgentCpu: 8, maxAgentMemoryGb: 16, workspaceRoot: "" },
        {
          maxAgentCpu: 4,
          maxAgentMemoryGb: 8,
          workspaceRoot: "/home/spare/.hivra/workspaces",
          agentIsolationMode: "docker-subnet",
        },
        { updatedAt: "2026-12-07T00:00:00.000Z" },
      ),
    );
    const tightened = await updateLanHostSettings(
      "user_1",
      "00000000-0000-4000-8000-000000000011",
      {
        agentIsolationMode: "docker-subnet",
        workspaceRoot: "/home/spare/.hivra/workspaces",
        maxAgentCpu: 4,
        maxAgentMemoryGb: 8,
      },
      { enforceCliHardeningOnly: true },
    );
    expect(tightened?.settings?.maxAgentCpu).toBe(4);

    mockFrom.mockReturnValue(
      makeChain(
        { agentIsolationMode: "host" },
        undefined,
        { updatedAt: "2026-12-07T00:00:00.000Z", updateRow: null },
      ),
    );
    await expect(
      updateLanHostSettings(
        "user_1",
        "00000000-0000-4000-8000-000000000011",
        { agentIsolationMode: "docker-subnet" },
        { enforceCliHardeningOnly: true },
      ),
    ).rejects.toThrow(LanHostConcurrencyError);
  });
});
