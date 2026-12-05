import { NextRequest } from "next/server";
import { POST as hostSecurityScanPost } from "@/app/api/infrastructure/host-security-scan/route";
import { POST as chatOpsPost } from "@/app/api/integrations/chat-ops/route";
import { SELF_HOST_SESSION_COOKIE } from "@/lib/self-host/config";
import { createLocalSessionToken } from "@/lib/self-host/session-token";

describe("Wave 3/4 live route contracts", () => {
  const prevAuthMode = process.env.HIVRA_AUTH_MODE;
  const prevSecret = process.env.HIVRA_LOCAL_JWT_SECRET;
  const testSecret = ["wave4", "route", "test", "secret", "0123456789abcdef"].join("-");

  beforeEach(() => {
    process.env.HIVRA_AUTH_MODE = "local";
    process.env.HIVRA_LOCAL_JWT_SECRET = testSecret;
  });

  afterAll(() => {
    process.env.HIVRA_AUTH_MODE = prevAuthMode;
    process.env.HIVRA_LOCAL_JWT_SECRET = prevSecret;
  });

  it("enforces 401 unauthenticated and evaluates stale services on POST /api/infrastructure/host-security-scan", async () => {
    const unauthReq = new NextRequest("http://127.0.0.1:3000/api/infrastructure/host-security-scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect((await hostSecurityScanPost(unauthReq)).status).toBe(401);

    const jwt = await createLocalSessionToken({ email: "op@hivra.local", name: "Op", secret: testSecret });
    const authedReq = new NextRequest("http://127.0.0.1:3000/api/infrastructure/host-security-scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SELF_HOST_SESSION_COOKIE}=${jwt}`,
      },
      body: JSON.stringify({
        staleServices: {
          services: [
            { unit: "caddy.service", processes: 1, files: ["/usr/lib/libssl.so.3"] },
            { unit: "docker.service", processes: 2, files: ["/usr/lib/libc.so.6"] },
          ],
          kernel: "6.8.0-45",
          newestKernel: "6.8.0-49",
        },
      }),
    });
    const res = await hostSecurityScanPost(authedReq);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      staleServicePlan: { restartUnits: string[]; deferredDisruptiveUnits: string[]; rebootRecommended: boolean };
    };
    expect(data.staleServicePlan).toEqual({
      restartUnits: ["caddy.service"],
      deferredDisruptiveUnits: ["docker.service"],
      rebootRecommended: true,
    });
  });

  it("enforces 401 unauthenticated and responds to /help on POST /api/integrations/chat-ops", async () => {
    const unauthReq = new NextRequest("http://127.0.0.1:3000/api/integrations/chat-ops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "/help" }),
    });
    expect((await chatOpsPost(unauthReq)).status).toBe(401);

    const jwt = await createLocalSessionToken({ email: "op@hivra.local", name: "Op", secret: testSecret });
    const authedReq = new NextRequest("http://127.0.0.1:3000/api/integrations/chat-ops", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SELF_HOST_SESSION_COOKIE}=${jwt}`,
      },
      body: JSON.stringify({ platform: "telegram", text: "/help" }),
    });
    const res = await chatOpsPost(authedReq);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; reply: string };
    expect(data.ok).toBe(true);
    expect(data.reply).toContain("Hivra Chat Commands:");
  });
});
