import { NextRequest } from "next/server";

const mockMaybeSingle = jest.fn();
const mockSelectEq = jest.fn();
const mockUpdateSelectMaybeSingle = jest.fn();
const mockUpdate = jest.fn();
const mockAdvanceProxmoxProvisionPoll = jest.fn();
const mockScheduleWorkspaceOpenSpan = jest.fn();
const mockAfterResponse = jest.fn();
const mockRunAgentPostReadySeedsOnce = jest.fn();
const mockResolveHivraAgentExecutionContext = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: jest.fn(() => {
        const query = {
          eq: (...args: unknown[]) => {
            mockSelectEq(...args);
            return query;
          },
          maybeSingle: mockMaybeSingle,
        };
        return query;
      }),
      update: mockUpdate,
    })),
  },
}));

jest.mock("@/lib/hivra/proxmox-provision-poll", () => ({
  advanceProxmoxProvisionPoll: (...args: unknown[]) => mockAdvanceProxmoxProvisionPoll(...args),
}));

jest.mock("@/lib/hivra/after-response", () => ({
  runAfterResponse: (...args: unknown[]) => mockAfterResponse(...args),
}));

jest.mock("@/lib/hivra/agent-bootstrap-upkeep", () => ({
  ...jest.requireActual("@/lib/hivra/agent-bootstrap-upkeep"),
  runAgentPostReadySeedsOnce: (...args: unknown[]) => mockRunAgentPostReadySeedsOnce(...args),
}));

jest.mock("@/lib/hivra/agent-execution-context", () => ({
  resolveHivraAgentExecutionContext: (...args: unknown[]) => mockResolveHivraAgentExecutionContext(...args),
}));

jest.mock("@/lib/telemetry/workspace-open-latency", () => ({
  ...jest.requireActual("@/lib/telemetry/workspace-open-latency"),
  scheduleWorkspaceOpenSpan: (...args: unknown[]) => mockScheduleWorkspaceOpenSpan(...args),
}));

import { POST } from "../route";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";
import {
  issueProvisionCallbackToken,
  verifyProvisionCallbackToken,
} from "@/lib/hivra/provision-callback";

describe("POST /api/hivra/internal/provision-callback", () => {
  const ORIGINAL_SECRET = process.env.HIVRA_PROVISION_CALLBACK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    resetRateLimitStoreForTest();
    process.env.HIVRA_PROVISION_CALLBACK_SECRET = "test-callback-signing-secret-32-chars";
    mockUpdate.mockReturnValue({
      eq: jest.fn(() => ({
        eq: jest.fn(() => ({
          in: jest.fn(() => ({
            eq: jest.fn(() => ({
              select: jest.fn(() => ({
                maybeSingle: mockUpdateSelectMaybeSingle,
              })),
            })),
          })),
        })),
      })),
    });
  });

  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.HIVRA_PROVISION_CALLBACK_SECRET;
    else process.env.HIVRA_PROVISION_CALLBACK_SECRET = ORIGINAL_SECRET;
  });

  it("rejects requests without a bearer token", async () => {
    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "vm_booting" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("rejects requests with an invalid or expired token", async () => {
    const expiredToken = issueProvisionCallbackToken({
      agentId: "agent-1",
      operationId: "op-1",
      expiresAtMs: Date.now() - 10_000,
    });
    expect(expiredToken).toBeTruthy();
    expect(
      verifyProvisionCallbackToken({
        token: expiredToken!,
        agentId: "agent-1",
        operationId: "op-1",
      }),
    ).toBe(false);

    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${expiredToken}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "vm_booting" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("rejects unknown stages", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "not_a_stage" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("updates operation_payload stage without converging on intermediate stage", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      status: "provisioning",
      operation_id: "op-1",
      operation_kind: "provision",
      operation_payload: { vmid: 123 },
    };
    mockMaybeSingle.mockResolvedValue({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValue({ data: row, error: null });

    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "installing_app" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.stage).toBe("installing_app");
    expect(json.data.converged).toBe(false);
    expect(mockAdvanceProxmoxProvisionPoll).not.toHaveBeenCalled();
  });

  it("triggers immediate convergence when stage is ready", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      status: "provisioning",
      operation_id: "op-1",
      operation_kind: "provision",
      operation_payload: {},
    };
    mockMaybeSingle.mockResolvedValue({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValue({ data: row, error: null });
    mockAdvanceProxmoxProvisionPoll.mockResolvedValue({
      agent: { ...row, status: "running" },
      stop: false,
    });

    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "ready" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.converged).toBe(true);
    expect(mockAdvanceProxmoxProvisionPoll).toHaveBeenCalledWith(
      "user-1",
      row,
      expect.any(Function),
      { bypassCallbackThrottle: true },
    );
  });

  it("ignores stale callbacks whose operationId no longer matches operation_id", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-old" })!;
    mockMaybeSingle.mockResolvedValue({
      data: {
        id: "agent-1",
        user_id: "user-1",
        status: "running",
        operation_id: "op-new",
        operation_payload: {},
      },
      error: null,
    });

    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-old", stage: "ready" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.ignored).toBe(true);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAdvanceProxmoxProvisionPoll).not.toHaveBeenCalled();
  });

  it("accepts Authorization: Bearer fallback for N-1 provisioner hosts", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    mockMaybeSingle.mockResolvedValueOnce({
      data: {
        id: "agent-1",
        status: "provisioning",
        operation_id: "op-1",
        operation_kind: "provision",
        metadata: {},
      },
      error: null,
    });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: { id: "agent-1" }, error: null });

    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "vm_booting" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
  });

  it("maps ssh_attested/cloud_init_ready/guest_bundle_transferred and stamps container_ready_at only post-cloud-init", async () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const operationId = "22222222-2222-4222-8222-222222222222";
    const token = issueProvisionCallbackToken({ agentId, operationId })!;
    const row = {
      id: agentId,
      user_id: "user-1",
      type: "codex",
      status: "provisioning",
      operation_id: operationId,
      operation_kind: "provision",
      created_at: new Date(Date.now() - 12_000).toISOString(),
      operation_payload: { vmid: 123 },
    };

    // Pre-cloud-init ssh_attested maps to guest_ssh_wait UI stage but must NOT stamp container_ready_at yet.
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    const attestedRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId, operationId, stage: "ssh_attested" }),
    }));
    expect(attestedRes.status).toBe(200);
    expect((await attestedRes.json()).data.stage).toBe("guest_ssh_wait");
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_payload: expect.not.objectContaining({ container_ready_at: expect.anything() }),
      }),
    );

    // Post-cloud-init cloud_init_ready stamps container_ready_at.
    mockUpdate.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    const cloudInitRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId, operationId, stage: "cloud_init_ready" }),
    }));
    expect(cloudInitRes.status).toBe(200);
    expect((await cloudInitRes.json()).data.stage).toBe("guest_ssh_wait");
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_payload: expect.objectContaining({
          stage: "guest_ssh_wait",
          container_ready_at: expect.any(String),
        }),
      }),
    );

    // Subsequent guest_bundle_transferred preserves the existing container_ready_at timestamp.
    const existingReadyAt = "2027-01-02T04:00:00.000Z";
    mockUpdate.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({
      data: { ...row, operation_payload: { vmid: 123, container_ready_at: existingReadyAt } },
      error: null,
    });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });

    const bundleRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId, operationId, stage: "guest_bundle_transferred" }),
    }));
    expect(bundleRes.status).toBe(200);
    expect((await bundleRes.json()).data.stage).toBe("bundle_handoff");
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_payload: expect.objectContaining({
          stage: "bundle_handoff",
          container_ready_at: existingReadyAt,
        }),
      }),
    );
  });

  it("falls back cleanly to legacy update when record_hivra_provision_stage RPC is not yet deployed (PGRST202)", async () => {
    const { supabaseAdmin } = jest.requireMock("@/lib/supabase") as {
      supabaseAdmin: { rpc?: jest.Mock };
    };
    supabaseAdmin.rpc = jest.fn().mockResolvedValueOnce({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function" },
    });
    try {
      const agentId = "11111111-1111-4111-8111-111111111111";
      const operationId = "22222222-2222-4222-8222-222222222222";
      const token = issueProvisionCallbackToken({ agentId, operationId })!;
      const row = {
        id: agentId,
        user_id: "user-1",
        type: "codex",
        status: "provisioning",
        operation_id: operationId,
        operation_kind: "provision",
        created_at: new Date(Date.now() - 8_000).toISOString(),
        operation_payload: { vmid: 123 },
      };
      mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
      mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });

      const res = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "cloud_init_ready" }),
      }));
      expect(res.status).toBe(200);
      expect(supabaseAdmin.rpc).toHaveBeenCalledTimes(1);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    } finally {
      delete supabaseAdmin.rpc;
    }
  });

  it("ignores delayed callbacks on deleted or non-provision operations without mutating operation_payload", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;

    for (const row of [
      { id: "agent-1", user_id: "user-1", status: "deleted", operation_id: "op-1", operation_kind: "provision", operation_payload: {} },
      { id: "agent-1", user_id: "user-1", status: "provisioning", operation_id: "op-1", operation_kind: "desktop_prepare", operation_payload: {} },
    ]) {
      mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
      const res = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "cloud_init_ready" }),
      }));
      expect(res.status).toBe(200);
      expect((await res.json()).data.ignored).toBe(true);
    }
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("uses record_hivra_provision_stage RPC happy path, emits container_ready span once, and re-fetches fresh row on ready", async () => {
    const { supabaseAdmin } = jest.requireMock("@/lib/supabase") as {
      supabaseAdmin: { rpc?: jest.Mock };
    };
    const agentId = "11111111-1111-4111-8111-111111111111";
    const operationId = "22222222-2222-4222-8222-222222222222";
    const token = issueProvisionCallbackToken({ agentId, operationId })!;
    const initialRow = {
      id: agentId,
      user_id: "user-1",
      type: "codex",
      status: "provisioning",
      vmid: null,
      operation_id: operationId,
      operation_kind: "provision",
      created_at: new Date(Date.now() - 10_000).toISOString(),
      operation_payload: {},
    };
    const refreshedRow = {
      ...initialRow,
      vmid: 942,
      operation_payload: {
        stage: "ready",
        container_ready_at: "2027-01-02T05:00:00.000Z",
      },
    };

    supabaseAdmin.rpc = jest.fn()
      .mockResolvedValueOnce({
        data: [{
          operation_payload: { stage: "guest_ssh_wait", container_ready_at: "2027-01-02T05:00:00.000Z" },
          container_ready_newly_marked: true,
        }],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{
          operation_payload: { stage: "ready", container_ready_at: "2027-01-02T05:00:00.000Z" },
          container_ready_newly_marked: false,
        }],
        error: null,
      });

    try {
      // 1. First post-cloud-init callback via RPC emits container_ready span.
      mockMaybeSingle.mockResolvedValueOnce({ data: initialRow, error: null });
      const cloudRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "cloud_init_ready" }),
      }));
      expect(cloudRes.status).toBe(200);
      expect(cloudRes.headers.get("cache-control")).toBe("no-store");
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockScheduleWorkspaceOpenSpan).toHaveBeenCalledTimes(1);
      expect(mockScheduleWorkspaceOpenSpan).toHaveBeenCalledWith(expect.objectContaining({
        openId: operationId,
        resourceId: agentId,
        stage: "container_ready",
        outcome: "ok",
        source: "provision-callback",
        runtime: "codex",
      }));

      // 2. Ready callback via RPC re-fetches fresh agent row (picking up vmid=942) before convergence.
      mockScheduleWorkspaceOpenSpan.mockClear();
      mockMaybeSingle
        .mockResolvedValueOnce({ data: initialRow, error: null })
        .mockResolvedValueOnce({ data: refreshedRow, error: null });
      mockAdvanceProxmoxProvisionPoll.mockResolvedValueOnce({
        agent: { ...refreshedRow, status: "running" },
        stop: false,
      });

      const readyRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "ready" }),
      }));
      expect(readyRes.status).toBe(200);
      expect((await readyRes.json()).data.converged).toBe(true);
      expect(mockScheduleWorkspaceOpenSpan).not.toHaveBeenCalled();
      expect(mockAdvanceProxmoxProvisionPoll).toHaveBeenCalledWith(
        "user-1",
        refreshedRow,
        expect.any(Function),
        { bypassCallbackThrottle: true },
      );
      expect(mockSelectEq).toHaveBeenCalledWith("id", agentId);
      expect(mockSelectEq).toHaveBeenCalledWith("operation_id", operationId);
      expect(mockSelectEq).toHaveBeenCalledWith("operation_kind", "provision");
    } finally {
      delete supabaseAdmin.rpc;
    }
  });

  it("rejects oversized callback payloads above 4KB with 413 before parsing", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const req = new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "vm_booting", pad: "a".repeat(5_000) }),
    });
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["standby_guest_attested", "guest_ssh_wait"],
    ["encrypted_workspace_mounted", "installing_base"],
    ["lockdown_verified", "starting_tunnel"],
  ] as const)("maps host launch stage %s to %s without stamping container_ready_at", async (rawStage, expectedStage) => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      status: "provisioning",
      operation_id: "op-1",
      operation_kind: "provision",
      operation_payload: {},
    };
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });

    const res = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: rawStage }),
    }));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ ok: true, stage: expectedStage, converged: false });
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_payload: expect.not.objectContaining({ container_ready_at: expect.anything() }),
      }),
    );
  });

  it("triggers immediate convergence when stage is failed", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      status: "provisioning",
      operation_id: "op-1",
      operation_kind: "provision",
      operation_payload: {},
    };
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockAdvanceProxmoxProvisionPoll.mockResolvedValueOnce({
      agent: { ...row, status: "error" },
      stop: false,
    });

    const res = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "failed" }),
    }));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ ok: true, stage: "failed", converged: true });
    expect(mockAdvanceProxmoxProvisionPoll).toHaveBeenCalledWith(
      "user-1",
      row,
      expect.any(Function),
      { bypassCallbackThrottle: true },
    );
    expect(mockAfterResponse).not.toHaveBeenCalled();
  });

  it("schedules single-flight post-ready seeds after response when ready converges to running", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      type: "codex",
      status: "provisioning",
      ip: "10.253.0.42",
      operation_id: "op-1",
      operation_kind: "provision",
      bootstrapped_at: null,
      bankr_skills_seeded_at: null,
      operation_payload: {},
    };
    const runningRow = { ...row, status: "running", operation_id: null, operation_kind: null };
    const execCtx = { kind: "managed", host: "pve-test", env: { PROXMOX_NODE: "pve-test" } };
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockResolveHivraAgentExecutionContext.mockResolvedValueOnce(execCtx);
    mockRunAgentPostReadySeedsOnce.mockResolvedValueOnce(true);
    mockAdvanceProxmoxProvisionPoll.mockImplementationOnce(async (_uid, _agent, getCtx) => {
      await getCtx();
      return { agent: runningRow, stop: false };
    });

    const res = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "ready" }),
    }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.converged).toBe(true);
    expect(mockAfterResponse).toHaveBeenCalledTimes(1);
    expect(mockAfterResponse.mock.calls[0][1]).toMatchObject({
      failureType: "provision_callback_post_ready_seed_failed",
      agentId: "agent-1",
      operationId: "op-1",
    });

    // Running the scheduled background callback re-reads the latest DB row and
    // reuses the memoized execution context.
    mockMaybeSingle.mockResolvedValueOnce({ data: runningRow, error: null });
    await (mockAfterResponse.mock.calls[0][0] as () => Promise<void>)();
    expect(mockResolveHivraAgentExecutionContext).toHaveBeenCalledTimes(1);
    expect(mockRunAgentPostReadySeedsOnce).toHaveBeenCalledWith(runningRow, "user-1", execCtx);

    // If a concurrent poll already stamped seeds (or DELETE marked desired_state=deleted)
    // before runAfterResponse executes, re-running skips SSH seeding cleanly.
    mockRunAgentPostReadySeedsOnce.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({
      data: {
        ...runningRow,
        bootstrapped_at: "2027-01-02T05:00:05.000Z",
        bankr_skills_seeded_at: "2027-01-02T05:00:06.000Z",
      },
      error: null,
    });
    await (mockAfterResponse.mock.calls[0][0] as () => Promise<void>)();
    expect(mockRunAgentPostReadySeedsOnce).not.toHaveBeenCalled();

    mockMaybeSingle.mockResolvedValueOnce({
      data: { ...runningRow, desired_state: "deleted" },
      error: null,
    });
    await (mockAfterResponse.mock.calls[0][0] as () => Promise<void>)();
    expect(mockRunAgentPostReadySeedsOnce).not.toHaveBeenCalled();
  });

  it("skips scheduling post-ready seeds when poll.stop is true or desired_state is deleted", async () => {
    const token = issueProvisionCallbackToken({ agentId: "agent-1", operationId: "op-1" })!;
    const row = {
      id: "agent-1",
      user_id: "user-1",
      type: "codex",
      status: "provisioning",
      ip: "10.253.0.42",
      operation_id: "op-1",
      operation_kind: "provision",
      bootstrapped_at: null,
      bankr_skills_seeded_at: null,
      operation_payload: {},
    };

    // Case 1: callback lost completeHivraAgentRunning race -> stop: true
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockAdvanceProxmoxProvisionPoll.mockResolvedValueOnce({
      agent: { ...row, status: "running", desired_state: "running" },
      stop: true,
    });
    const lostRaceRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "ready" }),
    }));
    expect(lostRaceRes.status).toBe(200);
    expect(mockAfterResponse).not.toHaveBeenCalled();

    // Case 2: row marked for deletion -> desired_state: "deleted"
    mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockUpdateSelectMaybeSingle.mockResolvedValueOnce({ data: row, error: null });
    mockAdvanceProxmoxProvisionPoll.mockResolvedValueOnce({
      agent: { ...row, status: "running", desired_state: "deleted" },
      stop: false,
    });
    const deletedRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
      method: "POST",
      headers: { "x-hivra-callback-token": `${token}` },
      body: JSON.stringify({ agentId: "agent-1", operationId: "op-1", stage: "ready" }),
    }));
    expect(deletedRes.status).toBe(200);
    expect(mockAfterResponse).not.toHaveBeenCalled();
  });

  it("bails out without converging when scoped RPC re-read returns null or errors, and bypasses throttle on out-of-order stage", async () => {
    const { supabaseAdmin } = jest.requireMock("@/lib/supabase") as {
      supabaseAdmin: { rpc?: jest.Mock };
    };
    const agentId = "11111111-1111-4111-8111-111111111111";
    const operationId = "22222222-2222-4222-8222-222222222222";
    const token = issueProvisionCallbackToken({ agentId, operationId })!;
    const initialRow = {
      id: agentId,
      user_id: "user-1",
      type: "codex",
      status: "provisioning",
      vmid: 942,
      operation_id: operationId,
      operation_kind: "provision",
      operation_payload: {},
    };
    supabaseAdmin.rpc = jest.fn().mockResolvedValue({
      data: [{ operation_payload: { stage: "ready" }, container_ready_newly_marked: false }],
      error: null,
    });

    try {
      // Scoped re-read returns null (operation superseded by a newer restart/resize) -> must not fall back to updatedAgent.
      mockMaybeSingle
        .mockResolvedValueOnce({ data: initialRow, error: null })
        .mockResolvedValueOnce({ data: null, error: null });
      const supersededRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "ready" }),
      }));
      expect(supersededRes.status).toBe(200);
      expect((await supersededRes.json()).data.converged).toBe(false);
      expect(mockAdvanceProxmoxProvisionPoll).not.toHaveBeenCalled();

      // Scoped re-read errors -> must not fall back to updatedAgent.
      mockMaybeSingle
        .mockResolvedValueOnce({ data: initialRow, error: null })
        .mockResolvedValueOnce({ data: null, error: { message: "transient db error" } });
      const errorRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "ready" }),
      }));
      expect(errorRes.status).toBe(200);
      expect((await errorRes.json()).data.converged).toBe(false);
      expect(mockAdvanceProxmoxProvisionPoll).not.toHaveBeenCalled();

      // Out-of-order host callback overwrote operation_payload.stage with fresh starting_tunnel -> still passes bypassCallbackThrottle: true.
      const outOfOrderRow = {
        ...initialRow,
        operation_payload: {
          stage: "starting_tunnel",
          stage_updated_at: new Date().toISOString(),
        },
      };
      mockMaybeSingle
        .mockResolvedValueOnce({ data: initialRow, error: null })
        .mockResolvedValueOnce({ data: outOfOrderRow, error: null });
      mockAdvanceProxmoxProvisionPoll.mockResolvedValueOnce({
        agent: { ...outOfOrderRow, status: "running" },
        stop: false,
      });
      const outOfOrderRes = await POST(new NextRequest("https://example.test/api/hivra/internal/provision-callback", {
        method: "POST",
        headers: { "x-hivra-callback-token": `${token}` },
        body: JSON.stringify({ agentId, operationId, stage: "ready" }),
      }));
      expect(outOfOrderRes.status).toBe(200);
      expect((await outOfOrderRes.json()).data.converged).toBe(true);
      expect(mockAdvanceProxmoxProvisionPoll).toHaveBeenCalledWith(
        "user-1",
        outOfOrderRow,
        expect.any(Function),
        { bypassCallbackThrottle: true },
      );
    } finally {
      delete supabaseAdmin.rpc;
    }
  });
});
