import { NextRequest } from "next/server";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";

const mockAuth = jest.fn();
const mockScanActionablePackageCves = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/security/cve-scanner", () => ({
  scanActionablePackageCves: (...args: unknown[]) => mockScanActionablePackageCves(...args),
}));

import { POST } from "../route";

describe("POST /api/infrastructure/host-security-scan rate limiting", () => {
  const prevAuthMode = process.env.HIVRA_AUTH_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    resetRateLimitStoreForTest();
    process.env.HIVRA_AUTH_MODE = "clerk";
    mockScanActionablePackageCves.mockResolvedValue([
      {
        packageName: "openssl",
        installedVersion: "3.0.11-1",
        candidateVersion: "3.0.13-1",
        advisories: [{ id: "CVE-2026-0001", summary: "Test advisory" }],
      },
    ]);
  });

  afterEach(() => {
    resetRateLimitStoreForTest();
  });

  afterAll(() => {
    if (prevAuthMode === undefined) {
      delete process.env.HIVRA_AUTH_MODE;
    } else {
      process.env.HIVRA_AUTH_MODE = prevAuthMode;
    }
  });

  function makeScanRequest(body: Record<string, unknown>) {
    return new NextRequest("http://127.0.0.1:3000/api/infrastructure/host-security-scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  it("enforces per-user rate limiting before outbound OSV lookups", async () => {
    mockAuth.mockResolvedValue({ userId: "user-scan-ratelimit-1" });
    const payload = {
      ecosystem: "Debian:12",
      packageUpdates: [
        { name: "openssl", installedVersion: "3.0.11-1", candidateVersion: "3.0.13-1" },
      ],
    };

    for (let i = 0; i < 15; i += 1) {
      const res = await POST(makeScanRequest(payload));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(mockScanActionablePackageCves).toHaveBeenCalledTimes(15);

    const limitedRes = await POST(makeScanRequest(payload));
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get("Retry-After")).toBeTruthy();
    expect(limitedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mockScanActionablePackageCves).toHaveBeenCalledTimes(15);
  });

  it("isolates rate limit buckets per authenticated user", async () => {
    const payload = {
      ecosystem: "Debian:12",
      packageUpdates: [
        { name: "openssl", installedVersion: "3.0.11-1", candidateVersion: "3.0.13-1" },
      ],
    };

    mockAuth.mockResolvedValue({ userId: "user-scan-ratelimit-a" });
    for (let i = 0; i < 15; i += 1) {
      expect((await POST(makeScanRequest(payload))).status).toBe(200);
    }
    expect((await POST(makeScanRequest(payload))).status).toBe(429);

    mockAuth.mockResolvedValue({ userId: "user-scan-ratelimit-b" });
    const res = await POST(makeScanRequest(payload));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { actionableCves: Array<{ packageName: string }> };
    expect(data.actionableCves).toHaveLength(1);
    expect(data.actionableCves[0]?.packageName).toBe("openssl");
  });
});
