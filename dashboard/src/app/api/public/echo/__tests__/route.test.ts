/** @jest-environment node */
import crypto from "node:crypto";
import { NextRequest } from "next/server";

import { GET, POST } from "../route";

function makeRequest(
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: string } = {},
) {
  return new NextRequest(url, {
    method,
    headers: options.headers,
    body: options.body,
  });
}

describe("/api/public/echo", () => {
  test("GET echoes query params and sets no-store + noindex", async () => {
    const res = await GET(
      makeRequest("GET", "https://hivra.cloud/api/public/echo?source=agent&step=1", {
        headers: { "x-forwarded-for": "198.51.100.10", "x-custom-trace": "abc123" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.method).toBe("GET");
    expect(data.query).toEqual({ source: "agent", step: "1" });
    expect(data.headers["x-custom-trace"]).toBe("abc123");
    expect(data.headers["x-forwarded-for"]).toBeUndefined();
  });

  test("POST parses JSON, computes sha256, strips cookies and auth headers, and verifies HMAC", async () => {
    const payload = JSON.stringify({ event: "push", ref: "refs/heads/main" });
    const secret = "unit-test-secret";
    const sig = `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;

    const res = await POST(
      makeRequest("POST", "https://hivra.cloud/api/public/echo", {
        headers: {
          "x-forwarded-for": "198.51.100.11",
          "content-type": "application/json",
          cookie: "__session=super-secret-cookie",
          authorization: "Bearer sk-secret",
          "x-hub-signature-256": sig,
          "x-test-secret": secret,
        },
        body: payload,
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.json).toEqual({ event: "push", ref: "refs/heads/main" });
    expect(data.headers.cookie).toBeUndefined();
    expect(data.headers.authorization).toBeUndefined();
    expect(data.headers["x-test-secret"]).toBeUndefined();
    expect(data.redactedHeadersCount).toBeGreaterThanOrEqual(3);
    expect(data.hmac).toEqual({ provided: true, valid: true });
  });

  test("rejects payloads over 32 KiB with 413", async () => {
    const oversized = "a".repeat(33 * 1024);
    const res = await POST(
      makeRequest("POST", "https://hivra.cloud/api/public/echo", {
        headers: { "x-forwarded-for": "198.51.100.12", "content-type": "text/plain" },
        body: oversized,
      }),
    );
    expect(res.status).toBe(413);
  });
});
