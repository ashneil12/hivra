/** @jest-environment node */

jest.mock("@/lib/logger", () => jest.requireActual<typeof import("@/test-utils")>("@/test-utils").createLoggerMock());
jest.mock("@/lib/supabase", () => ({ supabaseAdmin: null }));

import {
  classifyStartupFailureOutcome,
  normalizeStartupHostId,
  normalizeStartupOpenId,
  recordSandboxStartupEvent,
  sanitizeStartupErrorCode,
} from "../sandbox-startup-events";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const OPEN_ID = "22222222-2222-4222-8222-222222222222";

describe("sandbox-startup-events helper", () => {
  it("normalizes openId (including UUIDv7), hostId, errorCode fail-closed, and timeout classification safely", () => {
    expect(normalizeStartupOpenId(OPEN_ID.toUpperCase())).toBe(OPEN_ID);
    expect(normalizeStartupOpenId("01942654-7c00-7000-8000-000000000001")).toBe(
      "01942654-7c00-7000-8000-000000000001",
    );
    expect(normalizeStartupOpenId("not-a-uuid")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    expect(normalizeStartupHostId("  NODE-A ")).toBe("node-a");
    expect(normalizeStartupHostId("__hivra_self_managed_no_ambient_authority__")).toBeNull();
    expect(normalizeStartupHostId("__hivra_managed_gvisor_no_ambient_authority__")).toBeNull();
    expect(normalizeStartupHostId("https://user:pass@host.invalid/x")).toBeNull();
    expect(normalizeStartupHostId("node with spaces")).toBeNull();
    expect(normalizeStartupHostId("   ")).toBeNull();

    expect(sanitizeStartupErrorCode("Public_Healthz_Timeout")).toBe("public_healthz_timeout");
    expect(sanitizeStartupErrorCode("Public Healthz Timeout! token=secret")).toBe("unclassified_error");
    expect(sanitizeStartupErrorCode("eyJhbGciOiJIUzI1NiJ9.payload.sig")).toBe("unclassified_error");
    expect(sanitizeStartupErrorCode("user@example.com")).toBe("unclassified_error");
    expect(sanitizeStartupErrorCode("   ")).toBeNull();

    expect(classifyStartupFailureOutcome("public_healthz_timeout")).toBe("timeout");
    expect(classifyStartupFailureOutcome("wake_deadline")).toBe("timeout");
    expect(classifyStartupFailureOutcome("capacity_host_ram")).toBe("failed");
  });

  it("writes container_ready rows via record_sandbox_startup_event RPC and detects deduplicated replays", async () => {
    const rpc = jest
      .fn()
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null });

    const first = await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        sandboxId: AGENT_ID,
        hostId: "NODE-A",
        runtimeKind: "gvisor",
        triggerKind: "create",
        outcome: "ready",
        bootMs: 388.6,
        warmPoolHit: true,
        errorCode: "should_be_cleared_on_ready",
        idempotencyKey: `gvisor:create:ready:${AGENT_ID}`,
      },
      { rpc },
    );
    expect(first).toEqual({
      openId: OPEN_ID,
      recorded: true,
      deduplicated: false,
      failed: false,
    });
    expect(rpc).toHaveBeenCalledWith("record_sandbox_startup_event", {
      p_open_id: OPEN_ID,
      p_agent_id: AGENT_ID,
      p_sandbox_id: AGENT_ID,
      p_host_id: "node-a",
      p_runtime_kind: "gvisor",
      p_trigger_kind: "create",
      p_boot_stage: "container_ready",
      p_outcome: "ready",
      p_boot_ms: 389,
      p_warm_pool_hit: true,
      p_error_code: null,
      p_idempotency_key: `gvisor:create:ready:${AGENT_ID}`,
      p_recorded_at: null,
    });

    const replay = await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        sandboxId: AGENT_ID,
        runtimeKind: "gvisor",
        triggerKind: "create",
        outcome: "ready",
        bootMs: 9999,
        idempotencyKey: `gvisor:create:ready:${AGENT_ID}`,
      },
      { rpc },
    );
    expect(replay).toEqual({
      openId: OPEN_ID,
      recorded: false,
      deduplicated: true,
      failed: false,
    });
  });

  it("fails open on transient DB errors and skips cleanly when migration is absent", async () => {
    const dbErrorRpc = jest.fn().mockResolvedValue({ data: null, error: { code: "08006", message: "connection lost" } });
    const failed = await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        runtimeKind: "kvm",
        triggerKind: "wake",
        outcome: "timeout",
        bootMs: 30_000,
        errorCode: "public_healthz_timeout",
        idempotencyKey: "kvm:wake:1",
      },
      { rpc: dbErrorRpc },
    );
    expect(failed).toEqual({
      openId: OPEN_ID,
      recorded: false,
      deduplicated: false,
      failed: true,
    });

    const throwingRpc = jest.fn().mockRejectedValue(new Error("boom"));
    const threw = await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        runtimeKind: "kvm",
        triggerKind: "wake",
        outcome: "failed",
        errorCode: "capacity_host_ram",
      },
      { rpc: throwingRpc },
    );
    expect(threw).toEqual({
      openId: OPEN_ID,
      recorded: false,
      deduplicated: false,
      failed: true,
    });

    const missingFnRpc = jest.fn().mockResolvedValue({ data: null, error: { code: "42883", message: "missing" } });
    const skipped = await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        runtimeKind: "kvm",
        triggerKind: "wake",
        outcome: "ready",
        bootMs: 1200,
      },
      { rpc: missingFnRpc },
    );
    expect(skipped).toEqual({
      openId: OPEN_ID,
      recorded: false,
      deduplicated: false,
      failed: false,
      skipped: true,
    });

    // Non-conforming idempotencyKey characters are dropped fail-closed to null rather than breaking telemetry.
    const cleanKeyRpc = jest.fn().mockResolvedValue({ data: true, error: null });
    await recordSandboxStartupEvent(
      {
        openId: OPEN_ID,
        agentId: AGENT_ID,
        runtimeKind: "kvm",
        triggerKind: "wake",
        outcome: "ready",
        idempotencyKey: "bad key with spaces",
      },
      { rpc: cleanKeyRpc },
    );
    expect(cleanKeyRpc).toHaveBeenCalledWith(
      "record_sandbox_startup_event",
      expect.objectContaining({ p_idempotency_key: null }),
    );
  });
});
