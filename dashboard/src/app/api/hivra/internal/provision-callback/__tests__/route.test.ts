import { NextRequest } from "next/server";

const mockMaybeSingle = jest.fn();
const mockUpdateSelectMaybeSingle = jest.fn();
const mockUpdate = jest.fn();
const mockAdvanceProxmoxProvisionPoll = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          maybeSingle: mockMaybeSingle,
        })),
      })),
      update: mockUpdate,
    })),
  },
}));

jest.mock("@/lib/hivra/proxmox-provision-poll", () => ({
  advanceProxmoxProvisionPoll: (...args: unknown[]) => mockAdvanceProxmoxProvisionPoll(...args),
}));

import { POST } from "../route";
import {
  issueProvisionCallbackToken,
  verifyProvisionCallbackToken,
} from "@/lib/hivra/provision-callback";

describe("POST /api/hivra/internal/provision-callback", () => {
  const ORIGINAL_SECRET = process.env.HIVRA_PROVISION_CALLBACK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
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
});
