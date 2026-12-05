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
          select: jest.fn(() => ({
            maybeSingle: mockUpdateSelectMaybeSingle,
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
});
