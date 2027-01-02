/** @jest-environment node */
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockSingle = jest.fn();
const mockIs = jest.fn();
const mockNot = jest.fn();
const mockCaptureWakeEvent = jest.fn();
const mockScheduleSpan = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: jest.fn(() => ({
            is: (...args: unknown[]) => {
              mockIs(...args);
              return {
                not: (...notArgs: unknown[]) => {
                  mockNot(...notArgs);
                  return { single: () => mockSingle() };
                },
              };
            },
          })),
        })),
      })),
    })),
  },
}));

jest.mock("@/lib/telemetry/wake-events", () => ({
  captureWakeEvent: (...args: unknown[]) => mockCaptureWakeEvent(...args),
}));

jest.mock("@/lib/telemetry/workspace-open-latency", () => ({
  ...jest.requireActual("@/lib/telemetry/workspace-open-latency"),
  scheduleWorkspaceOpenSpan: (...args: unknown[]) => mockScheduleSpan(...args),
}));

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

jest.mock("@/lib/ops-events", () => ({
  reportOpsEvent: jest.fn(),
  sanitizeOpsMetadata: jest.fn((value: Record<string, unknown>) => value),
}));

import { GET } from "../route";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";

const INSTANCE_ID = "11111111-1111-4111-8111-111111111111";
const OPEN_ID = "22222222-2222-4222-8222-222222222222";
const routeParams = { params: Promise.resolve({ id: "inst-123" }) };

function mockInstanceRow(row: Record<string, unknown> | null) {
  mockSingle.mockResolvedValue({
    data: row,
    error: row ? null : { code: "PGRST116" },
  });
}

function wakeRequest(query = "", headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) {
  return new NextRequest(`http://localhost/api/instances/inst-123/wake${query}`, { headers });
}

describe("GET /api/instances/[id]/wake", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetRateLimitStoreForTest();
    mockAuth.mockResolvedValue({ userId: "user_123" });
  });

  it("401s when unauthenticated", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const response = await GET(wakeRequest(), routeParams);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
  });

  it("404s when the instance is missing or owned by someone else", async () => {
    mockInstanceRow(null);
    const response = await GET(wakeRequest(), routeParams);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("reports a parked instance as wakeable with its box URL", async () => {
    mockInstanceRow({
      id: "inst-123",
      status: "stopped",
      lifecycle_state: "active",
      paused_reason: "inactivity",
      gateway_url: "https://abc123.agents.hermesos.cloud",
      backend: "proxmox",
    });
    const response = await GET(wakeRequest(), routeParams);
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.data).toMatchObject({
      status: "stopped",
      running: false,
      wakeable: true,
      boxUrl: "https://abc123.agents.hermesos.cloud",
    });
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("does not mark transitional states as wakeable", async () => {
    mockInstanceRow({
      id: "inst-123",
      status: "provisioning",
      lifecycle_state: "active",
      paused_reason: null,
      gateway_url: "https://abc123.agents.hermesos.cloud",
      backend: "proxmox",
    });
    const response = await GET(wakeRequest(), routeParams);
    const json = await response.json();
    expect(json.data.wakeable).toBe(false);
  });

  it("emits wake_succeeded (deduped by non-UUID wake_id) without emitting wake_instance or x-hivra-open-id", async () => {
    mockInstanceRow({
      id: "inst-123",
      status: "running",
      lifecycle_state: "active",
      paused_reason: null,
      gateway_url: "https://abc123.agents.hermesos.cloud",
      backend: "proxmox",
    });
    const response = await GET(wakeRequest("?wake_id=wk-42&elapsed_ms=71000"), routeParams);
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(response.headers.get("x-hivra-open-id")).toBeNull();
    expect(json.data).toMatchObject({ running: true, wakeable: false });
    expect(mockCaptureWakeEvent).toHaveBeenCalledTimes(1);
    expect(mockCaptureWakeEvent).toHaveBeenCalledWith("wake_succeeded", {
      userId: "user_123",
      instanceId: "inst-123",
      wakeId: "wk-42",
      source: "wake_page",
      properties: { elapsed_ms: 71000 },
    });
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("does not emit wake_succeeded without a wake_id (plain status check)", async () => {
    mockInstanceRow({
      id: "inst-123",
      status: "running",
      lifecycle_state: "active",
      paused_reason: null,
      gateway_url: "https://abc123.agents.hermesos.cloud",
      backend: "proxmox",
    });
    await GET(wakeRequest(), routeParams);
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("does not emit wake_succeeded while still waking (running=false)", async () => {
    mockInstanceRow({
      id: "inst-123",
      status: "provisioning",
      lifecycle_state: "active",
      paused_reason: null,
      gateway_url: "https://abc123.agents.hermesos.cloud",
      backend: "proxmox",
    });
    await GET(wakeRequest("?wake_id=wk-42"), routeParams);
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("blocks telemetry on same-site, cross-site, and headerless GETs, enforces soft-delete filters, and allows same-origin UUID spans", async () => {
    mockInstanceRow({
      id: INSTANCE_ID,
      status: "running",
      lifecycle_state: "running",
      paused_reason: null,
      gateway_url: "https://box-1.hermesos.cloud",
      backend: "proxmox",
    });

    // 1. Same-site subresource GET blocked.
    const sameSiteReq = new NextRequest(
      `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&open_id=${OPEN_ID}&elapsed_ms=86400000`,
      { headers: { "sec-fetch-site": "same-site" } },
    );
    const sameSiteRes = await GET(sameSiteReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(sameSiteRes.status).toBe(200);
    expect(sameSiteRes.headers.get("cache-control")).toBe("no-store, private");
    expect(mockIs).toHaveBeenCalledWith("deleted_at", null);
    expect(mockNot).toHaveBeenCalledWith("status", "in", '("deleted","scheduled_for_deletion")');
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();

    // 2. Cookie-bearing headerless GET (no Sec-Fetch-Site / Origin / Referer) fails closed.
    const headerlessReq = new NextRequest(
      `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&open_id=${OPEN_ID}&elapsed_ms=1250`,
      { headers: { cookie: "__session=fixture" } },
    );
    const headerlessRes = await GET(headerlessReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(headerlessRes.status).toBe(200);
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();

    // 3. Same-origin GET emits both wake_succeeded and wake_instance span with clamped elapsed_ms.
    const sameOriginReq = new NextRequest(
      `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&open_id=${OPEN_ID}&elapsed_ms=999999999`,
      { headers: { "sec-fetch-site": "same-origin" } },
    );
    const okRes = await GET(sameOriginReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store, private");
    expect(okRes.headers.get("x-hivra-open-id")).toBe(OPEN_ID);
    expect(mockCaptureWakeEvent).toHaveBeenCalledWith("wake_succeeded", expect.objectContaining({
      properties: { elapsed_ms: 86_400_000, open_id: OPEN_ID },
    }));
    expect(mockScheduleSpan).toHaveBeenCalledWith(expect.objectContaining({
      openId: OPEN_ID,
      stage: "wake_instance",
      durationMs: 86_400_000,
    }));
  });

  it("validates Referer against proxy-aware public origins when sec-fetch-site is absent", async () => {
    mockInstanceRow({
      id: INSTANCE_ID,
      status: "running",
      lifecycle_state: "running",
      paused_reason: null,
      gateway_url: "https://box-1.hermesos.cloud",
      backend: "proxmox",
    });

    const proxiedReq = new NextRequest(
      `http://127.0.0.1:3000/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&elapsed_ms=1500`,
      {
        headers: {
          host: "canary.hermesos.cloud",
          "x-forwarded-proto": "https",
          referer: `https://canary.hermesos.cloud/wake/${INSTANCE_ID}`,
        },
      },
    );
    const okRes = await GET(proxiedReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(okRes.status).toBe(200);
    expect(mockCaptureWakeEvent).toHaveBeenCalledTimes(1);
    expect(mockScheduleSpan).toHaveBeenCalledTimes(1);

    mockCaptureWakeEvent.mockClear();
    mockScheduleSpan.mockClear();

    const foreignRefererReq = new NextRequest(
      `http://127.0.0.1:3000/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&elapsed_ms=1500`,
      {
        headers: {
          host: "canary.hermesos.cloud",
          "x-forwarded-proto": "https",
          referer: "https://box-1.hermesos.cloud/evil",
        },
      },
    );
    const blockedRes = await GET(foreignRefererReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(blockedRes.status).toBe(200);
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();
  });

  it("rate-limits repeated wake_succeeded and wake_instance writes per user", async () => {
    mockInstanceRow({
      id: INSTANCE_ID,
      status: "running",
      lifecycle_state: "running",
      paused_reason: null,
      gateway_url: "https://box-1.hermesos.cloud",
      backend: "proxmox",
    });

    for (let i = 0; i < 32; i++) {
      await GET(
        new NextRequest(
          `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=wk-${i}&open_id=${OPEN_ID}&elapsed_ms=500`,
          { headers: { "sec-fetch-site": "same-origin" } },
        ),
        { params: Promise.resolve({ id: INSTANCE_ID }) },
      );
    }

    expect(mockCaptureWakeEvent).toHaveBeenCalledTimes(30);
    expect(mockScheduleSpan).toHaveBeenCalledTimes(30);
  });
});
