/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockCaptureWakeEvent = jest.fn();
jest.mock("@/lib/telemetry/wake-events", () => ({
  captureWakeEvent: (...args: unknown[]) => mockCaptureWakeEvent(...args),
}));

const mockRunPendingPromptSweep = jest.fn();
const mockRecordCronHeartbeat = jest.fn();
jest.mock("@/lib/recovery/pending-prompt-sweep", () => ({
  PENDING_PROMPT_CRON_NAME: "expire-pending-prompts",
  runPendingPromptSweep: (...args: unknown[]) => mockRunPendingPromptSweep(...args),
}));
jest.mock("@/lib/cron-heartbeat", () => ({
  recordCronHeartbeat: (...args: unknown[]) => mockRecordCronHeartbeat(...args),
}));

const mockSupabaseFrom = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
  },
}));

const mockVerifyBrainAccessToken = jest.fn();
const mockAuthorizeMeshAction = jest.fn();
const mockEnqueueMeshMessage = jest.fn();
jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: (authHeader: string | null) => {
    const h = authHeader || "";
    return h.startsWith("Bearer ") ? h.slice(7) : null;
  },
  verifyBrainAccessToken: (...args: unknown[]) => mockVerifyBrainAccessToken(...args),
}));
jest.mock("@/lib/agent-network/mesh-store", () => ({
  listMeshInbox: jest.fn(),
  authorizeMeshAction: (...args: unknown[]) => mockAuthorizeMeshAction(...args),
  enqueueMeshMessage: (...args: unknown[]) => mockEnqueueMeshMessage(...args),
  MESH_VALID_DELIVERY_MODES: ["inbox", "wake", "broadcast"],
  MESH_VALID_KINDS: ["ask", "reply", "status", "alert", "note"],
}));
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: class AgentNetworkError extends Error {
    status: number;
    constructor(msg: string, status = 400) {
      super(msg);
      this.status = status;
    }
  },
  createSupabaseAuthzStore: () => ({}),
}));

import { GET as getWakeStatus } from "@/app/api/instances/[id]/wake/route";
import { GET as getExpirePendingPrompts } from "@/app/api/cron/expire-pending-prompts/route";
import { POST as postMeshMessage } from "@/app/api/agent-network/mesh/messages/route";
import { POST as postSelfHostLogout } from "@/app/api/self-host/auth/logout/route";

describe("Wave 16c API route hardening", () => {
  const prevCronSecret = process.env.CRON_SECRET;
  const prevAuthMode = process.env.HIVRA_AUTH_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "test-cron-secret";
    mockAuth.mockResolvedValue({ userId: "user-123" });
  });

  afterAll(() => {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevAuthMode === undefined) delete process.env.HIVRA_AUTH_MODE;
    else process.env.HIVRA_AUTH_MODE = prevAuthMode;
  });

  test("instances/[id]/wake does not emit bogus elapsed_ms=0 when elapsed_ms query param is omitted", async () => {
    const chain = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      neq: jest.fn().mockReturnThis(),
      is: jest.fn().mockReturnThis(),
      not: jest.fn().mockReturnThis(),
      single: jest.fn().mockResolvedValue({
        data: { id: "inst-1", status: "running", lifecycle_state: "running", paused_reason: null, gateway_url: null },
        error: null,
      }),
    };
    mockSupabaseFrom.mockReturnValue(chain);

    const req = new NextRequest("https://example.test/api/instances/inst-1/wake?wake_id=wake-1", {
      headers: { "sec-fetch-site": "same-origin" },
    });
    const res = await getWakeStatus(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(200);
    expect(mockCaptureWakeEvent).toHaveBeenCalledWith(
      "wake_succeeded",
      expect.objectContaining({ properties: {} }),
    );
  });

  test("instances/[id]/wake returns 500 on non-PGRST116 DB error instead of 404", async () => {
    const chain = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      neq: jest.fn().mockReturnThis(),
      is: jest.fn().mockReturnThis(),
      not: jest.fn().mockReturnThis(),
      single: jest.fn().mockResolvedValue({
        data: null,
        error: { code: "08006", message: "connection failure" },
      }),
    };
    mockSupabaseFrom.mockReturnValue(chain);

    const req = new NextRequest("https://example.test/api/instances/inst-1/wake");
    const res = await getWakeStatus(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(500);
  });

  test("cron/expire-pending-prompts ignores omitted limit and masks internal 500 error", async () => {
    mockRunPendingPromptSweep.mockResolvedValueOnce({ expired: 0 });
    const reqOk = new NextRequest("https://example.test/api/cron/expire-pending-prompts", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const resOk = await getExpirePendingPrompts(reqOk);
    expect(resOk.status).toBe(200);
    expect(mockRunPendingPromptSweep).toHaveBeenCalledWith({ limit: undefined, dryRun: false });

    mockRunPendingPromptSweep.mockRejectedValueOnce(new Error("SENSITIVE_SQL_DETAILS"));
    const reqErr = new NextRequest("https://example.test/api/cron/expire-pending-prompts", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const resErr = await getExpirePendingPrompts(reqErr);
    expect(resErr.status).toBe(500);
    const body = await resErr.json();
    expect(JSON.stringify(body)).not.toContain("SENSITIVE_SQL_DETAILS");
  });

  test("agent-network/mesh/messages SM-M6 fails closed on Supabase error object and downgrades wake to inbox", async () => {
    mockVerifyBrainAccessToken.mockReturnValue({
      ok: true,
      claims: { orgId: "00000000-0000-4000-8000-000000000010", principalId: "00000000-0000-4000-8000-000000000011" },
    });
    mockAuthorizeMeshAction.mockResolvedValue({ allow: true });
    mockSupabaseFrom.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: null, error: { message: "transient db error" } }),
    });
    mockEnqueueMeshMessage.mockResolvedValue({ id: "msg-1" });

    const req = new NextRequest("https://example.test/api/agent-network/mesh/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to_principal_id: "00000000-0000-4000-8000-000000000012",
        from_peer_id: "spoofed-local-sender",
        to_peer_id: "local:laptop-1",
        delivery_mode: "wake",
        kind: "ask",
        subject: "ping",
        body: "hello",
      }),
    });
    const res = await postMeshMessage(req);
    expect(res.status).toBe(201);
    expect(mockEnqueueMeshMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deliveryMode: "inbox" }),
    );
  });

  test("self-host/auth/logout sets Cache-Control: no-store and masks 503 internal error", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const req = new Request("http://localhost:3000/api/self-host/auth/logout", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    });
    const res = await postSelfHostLogout(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    process.env.HIVRA_AUTH_MODE = "clerk";
    const resErr = await postSelfHostLogout(req);
    expect(resErr.status).toBe(503);
    expect(resErr.headers.get("cache-control")).toBe("no-store");
    const body = await resErr.json();
    expect(body.error).toBe("Local authentication is unavailable.");
  });
});
