jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { GUEST_LLM_APPLICATION_PROTOCOL } from "@/lib/hivra/guest-llm-transport";
import { ModelKeyError } from "@/lib/hivra/model-key-coordinator";
import type { ModelKeyAgent } from "@/lib/hivra/model-key-store";
import { reconcileCodexLaunchModelAfterBoot } from "@/lib/hivra/reconcile-codex-launch-model";
import { log } from "@/lib/logger";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const OPERATION_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = "a".repeat(64);
const DIGEST = "b".repeat(64);

function runningCodexAgent(overrides: Partial<ModelKeyAgent> = {}): ModelKeyAgent {
  return {
    id: AGENT_ID,
    user_id: "user_1",
    type: "codex",
    status: "running",
    desired_state: "running",
    operation_id: null,
    allocation_operation_id: OPERATION_ID,
    deployment_mode: "hivra-managed",
    computer_substrate: "proxmox-kvm",
    proxmox_host: "fixturenode1",
    vmid: 1802,
    infrastructure_connection_id: null,
    infrastructure_connection_revision: null,
    deployment_target_id: null,
    provider_capacity_order_id: null,
    provider_enrollment_attempt_id: null,
    provider_server_id: null,
    cf_hostname: "box-fixture01.hermesos.cloud",
    cf_tunnel_id: "cf-tunnel-1",
    chat_url: "https://box-fixture01.hermesos.cloud",
    ip: "10.250.20.93",
    api_token: TOKEN,
    llm_config: null,
    llm_api_key_encrypted: null,
    ...overrides,
  };
}

function makeCoordinator(overrides: {
  summary?: jest.Mock;
  continue?: jest.Mock;
} = {}) {
  return {
    summary: overrides.summary ?? jest.fn(),
    continue: overrides.continue ?? jest.fn(),
    assertNoPendingLaunch: jest.fn(),
    cancel: jest.fn(),
  };
}

function makeStore(agentRow: ModelKeyAgent | null = runningCodexAgent()) {
  return {
    agent: jest.fn().mockResolvedValue(agentRow),
  };
}

function makeReadySummary() {
  return {
    requestId: REQUEST_ID,
    operationId: OPERATION_ID,
    state: "ready_to_apply" as const,
    requested: { provider: "venice" as const, mode: "managed" as const, model: "deepseek-v4-1-flash", walletType: "card" as const },
    createdAt: "2027-01-02T09:00:00Z",
  };
}

describe("reconcileCodexLaunchModelAfterBoot", () => {
  beforeEach(() => jest.clearAllMocks());

  it("skips non-codex runtimes without touching the launch model coordinator", async () => {
    const createCoordinator = jest.fn();
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "claude-code", trigger: "poll" },
      { createCoordinator },
    );
    expect(result).toEqual({ status: "skipped" });
    expect(createCoordinator).not.toHaveBeenCalled();
  });

  it("no-ops cleanly when a native codex launch has no saved launch model request", async () => {
    const coordinator = makeCoordinator({ summary: jest.fn().mockResolvedValue(null) });
    const inspectGuest = jest.fn();
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
      { createCoordinator: () => coordinator, createStore: () => makeStore() as never, inspectGuest },
    );
    expect(result).toEqual({ status: "noop", state: null });
    expect(coordinator.summary).toHaveBeenCalledWith("user_1", AGENT_ID);
    expect(inspectGuest).not.toHaveBeenCalled();
    expect(coordinator.continue).not.toHaveBeenCalled();
  });

  it.each(["waiting_for_computer", "setup_requested", "needs_attention"] as const)(
    "no-ops when saved launch model state is %s (does not bypass single-shot lease)",
    async (state) => {
      const coordinator = makeCoordinator({
        summary: jest.fn().mockResolvedValue({ ...makeReadySummary(), state }),
      });
      const inspectGuest = jest.fn();
      const result = await reconcileCodexLaunchModelAfterBoot(
        { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
        { createCoordinator: () => coordinator, createStore: () => makeStore() as never, inspectGuest },
      );
      expect(result).toEqual({ status: "noop", state });
      expect(inspectGuest).not.toHaveBeenCalled();
      expect(coordinator.continue).not.toHaveBeenCalled();
    },
  );

  it.each(["unavailable", "unsupported_guest"] as const)(
    "defers without burning the single-shot automatic lease when preflight inspect returns %s",
    async (reason) => {
      const coordinator = makeCoordinator({
        summary: jest.fn().mockResolvedValue(makeReadySummary()),
      });
      const inspectGuest = jest.fn().mockResolvedValue({ ok: false, reason });
      const result = await reconcileCodexLaunchModelAfterBoot(
        { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
        { createCoordinator: () => coordinator, createStore: () => makeStore() as never, inspectGuest },
      );
      expect(result).toEqual({ status: "deferred", reason });
      expect(inspectGuest).toHaveBeenCalledWith(
        {
          hostname: "box-fixture01.hermesos.cloud",
          apiToken: TOKEN,
          runtime: "codex",
        },
        undefined,
        expect.any(AbortSignal),
      );
      expect(coordinator.continue).not.toHaveBeenCalled();
    },
  );

  it("defers before inspect or claim when the stored agent row is not yet ready", async () => {
    const coordinator = makeCoordinator({
      summary: jest.fn().mockResolvedValue(makeReadySummary()),
    });
    const inspectGuest = jest.fn();
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
      {
        createCoordinator: () => coordinator,
        createStore: () => makeStore(runningCodexAgent({ operation_id: OPERATION_ID })) as never,
        inspectGuest,
      },
    );
    expect(result).toEqual({ status: "deferred", reason: "computer_not_ready" });
    expect(inspectGuest).not.toHaveBeenCalled();
    expect(coordinator.continue).not.toHaveBeenCalled();
  });

  it("automatically delivers a ready_to_apply Codex credits launch model once guest preflight passes", async () => {
    const coordinator = makeCoordinator({
      summary: jest.fn().mockResolvedValue(makeReadySummary()),
      continue: jest.fn().mockResolvedValue({
        requestId: REQUEST_ID,
        operationId: OPERATION_ID,
        status: "applied",
      }),
    });
    const inspectGuest = jest.fn().mockResolvedValue({
      ok: true,
      receipt: {
        protocol: GUEST_LLM_APPLICATION_PROTOCOL,
        stateDigest: DIGEST,
        operationId: null,
        payloadDigest: null,
        provider: null,
        model: null,
      },
    });
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
      { createCoordinator: () => coordinator, createStore: () => makeStore() as never, inspectGuest },
    );
    expect(result).toEqual({
      status: "applied",
      requestId: REQUEST_ID,
      operationId: OPERATION_ID,
    });
    expect(inspectGuest).toHaveBeenCalledTimes(1);
    expect(coordinator.continue).toHaveBeenCalledWith("user_1", AGENT_ID, REQUEST_ID, true);
    expect(log.info).toHaveBeenCalledWith(
      "codex launch model boot reconciliation finished",
      expect.objectContaining({
        trigger: "poll",
        agentId: AGENT_ID,
        requestId: REQUEST_ID,
        operationId: OPERATION_ID,
        outcomeStatus: "applied",
      }),
    );
  });

  it("catches ModelKeyError best-effort without breaking boot convergence or logging raw secrets", async () => {
    const coordinator = makeCoordinator({
      summary: jest.fn().mockResolvedValue(makeReadySummary()),
      continue: jest.fn().mockRejectedValue(new ModelKeyError("guest_unavailable")),
    });
    const inspectGuest = jest.fn().mockResolvedValue({
      ok: true,
      receipt: {
        protocol: GUEST_LLM_APPLICATION_PROTOCOL,
        stateDigest: DIGEST,
        operationId: null,
        payloadDigest: null,
        provider: null,
        model: null,
      },
    });
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "recovery" },
      { createCoordinator: () => coordinator, createStore: () => makeStore() as never, inspectGuest },
    );
    expect(result).toEqual({ status: "failed", code: "guest_unavailable" });
    expect(log.warn).toHaveBeenCalledWith(
      "codex launch model boot reconciliation did not complete",
      expect.objectContaining({
        trigger: "recovery",
        agentId: AGENT_ID,
        errorCode: "guest_unavailable",
      }),
    );
  });

  it("catches unexpected errors with a generic errorCode without leaking raw exception text", async () => {
    const coordinator = makeCoordinator({
      summary: jest.fn().mockRejectedValue(new Error("raw-secret-token-should-not-log")),
    });
    const result = await reconcileCodexLaunchModelAfterBoot(
      { userId: "user_1", agentId: AGENT_ID, agentType: "codex", trigger: "poll" },
      { createCoordinator: () => coordinator },
    );
    expect(result).toEqual({ status: "failed", code: "unexpected_error" });
    expect(JSON.stringify(jest.mocked(log.warn).mock.calls)).not.toContain("raw-secret-token");
  });
});
