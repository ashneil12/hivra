import {
  hasAnyPaidEntitlement,
} from "@/lib/billing/paid-entitlement-guard";
import {
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";
import {
  tryReactivateManagedVeniceKeysAfterTopUp,
  OVERAGE_PAUSE_REASON,
} from "@/lib/billing/managed-venice-auto-recover";
import {
  debitManagedVeniceWallet,
  getManagedVeniceWalletSummary,
  ManagedVeniceInsufficientBalanceError,
} from "@/lib/billing/managed-venice-wallets";
import {
  buildJitteredDailySchedule,
  runDailyBriefSeedSweep,
  isPlatformDailyBriefJob,
  DAILY_BRIEF_NAME,
} from "@/lib/daily-brief";
import {
  buildJitteredStandingTaskSchedule,
  runStandingTaskSeedSweep,
} from "@/lib/seed-standing-tasks";
import {
  getAccountMemoryStrict,
  setAccountMemory,
  MAX_ACCOUNT_MEMORY_LEN,
} from "@/lib/account-memory";
import {
  buildHermesEnvFile,
  buildWebUIConfigYaml,
  buildWebUICompose,
  buildWebUICaddyfile,
} from "@/lib/services/webui-instance-builder";

const mockSupabaseAdmin = { value: null as unknown };
jest.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return mockSupabaseAdmin.value;
  },
}));

jest.mock("@/lib/billing/instance-entitlement", () => ({
  resolveEffectiveSubscription: jest.fn(),
  resolveWorkspaceCloudEntitlement: jest.fn(),
  hasTokenTierInGrace: jest.fn().mockResolvedValue(false),
}));

jest.mock("@/lib/billing/managed-venice-wallets", () => {
  class Insufficient extends Error {}
  return {
    debitManagedVeniceWallet: jest.fn(),
    getManagedVeniceWalletSummary: jest.fn(),
    ManagedVeniceInsufficientBalanceError: Insufficient,
  };
});

jest.mock("@/lib/posthog", () => ({
  posthogClient: { capture: jest.fn(), flush: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());
jest.mock("@/lib/services/instance-security", () => ({ getSecureUserInstance: jest.fn() }));
jest.mock("@/lib/agent-gateway", () => ({ fetchFirstReachableGatewayResponse: jest.fn() }));

describe("Batch 5 regressions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSupabaseAdmin.value = null;
  });

  describe("hasAnyPaidEntitlement (5-lane fail-closed payer guard)", () => {
    const mockEff = resolveEffectiveSubscription as jest.Mock;
    const mockWs = resolveWorkspaceCloudEntitlement as jest.Mock;

    it("protects Stripe, Apple IAP, Yearly Token, Token Tier, and Workspace Cloud payers", async () => {
      for (const source of ["stripe", "apple_iap", "token_yearly", "token_holding"] as const) {
        mockEff.mockResolvedValueOnce({ source, plan: "operator", instance_limit: 2 });
        expect(await hasAnyPaidEntitlement("user_paid")).toBe(true);
      }

      mockEff.mockResolvedValueOnce({ source: "free", plan: "free", instance_limit: 1 });
      mockWs.mockResolvedValueOnce({ source: "workspace_cloud", plan: "ws_cloud_starter", instance_limit: 1 });
      expect(await hasAnyPaidEntitlement("user_ws")).toBe(true);
    });

    it("returns false for free-only users and fails closed (true) on DB errors", async () => {
      const emptyChain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gt", "in", "not", "is"]) {
        emptyChain[m] = () => emptyChain;
      }
      emptyChain.limit = async () => ({ data: [], error: null });
      emptyChain.maybeSingle = async () => ({ data: null, error: null });
      mockSupabaseAdmin.value = { from: () => emptyChain };

      mockEff.mockResolvedValueOnce({ source: "free", plan: "free", instance_limit: 1 });
      mockWs.mockResolvedValueOnce(null);
      expect(await hasAnyPaidEntitlement("user_free")).toBe(false);

      mockSupabaseAdmin.value = null;
      mockEff.mockRejectedValueOnce(new Error("supabase down"));
      expect(await hasAnyPaidEntitlement("user_err")).toBe(true);
      expect(mockEff).toHaveBeenCalledWith("user_err", { strict: true });

      const actualEntitlement = jest.requireActual<typeof import("@/lib/billing/instance-entitlement")>(
        "@/lib/billing/instance-entitlement"
      );
      mockSupabaseAdmin.value = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: { message: "db outage" } }),
            }),
          }),
        }),
      };
      await expect(
        actualEntitlement.resolveEffectiveSubscription("user_outage", { strict: true })
      ).rejects.toThrow("db outage");
      await expect(
        actualEntitlement.resolveWorkspaceCloudEntitlement("user_outage", { strict: true })
      ).rejects.toThrow("db outage");
    });
  });

  describe("managed-venice-auto-recover overage debt collection", () => {
    const mockSummary = getManagedVeniceWalletSummary as jest.Mock;
    const mockDebit = debitManagedVeniceWallet as jest.Mock;

    it("collects open uncovered overages before reactivating paused keys", async () => {
      const resolvedUpdates: unknown[] = [];
      const keyUpdates: unknown[] = [];
      mockSummary.mockResolvedValue({
        hermesos: { availableMicroUsd: 0 },
        card: { availableMicroUsd: 5_000_000 },
      });
      mockDebit.mockResolvedValue({});

      const fakeDb = {
        from: (table: string) => {
          if (table === "managed_venice_reconciliation_items") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: async () => ({
                      data: [
                        {
                          id: "rec-1",
                          reference_id: "ref-1",
                          metadata: { overageMicroUsd: 250_000, walletType: "card" },
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (patch: unknown) => {
                resolvedUpdates.push(patch);
                const chain = {
                  eq: () => chain,
                  select: async () => ({ data: [{ id: "rec-1" }], error: null }),
                };
                return chain;
              },
            };
          }
          return {
            update: (patch: unknown) => {
              keyUpdates.push(patch);
              return {
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      select: async () => ({ data: [{ id: "key-1" }], error: null }),
                    }),
                  }),
                }),
              };
            },
          };
        },
      };

      const res = await tryReactivateManagedVeniceKeysAfterTopUp("user_1", fakeDb, {
        MANAGED_VENICE_AUTO_RECOVER_ENABLED: "true",
      });
      expect(res).toEqual({
        reactivated: 1,
        reason: "reactivated",
        debtCollectedMicroUsd: 250_000,
      });
      expect(mockDebit).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user_1",
          walletType: "card",
          amountMicroUsd: 250_000,
          referenceId: "ref-1:overage",
        }),
        fakeDb
      );
      expect(resolvedUpdates).toHaveLength(1);
      expect(keyUpdates).toHaveLength(1);
    });

    it("fails closed (debt_unsettled) when reconciliation query errors or balance cannot cover debt", async () => {
      mockSummary.mockResolvedValue({
        hermesos: { availableMicroUsd: 0 },
        card: { availableMicroUsd: 100 },
      });

      const errorDb = {
        from: (table: string) => {
          if (table === "managed_venice_reconciliation_items") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: async () => ({ data: null, error: { message: "db timeout" } }),
                  }),
                }),
              }),
            };
          }
          throw new Error("should not update proxy keys on reconciliation query error");
        },
      };

      const errRes = await tryReactivateManagedVeniceKeysAfterTopUp("user_1", errorDb, {
        MANAGED_VENICE_AUTO_RECOVER_ENABLED: "true",
      });
      expect(errRes).toEqual({ reactivated: 0, reason: "debt_unsettled", debtCollectedMicroUsd: 0 });

      mockDebit.mockRejectedValue(new ManagedVeniceInsufficientBalanceError("low"));
      const lowBalDb = {
        from: (table: string) => {
          if (table === "managed_venice_reconciliation_items") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: async () => ({
                      data: [{ id: "rec-2", metadata: { overageMicroUsd: 999_999, walletType: "card" } }],
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          throw new Error("should not reactivate when overage debt remains unsettled");
        },
      };
      const lowRes = await tryReactivateManagedVeniceKeysAfterTopUp("user_1", lowBalDb, {
        MANAGED_VENICE_AUTO_RECOVER_ENABLED: "true",
      });
      expect(lowRes.reason).toBe("debt_unsettled");
      expect(OVERAGE_PAUSE_REASON).toBe("managed_venice_overage_uncovered");
    });
  });

  describe("account-memory strict reads and canonical setAccountMemory return", () => {
    it("throws on DB error in getAccountMemoryStrict and returns clamped string from setAccountMemory", async () => {
      mockSupabaseAdmin.value = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: { message: "connection reset" } }),
            }),
          }),
        }),
      };
      await expect(getAccountMemoryStrict("user_1")).rejects.toThrow("connection reset");

      mockSupabaseAdmin.value = {
        from: () => ({
          upsert: async () => ({ error: null }),
        }),
      };
      const saved = await setAccountMemory("user_1", "  " + "a".repeat(MAX_ACCOUNT_MEMORY_LEN + 10) + "  ");
      expect(saved).toHaveLength(MAX_ACCOUNT_MEMORY_LEN);
    });
  });

  describe("WebUI builder memory wiring + browser-sidecar hardening", () => {
    const baseParams = {
      instanceId: "inst-b5",
      containerName: "agent-inst-b5",
      fqdn: "inst-b5.agents.hermesos.cloud",
      cpuLimit: 2,
      ramLimit: 4096,
      llmApiKey: "sk-test-key",
      inferenceProvider: "openrouter",
      defaultModel: "anthropic/claude-sonnet-4",
      image: "ghcr.io/ashneil12/hermes-webui:stable",
      agentImage: "ghcr.io/ashneil12/vanilla-hermes-agent:latest",
      webuiPassword: "testpw",
      browserSidecarEnabled: true,
    };

    it("emits memory provider env vars and config.yaml memory.provider for WebUI/gateway deploys", () => {
      const env = buildHermesEnvFile({
        ...baseParams,
        memorySystem: {
          provider: "mem0",
          mem0ApiKey: "m0-secret",
          mem0UserId: "u-1",
        },
      });
      expect(env).toContain("MEM0_API_KEY=m0-secret");
      expect(env).toContain("MEM0_USER_ID=u-1");

      const cfg = buildWebUIConfigYaml({
        ...baseParams,
        memorySystem: { provider: "mem0" },
      });
      expect(cfg).toContain('memory:\n  provider: "mem0"');
    });

    it("uses restart: on-failure and keeps VNC_PASSWORD + /vnc/* Caddy routing wired", () => {
      const compose = buildWebUICompose(baseParams);
      expect(compose).toContain("restart: on-failure");
      expect(compose).toContain("VNC_PASSWORD=");

      const caddy = buildWebUICaddyfile(baseParams.fqdn, baseParams.containerName, baseParams.webuiPassword, {
        browserSidecarEnabled: true,
      });
      expect(caddy).toContain("handle_path /vnc/*");
    });
  });

  describe("daily-brief and seed-standing-tasks jitter & unreachable fairness", () => {
    it("jitters minutes deterministically per instance and skips past unreachable rows", async () => {
      const s1 = buildJitteredDailySchedule("inst-a", 8);
      const s2 = buildJitteredDailySchedule("inst-a", 8);
      expect(s1).toBe(s2);
      expect(s1).toMatch(/^\d{1,2} 8 \* \* \*$/);
      expect(isPlatformDailyBriefJob({ name: DAILY_BRIEF_NAME, schedule: s1 })).toBe(true);
      expect(buildJitteredStandingTaskSchedule("inst-a")).toMatch(/^\d{1,2} 9 \* \* \*$/);

      const stamped: string[] = [];
      mockSupabaseAdmin.value = {
        from: (table: string) => {
          if (table === "channel_connections") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    in: async () => ({ data: [], error: null }),
                  }),
                }),
              }),
            };
          }
          const chain: Record<string, unknown> = {};
          chain.select = () => chain;
          chain.eq = () => chain;
          chain.is = () => chain;
          chain.or = () => chain;
          chain.order = () => chain;
          chain.limit = async () => ({
            data: [
              { id: "dead-1", user_id: "u1", name: "Dead", goal: "g", first_task: null, daily_brief_seeded_at: null, standing_task_seeded_at: null },
              { id: "live-1", user_id: "u2", name: "Live", goal: "g", first_task: null, daily_brief_seeded_at: null, standing_task_seeded_at: null },
            ],
            error: null,
          });
          return {
            select: () => chain,
            update: () => ({
              eq: (_c: string, id: string) => ({
                is: async () => {
                  stamped.push(id);
                  return { data: null, error: null };
                },
              }),
            }),
          };
        },
      };

      const briefSummary = await runDailyBriefSeedSweep({
        batchSize: 1,
        loadSecureInstance: async (id) =>
          id === "live-1"
            ? ({ instance: { id, gateway_url: "https://live.test" }, apiServerKey: "k", instanceIpv4: "198.51.100.10", error: null } as never)
            : null,
        listBoxJobs: async () => [],
        createBoxBriefJob: async () => true,
      });
      expect(briefSummary.skipped_unreachable).toBe(1);
      expect(briefSummary.seeded).toBe(1);
      expect(stamped).toEqual(["live-1"]);

      const taskSummary = await runStandingTaskSeedSweep({
        batchSize: 1,
        loadSecureInstance: async (id) =>
          id === "live-1"
            ? ({ instance: { id, gateway_url: "https://live.test" }, apiServerKey: "k", instanceIpv4: "198.51.100.10", error: null } as never)
            : null,
        countBoxJobs: async () => 0,
        createBoxStandingTask: async () => true,
      });
      expect(taskSummary.skipped_unreachable).toBe(1);
      expect(taskSummary.seeded).toBe(1);
    });
  });
});
