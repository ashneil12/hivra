/** @jest-environment node */
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockRateLimit = jest.fn();
const mockMaybeSingle = jest.fn();
const mockScheduleSpan = jest.fn();
const mockFrom = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: (...args: unknown[]) => mockRateLimit(...args),
  getIP: () => "127.0.0.1",
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

jest.mock("@/lib/telemetry/workspace-open-latency", () => ({
  scheduleWorkspaceOpenSpan: (...args: unknown[]) => mockScheduleSpan(...args),
}));

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import { POST } from "../route";

const ORIGIN = "https://canary.hermesos.cloud";
const OPEN_ID = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";

const VALID_PAYLOAD = {
  openId: OPEN_ID,
  resourceKind: "hivra_agent",
  resourceId: RESOURCE_ID,
  stage: "readiness_probe",
  outcome: "ok",
  durationMs: 245,
  detail: {
    readiness_state: "native_connected",
    from_wake_overlap: false,
  },
};

function makeRequest(
  body: unknown = VALID_PAYLOAD,
  headers: Record<string, string> = {},
  query = "",
) {
  return new NextRequest(`${ORIGIN}/api/telemetry/workspace-open${query}`, {
    method: "POST",
    headers: {
      host: "canary.hermesos.cloud",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/telemetry/workspace-open", () => {
  const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = ORIGIN;
    mockAuth.mockResolvedValue({ userId: "user-owner" });
    mockRateLimit.mockReturnValue({ success: true });
    mockMaybeSingle.mockResolvedValue({
      data: { id: RESOURCE_ID, type: "claude-code" },
      error: null,
    });
    mockFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            neq: () => ({
              maybeSingle: () => mockMaybeSingle(),
            }),
            is: () => ({
              not: () => ({
                maybeSingle: () => mockMaybeSingle(),
              }),
            }),
          }),
        }),
      }),
    }));
  });

  afterAll(() => {
    if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
  });

  it("enforces auth, same-origin, rate-limit, strict JSON, and body limits", async () => {
    mockAuth.mockResolvedValueOnce({ userId: null });
    expect((await POST(makeRequest())).status).toBe(401);

    expect(
      (await POST(makeRequest(VALID_PAYLOAD, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status,
    ).toBe(403);
    expect((await POST(makeRequest(VALID_PAYLOAD, {}, "?token=x"))).status).toBe(403);

    mockRateLimit.mockReturnValueOnce({ success: false, retryAfterMs: 1000 });
    expect((await POST(makeRequest())).status).toBe(429);

    expect((await POST(makeRequest(VALID_PAYLOAD, { "content-type": "text/plain" }))).status).toBe(415);
    expect((await POST(makeRequest(VALID_PAYLOAD, { "content-encoding": "gzip" }))).status).toBe(415);
    expect((await POST(makeRequest(VALID_PAYLOAD, { "content-length": "2048" }))).status).toBe(413);
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("rejects server-only stages, invalid UUIDs, unknown detail keys, and unsafe values", async () => {
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, stage: "container_ready" }))).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, openId: "not-a-uuid" }))).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, detail: { note: "unknown_key" } }))).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, detail: { readiness_state: "arbitrary_string" } }))).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, detail: { readiness_state: "box-1.hermesos.cloud" } }))).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID_PAYLOAD, extraField: true }))).status).toBe(400);
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("returns 404 when the caller does not own the target resource (prevents cross-tenant injection)", async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("accepts owner-verified readiness_probe and chat_alive spans and schedules them off-critical-path", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(mockFrom).toHaveBeenCalledWith("hivra_agents");
    expect(mockScheduleSpan).toHaveBeenCalledWith({
      openId: OPEN_ID,
      resourceKind: "hivra_agent",
      resourceId: RESOURCE_ID,
      stage: "readiness_probe",
      outcome: "ok",
      durationMs: 245,
      source: "client-workspace-open",
      runtime: "claude-code",
      detail: VALID_PAYLOAD.detail,
    });

    mockScheduleSpan.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({
      data: { id: RESOURCE_ID, backend: "gateway" },
      error: null,
    });
    const chatAliveRes = await POST(
      makeRequest({
        openId: OPEN_ID,
        resourceKind: "hermes_instance",
        resourceId: RESOURCE_ID,
        stage: "chat_alive",
        outcome: "ok",
        durationMs: 680,
        detail: { load_attempt: 1, liveness_source: "postmessage" },
      }),
    );
    expect(chatAliveRes.status).toBe(202);
    expect(mockFrom).toHaveBeenCalledWith("hermes_instances");
    expect(mockScheduleSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        openId: OPEN_ID,
        resourceKind: "hermes_instance",
        stage: "chat_alive",
        durationMs: 680,
        runtime: "gateway",
      }),
    );

    // Client-supplied runtime is never persisted when DB runtime is null.
    mockScheduleSpan.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({ data: { id: RESOURCE_ID, type: null }, error: null });
    const nullRuntimeRes = await POST(makeRequest({ ...VALID_PAYLOAD, runtime: "spoofed_runtime" }));
    expect(nullRuntimeRes.status).toBe(202);
    expect(mockScheduleSpan).toHaveBeenCalledWith(expect.objectContaining({ runtime: null }));
  });
});
