import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { wholeTokenQuoteRawAmount } from "@/components/billing/TransferDetails";

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("@/lib/ops-events", () => ({
  reportOpsEvent: jest.fn(async () => {}),
  sanitizeOpsMetadata: (x: unknown) => x,
}));

jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: jest.fn(async () => ({ userId: "user_1", authMethod: "cli_token" })),
  hasCliScope: jest.fn(() => true),
  isDirectCliTokenRequest: jest.fn(() => true),
}));

jest.mock("@/lib/infrastructure/fleet-os", () => ({
  FleetHttpError: class extends Error { statusCode = 400; },
  FleetChatCompletionRequestSchema: { safeParse: () => ({ success: true, data: { model: "m", messages: [{ role: "user", content: "hi" }] } }) },
  routeFleetChatCompletion: jest.fn(async () => { throw new Error("internal upstream token leaked"); }),
}));

jest.mock("@/lib/infrastructure/lan-hosts", () => ({
  listLanHostNodes: jest.fn(async () => { throw new Error("secret db password leaked"); }),
  registerLanHostNode: jest.fn(async () => { throw new Error("secret db schema leaked"); }),
  deleteLanHostNode: jest.fn(async () => { throw new Error("secret delete trace leaked"); }),
  probeLanHostsFromControlPlane: jest.fn(async () => { throw new Error("secret lan probe trace leaked"); }),
  recordLanHostHeartbeat: jest.fn(async () => { throw new Error("secret heartbeat trace leaked"); }),
  LanHostRegisterSchema: { safeParse: () => ({ success: true, data: {} }) },
  LanHostHeartbeatSchema: { safeParse: () => ({ success: true, data: {} }) },
}));

describe("Wave 26b API, UI, billing, worker, and CLI hardening", () => {
  it("masks raw 500/502 error messages on fleet completions and lan-hosts routes", async () => {
    const completions = await import("@/app/api/infrastructure/fleet/models/completions/route");
    const cRes = await completions.POST(new NextRequest("https://app.example.com/api/infrastructure/fleet/models/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(cRes.status).toBe(502);
    expect(cRes.headers.get("cache-control")).toBe("no-store");
    const cJson = await cRes.json();
    expect(cJson.error).toBe("Fleet model gateway error.");
    expect(cJson.error).not.toContain("upstream token");

    const lanRoot = await import("@/app/api/infrastructure/lan-hosts/route");
    const lGet = await lanRoot.GET(new NextRequest("https://app.example.com/api/infrastructure/lan-hosts"));
    expect(lGet.status).toBe(500);
    expect((await lGet.json()).error).toBe("Failed to load home hosts.");

    const lPost = await lanRoot.POST(new NextRequest("https://app.example.com/api/infrastructure/lan-hosts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }));
    expect(lPost.status).toBe(500);
    expect((await lPost.json()).error).toBe("Failed to register home host.");

    const lanDiscover = await import("@/app/api/infrastructure/lan-hosts/discover/route");
    const lDisc = await lanDiscover.POST(new NextRequest("https://app.example.com/api/infrastructure/lan-hosts/discover", { method: "POST" }));
    expect(lDisc.status).toBe(500);
    expect((await lDisc.json()).error).toBe("Local network scan failed.");

    const lanId = await import("@/app/api/infrastructure/lan-hosts/[id]/route");
    const lDel = await lanId.DELETE(new NextRequest("https://app.example.com/api/infrastructure/lan-hosts/11111111-1111-4111-8111-111111111111", { method: "DELETE" }), {
      params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }),
    });
    expect(lDel.status).toBe(500);
    expect((await lDel.json()).error).toBe("Failed to remove home host.");

    const lanHb = await import("@/app/api/infrastructure/lan-hosts/heartbeat/route");
    const lHb = await lanHb.POST(new NextRequest("https://app.example.com/api/infrastructure/lan-hosts/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer hvn_0123456789abcdef0123456789abcdef" },
      body: JSON.stringify({}),
    }));
    expect(lHb.status).toBe(500);
    expect((await lHb.json()).error).toBe("Heartbeat failed.");
  });

  it("caps tokenDecimals in wholeTokenQuoteRawAmount to prevent BigInt exponentiation DoS", () => {
    expect(wholeTokenQuoteRawAmount({
      tokensRequiredDisplay: "1",
      tokensRequiredRaw: "1000000",
      tokenDecimals: 6,
    })).toBe("1000000");

    expect(wholeTokenQuoteRawAmount({
      tokensRequiredDisplay: "1",
      tokensRequiredRaw: "1000000",
      tokenDecimals: 1_000_000,
    })).toBeNull();
  });

  it("guards agent/[id]/page.tsx Bearer fetches with redirect: error and PwaAppExperience listeners with cleanup", () => {
    const agentPage = fs.readFileSync(path.join(process.cwd(), "src/app/dashboard/agent/[id]/page.tsx"), "utf8");
    expect(agentPage).toContain('headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error"');
    expect(agentPage).toContain('if (!surfaceOrigin || !destination || !token || connectBusyRef.current) return;');
    expect(agentPage).toContain('checkedAt && !checking && !Number.isNaN(new Date(checkedAt).getTime())');

    const pwa = fs.readFileSync(path.join(process.cwd(), "src/components/pwa/PwaAppExperience.tsx"), "utf8");
    expect(pwa).toContain('trackedReg.removeEventListener("updatefound", onUpdateFound)');
    expect(pwa).toContain('installing.removeEventListener("statechange", onStateChange)');
  });
});
