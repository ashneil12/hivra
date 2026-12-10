import { NextRequest } from "next/server";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn().mockResolvedValue({ userId: "user_w24b" }),
}));
jest.mock("@/lib/composio/config", () => ({
  isComposioConnectFlagOn: () => true,
}));
jest.mock("@/lib/composio/connect", () => ({
  initiateComposioConnection: jest.fn().mockResolvedValue({ ok: true, redirectUrl: "https://connect.composio.dev/s/abc" }),
  listComposioConnectedApps: jest.fn().mockResolvedValue(["gmail"]),
}));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: () => null,
  RATE_LIMIT_PRESETS: { secretWrite: { limit: 10, windowMs: 60000 } },
}));
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  hasStrictJsonContentType: () => true,
  isSameOriginMutationRequest: () => true,
}));

import { POST as connectLinkPost } from "@/app/api/account/composio/connect-link/route";
import { GET as connectedAppsGet } from "@/app/api/account/composio/connected-apps/route";
import { GET as autohealCronGet } from "@/app/api/cron/autoheal-llm-transport-failures/route";

jest.mock("@/lib/recovery/autoheal-llm-transport-failures", () => ({
  runAutohealLlmTransportFailuresSweep: jest.fn().mockRejectedValue(new Error("SECRET_INTERNAL_SQL_STATE_42P01")),
}));

describe("Wave 24b API no-store and 500 error masking", () => {
  test("composio connect-link and connected-apps set Cache-Control: no-store", async () => {
    const postReq = new NextRequest("https://hivra.cloud/api/account/composio/connect-link", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://hivra.cloud" },
      body: JSON.stringify({ toolkitSlug: "gmail" }),
    });
    const postRes = await connectLinkPost(postReq);
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("cache-control")).toBe("no-store");

    const getRes = await connectedAppsGet();
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
  });

  test("cron routes mask raw internal error messages in 500 JSON responses", async () => {
    const prev = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "test-cron-secret-w24b";
    try {
      const req = new NextRequest("https://hivra.cloud/api/cron/autoheal-llm-transport-failures", {
        headers: { authorization: "Bearer test-cron-secret-w24b" },
      });
      const res = await autohealCronGet(req);
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("Autoheal sweep failed");
      expect(JSON.stringify(body)).not.toContain("SECRET_INTERNAL_SQL_STATE");
    } finally {
      if (prev === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prev;
    }
  });
});
