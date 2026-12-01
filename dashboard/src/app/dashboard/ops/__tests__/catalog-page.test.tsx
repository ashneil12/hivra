/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";

const mockAuth = jest.fn();
const mockProtect = jest.fn();
const mockCurrentUser = jest.fn();
const mockRedirect = jest.fn();
const mockIsOpsAdminUser = jest.fn();
const mockFetchCatalogHealthReport = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: Object.assign((...args: unknown[]) => mockAuth(...args), {
    protect: (...args: unknown[]) => mockProtect(...args),
  }),
  currentUser: (...args: unknown[]) => mockCurrentUser(...args),
}));

jest.mock("next/navigation", () => ({
  redirect: (...args: unknown[]) => mockRedirect(...args),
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

import OpsCatalogHealthPage from "../catalog/page";

describe("OpsCatalogHealthPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockProtect.mockResolvedValue(undefined);
    mockCurrentUser.mockResolvedValue({ id: "user_1" });
  });

  it("redirects non-admin users to /dashboard", async () => {
    mockIsOpsAdminUser.mockReturnValue(false);
    const out = await OpsCatalogHealthPage({});
    expect(out).toBeNull();
    expect(mockRedirect).toHaveBeenCalledWith("/dashboard");
  });

  it("renders the catalog launch monitor for ops admins", async () => {
    mockIsOpsAdminUser.mockReturnValue(true);
    mockFetchCatalogHealthReport.mockResolvedValue({
      report: {
        window: "7d",
        sinceIso: "2026-11-24T12:00:00.000Z",
        generatedAt: "2026-12-01T12:00:00.000Z",
        summary: {
          registeredCount: 84,
          certifiedCount: 77,
          uncertifiedCount: 7,
          totalLaunches: 12,
          succeededLaunches: 11,
          failedLaunches: 1,
          stuckLaunches: 0,
          inProgressLaunches: 0,
          overallPassRatePct: 92,
          failingAppCount: 1,
          githubByoLaunches: 2,
          githubByoFailed: 0,
          opsFailureEvents: 0,
        },
        failingApps: [
          {
            appId: "memos",
            name: "Memos",
            category: "app",
            certificationStatus: "certified",
            attempts: 2,
            succeeded: 1,
            failed: 1,
            stuck: 0,
            inProgress: 0,
            passRatePct: 50,
            medianBootSeconds: 82,
            lastError: "Health probe timed out",
            lastFailureAt: "2026-12-01T10:00:00.000Z",
            hosts: ["node-1"],
            opsErrorCount: 0,
          },
        ],
        recentFailures: [],
        apps: [],
      },
      error: null,
    });

    const el = await OpsCatalogHealthPage({ searchParams: Promise.resolve({ window: "7d" }) });
    render(el!);
    expect(screen.getByText("App launch monitor.")).toBeInTheDocument();
    expect(screen.getByText("Apps needing attention (1)")).toBeInTheDocument();
    expect(screen.getByText("Health probe timed out")).toBeInTheDocument();
  });
});
