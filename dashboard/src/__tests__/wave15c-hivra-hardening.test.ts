import { bucketAccessEvents } from "@/lib/hivra/computer-access-log";
import { exportFileName } from "@/lib/hivra/agent-export";
import { bankrSkillSlug } from "@/lib/hivra/skill-file";
import { fetchComputerContract } from "@/lib/hivra/computer-contract-client";

describe("wave15c dashboard/src/lib/hivra hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("bucketAccessEvents skips non-finite and out-of-range Unix timestamps instead of crashing the batch", () => {
    const validTs = 1_765_000_000;
    const buckets = bucketAccessEvents(
      "host-alpha",
      [
        { seq: 1, at: Number.NaN, vmid: 101, actorClass: "system", actorLabel: "svc", channel: "ssh", program: "sshd" },
        { seq: 2, at: 1e20, vmid: 101, actorClass: "system", actorLabel: "svc", channel: "ssh", program: "sshd" },
        { seq: 3, at: validTs, vmid: 101, actorClass: "system", actorLabel: "svc", channel: "ssh", program: "sshd" },
      ],
      [],
    );

    expect(buckets).toHaveLength(1);
    expect(buckets[0].count).toBe(1);
    expect(buckets[0].first_at).toBe(new Date(validTs * 1000).toISOString());
  });

  it("exportFileName and bankrSkillSlug trim leading/trailing dashes in linear time without regex backtracking", () => {
    const huge = "-".repeat(50_000) + "My Agent!" + "-".repeat(50_000);
    expect(exportFileName({ id: "a1", name: huge })).toBe("my-agent-export.json");
    expect(exportFileName({ id: "a1", name: "----" })).toBe("agent-export.json");
    expect(bankrSkillSlug("BankrBot/skills/---Alpha_Skill---")).toBe("alpha_skill");
  });

  it("fetchComputerContract attaches an AbortSignal timeout even when caller omits signal", async () => {
    let capturedInit: RequestInit | undefined;
    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            contract: {
              state: "active",
              availableActions: [],
              updatedAt: "2026-12-08T16:00:00Z",
              reason: null,
            },
          },
        }),
      } as unknown as Response;
    });

    await fetchComputerContract("agent_1").catch(() => undefined);
    expect(capturedInit?.signal).toBeDefined();
  });
});
