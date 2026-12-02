import crypto from "node:crypto";
import { NextRequest } from "next/server";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(),
}));

const mockUpsert = jest.fn();
const mockUpdateEq2 = jest.fn();
const mockSelectEq2 = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      upsert: mockUpsert,
      update: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: mockUpdateEq2,
        })),
      })),
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: mockSelectEq2,
        })),
      })),
    })),
  },
}));

const mockLogWarn = jest.fn();
jest.mock("@/lib/logger", () => ({
  log: {
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLogWarn(...args),
    error: jest.fn(),
  },
}));

const mockSendWebPushToUser = jest.fn();
jest.mock("@/lib/push/web-push", () => {
  const actual = jest.requireActual("@/lib/push/web-push");
  return {
    ...actual,
    sendWebPushToUser: (...args: unknown[]) => mockSendWebPushToUser(...args),
  };
});

import { auth } from "@clerk/nextjs/server";
import { GET as getConfig } from "../config/route";
import { DELETE as deleteSubscribe, POST as postSubscribe } from "../subscribe/route";
import { POST as postTest } from "../test/route";

function validSubscription() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: "https://web.push.apple.com/QHivraTest1234567890",
    keys: {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    },
  };
}

function sameOriginHeaders(extra: Record<string, string> = {}) {
  return {
    host: "hivra.cloud",
    origin: "https://hivra.cloud",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    ...extra,
  };
}

describe("PWA Web Push API routes", () => {
  const vapidEcdh = crypto.createECDH("prime256v1");
  vapidEcdh.generateKeys();
  const prevPub = process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
  const prevPriv = process.env.WEB_PUSH_VAPID_PRIVATE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = vapidEcdh.getPublicKey().toString("base64url");
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = vapidEcdh.getPrivateKey().toString("base64url");
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: "user_1" });
    mockUpsert.mockResolvedValue({ error: null });
    mockUpdateEq2.mockResolvedValue({ error: null });
    mockSelectEq2.mockResolvedValue({
      data: [{ endpoint: "https://web.push.apple.com/QHivraTest1234567890" }],
      error: null,
    });
    mockSendWebPushToUser.mockResolvedValue({
      attempted: 1,
      sent: 1,
      failed: 0,
      pruned: 0,
      skippedNoTokens: false,
    });
  });

  afterAll(() => {
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = prevPub;
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = prevPriv;
  });

  it("rejects unauthenticated requests with 401", async () => {
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: null });
    const res = await getConfig();
    expect(res.status).toBe(401);
  });

  it("returns public VAPID key and subscribed endpoints from GET /config", async () => {
    const res = await getConfig();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = await res.json();
    expect(json.data.enabled).toBe(true);
    expect(json.data.vapidPublicKey).toBe(process.env.WEB_PUSH_VAPID_PUBLIC_KEY);
    expect(json.data.subscribedCount).toBe(1);
  });

  it("returns enabled: false without querying Supabase when VAPID keys are unset", async () => {
    delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    const res = await getConfig();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({
      enabled: false,
      vapidPublicKey: null,
      subscribedCount: 0,
      endpoints: [],
    });
    expect(mockSelectEq2).not.toHaveBeenCalled();
  });

  it("logs a warning and still returns VAPID config when subscription lookup errors", async () => {
    mockSelectEq2.mockResolvedValueOnce({
      data: null,
      error: { code: "PGRST205", message: "schema cache stale" },
    });
    const res = await getConfig();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.enabled).toBe(true);
    expect(json.data.vapidPublicKey).toBe(process.env.WEB_PUSH_VAPID_PUBLIC_KEY);
    expect(json.data.subscribedCount).toBe(0);
    expect(mockLogWarn).toHaveBeenCalledWith(
      "web push subscription lookup failed in config route",
      expect.objectContaining({
        source: "pwa-push-config",
        userId: "user_1",
        code: "PGRST205",
      }),
    );
  });

  it("rejects cross-origin POST /subscribe with 403", async () => {
    const req = new NextRequest("https://hivra.cloud/api/pwa/push/subscribe", {
      method: "POST",
      headers: { host: "hivra.cloud", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      body: JSON.stringify(validSubscription()),
    });
    const res = await postSubscribe(req);
    expect(res.status).toBe(403);
  });

  it("rejects invalid push endpoint URLs with 400", async () => {
    const sub = validSubscription();
    sub.endpoint = "https://127.0.0.1/internal-ssrf";
    const req = new NextRequest("https://hivra.cloud/api/pwa/push/subscribe", {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify(sub),
    });
    const res = await postSubscribe(req);
    expect(res.status).toBe(400);
  });

  it("registers a valid Web Push subscription on POST /subscribe", async () => {
    const sub = validSubscription();
    const req = new NextRequest("https://hivra.cloud/api/pwa/push/subscribe", {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify(sub),
    });
    const res = await postSubscribe(req);
    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "user_1",
        endpoint: sub.endpoint,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        enabled: true,
      }),
      { onConflict: "endpoint" },
    );
  });

  it("disables a subscription on DELETE /subscribe", async () => {
    const req = new NextRequest("https://hivra.cloud/api/pwa/push/subscribe", {
      method: "DELETE",
      headers: sameOriginHeaders(),
      body: JSON.stringify({ endpoint: "https://web.push.apple.com/QHivraTest1234567890" }),
    });
    const res = await deleteSubscribe(req);
    expect(res.status).toBe(200);
    expect(mockUpdateEq2).toHaveBeenCalled();
  });

  it("sends a test notification on POST /test", async () => {
    const req = new NextRequest("https://hivra.cloud/api/pwa/push/test", {
      method: "POST",
      headers: sameOriginHeaders(),
    });
    const res = await postTest(req);
    expect(res.status).toBe(200);
    expect(mockSendWebPushToUser).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        title: "Hivra notifications are live",
      }),
    );
  });
});
