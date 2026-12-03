import { GET } from "../route";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(),
  currentUser: jest.fn(),
}));

jest.mock("@/lib/ops-access", () => ({
  isOpsAdminUser: jest.fn(),
  verifiedPrimaryEmailOf: jest.fn(() => "admin@hivra.cloud"),
}));

import { auth, currentUser } from "@clerk/nextjs/server";
import { isOpsAdminUser } from "@/lib/ops-access";

const mockAuth = auth as unknown as jest.Mock;
const mockCurrentUser = currentUser as unknown as jest.Mock;
const mockIsOpsAdmin = isOpsAdminUser as unknown as jest.Mock;

describe("GET /api/ops/flags", () => {
  beforeEach(() => {
    mockAuth.mockReset();
    mockCurrentUser.mockReset();
    mockIsOpsAdmin.mockReset();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns 403 when caller is not an ops admin", async () => {
    mockAuth.mockResolvedValue({ userId: "user_123" });
    mockCurrentUser.mockResolvedValue({ id: "user_123" });
    mockIsOpsAdmin.mockReturnValue(false);
    const res = await GET();
    expect(res.status).toBe(403);
  });

  it("returns 200 with Cache-Control: no-store and flag health report for ops admins", async () => {
    mockAuth.mockResolvedValue({ userId: "user_admin" });
    mockCurrentUser.mockResolvedValue({ id: "user_admin" });
    mockIsOpsAdmin.mockReturnValue(true);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report).toHaveProperty("groups.densityAndCapacity");
    expect(Array.isArray(body.report.anomalies)).toBe(true);
  });
});
