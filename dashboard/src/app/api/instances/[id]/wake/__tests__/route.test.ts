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

import { GET } from "../route";

const INSTANCE_ID = "11111111-1111-4111-8111-111111111111";
const OPEN_ID = "22222222-2222-4222-8222-222222222222";

describe("GET /api/instances/[id]/wake", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockSingle.mockResolvedValue({
      data: {
        id: INSTANCE_ID,
        status: "running",
        lifecycle_state: "running",
        paused_reason: null,
        gateway_url: "https://box-1.hermesos.cloud",
        backend: "proxmox",
      },
      error: null,
    });
  });

  it("blocks telemetry writes on same-site/cross-site GETs, sets Cache-Control: no-store, private, and enforces soft-delete filters", async () => {
    const crossSiteReq = new NextRequest(
      `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&open_id=${OPEN_ID}&elapsed_ms=86400000`,
      { headers: { "sec-fetch-site": "same-site" } },
    );
    const crossRes = await GET(crossSiteReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(crossRes.status).toBe(200);
    expect(crossRes.headers.get("cache-control")).toBe("no-store, private");
    expect(mockIs).toHaveBeenCalledWith("deleted_at", null);
    expect(mockNot).toHaveBeenCalledWith("status", "in", '("deleted","scheduled_for_deletion")');
    expect(mockCaptureWakeEvent).not.toHaveBeenCalled();
    expect(mockScheduleSpan).not.toHaveBeenCalled();

    const sameOriginReq = new NextRequest(
      `https://canary.hermesos.cloud/api/instances/${INSTANCE_ID}/wake?wake_id=${OPEN_ID}&open_id=${OPEN_ID}&elapsed_ms=1250`,
      { headers: { "sec-fetch-site": "same-origin" } },
    );
    const okRes = await GET(sameOriginReq, { params: Promise.resolve({ id: INSTANCE_ID }) });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store, private");
    expect(okRes.headers.get("x-hivra-open-id")).toBe(OPEN_ID);
    expect(mockCaptureWakeEvent).toHaveBeenCalledTimes(1);
    expect(mockScheduleSpan).toHaveBeenCalledWith(expect.objectContaining({
      openId: OPEN_ID,
      stage: "wake_instance",
      durationMs: 1250,
    }));
  });
});
