jest.mock("@clerk/nextjs/server", () => ({ auth: jest.fn() }));
jest.mock("@/lib/infrastructure/home-connector", () => ({
  HomeConnectorError: class extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
  homeConnectorEnabled: jest.fn().mockReturnValue(true),
  startHomeConnectorEnrolment: jest.fn().mockResolvedValue({
    connectorId: "conn_1",
    hostname: "home.internal",
    command: "curl -fsSL https://example.test | sudo sh",
  }),
}));
jest.mock("@/lib/infrastructure/host-relay-entitlement", () => ({
  resolveHostRelayEntitlement: jest.fn(),
}));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: jest.fn().mockReturnValue(null),
  RATE_LIMIT_PRESETS: { secretWrite: { limit: 10, windowMs: 60_000 } },
}));
jest.mock("../../connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn().mockReturnValue(true),
}));

import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { resolveHostRelayEntitlement } from "@/lib/infrastructure/host-relay-entitlement";
import { POST } from "../route";

describe("POST /api/infrastructure/home-connector entitlement gate", () => {
  const originalFlag = process.env.HIVRA_HOME_CONNECTOR_REQUIRE_ENTITLEMENT;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_HOME_CONNECTOR_REQUIRE_ENTITLEMENT = "1";
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: "user_home" });
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.HIVRA_HOME_CONNECTOR_REQUIRE_ENTITLEMENT;
    else process.env.HIVRA_HOME_CONNECTOR_REQUIRE_ENTITLEMENT = originalFlag;
  });

  it("blocks accounts without Builder or paid access when entitlement enforcement is enabled", async () => {
    (resolveHostRelayEntitlement as jest.Mock).mockResolvedValue({ allowed: false, source: "none" });
    const res = await POST(new NextRequest("https://canary.hermesos.cloud/api/infrastructure/home-connector", { method: "POST" }));
    expect(res.status).toBe(403);
  });

  it("allows Builder holders and paid accounts to start enrolment", async () => {
    (resolveHostRelayEntitlement as jest.Mock).mockResolvedValue({ allowed: true, source: "builder_holder" });
    const res = await POST(new NextRequest("https://canary.hermesos.cloud/api/infrastructure/home-connector", { method: "POST" }));
    expect(res.status).toBe(201);
  });
});
