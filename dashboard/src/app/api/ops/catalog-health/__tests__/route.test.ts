/** @jest-environment node */
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockCurrentUser = jest.fn();
const mockIsOpsAdminUser = jest.fn();
const mockFetchCatalogHealthReport = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
  currentUser: (...args: unknown[]) => mockCurrentUser(...args),
}));

jest.mock("@/lib/ops-access", () => ({
  isOpsAdminUser: (...args: unknown[]) => mockIsOpsAdminUser(...args),
  verifiedPrimaryEmailOf: () => "ops@example.test",
}));

jest.mock("@/lib/ops-catalog-health", () => {
  const actual = jest.requireActual("@/lib/ops-catalog-health");
  return {
    ...actual,
    fetchCatalogHealthReport: (...args: unknown[]) => mockFetchCatalogHealthReport(...args),
  };
});

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

import { GET } from "../route";

describe("GET /api/ops/catalog-health", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const res = await GET(new NextRequest("http://localhost/api/ops/catalog-health"));
    expect(res.status).toBe(401);
  });

  it("returns 403 when authenticated user is not an ops admin", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockCurrentUser.mockResolvedValue({ id: "user_1" });
    mockIsOpsAdminUser.mockReturnValue(false);
    const res = await GET(new NextRequest("http://localhost/api/ops/catalog-health"));
    expect(res.status).toBe(403);
  });

  it("returns 200 with report for ops admin and honors window param", async () => {
    mockAuth.mockResolvedValue({ userId: "user_admin" });
    mockCurrentUser.mockResolvedValue({ id: "user_admin" });
    mockIsOpsAdminUser.mockReturnValue(true);
    mockFetchCatalogHealthReport.mockResolvedValue({
      report: {
        window: "24h",
        sinceIso: "2026-11-30T12:00:00.000Z",
        generatedAt: "2026-12-01T12:00:00.000Z",
        summary: { registeredCount: 84, certifiedCount: 77, failingAppCount: 0 },
        failingApps: [],
        recentFailures: [],
        apps: [],
      },
      error: null,
    });

    const res = await GET(new NextRequest("http://localhost/api/ops/catalog-health?window=24h"));
    expect(res.status).toBe(200);
    expect(mockFetchCatalogHealthReport).toHaveBeenCalledWith("24h");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report.summary.registeredCount).toBe(84);
  });
});
