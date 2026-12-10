import { NextRequest } from "next/server";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));
jest.mock("@/lib/infrastructure/lan-hosts", () => ({
  claimLanHostRegistration: jest.fn().mockRejectedValue(new Error("PG_SECRET_HOST_10_0_0_9")),
  pollLanHostCommand: jest.fn().mockRejectedValue(new Error("PG_SECRET_POLL_CONN")),
}));
jest.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ success: true, remaining: 10, resetAt: Date.now() + 60000 }),
  getClientIp: () => "127.0.0.1",
}));
jest.mock("@/lib/recovery/feedback-email-sweep", () => ({
  runFeedbackEmailSweep: jest.fn().mockRejectedValue(new Error("RESEND_INTERNAL_TOKEN_ERR")),
}));

import { POST as claimPost } from "@/app/api/infrastructure/lan-hosts/claim/route";
import { POST as pollPost } from "@/app/api/infrastructure/lan-hosts/poll/route";
import { GET as feedbackCronGet } from "@/app/api/cron/feedback-emails/route";
import { SIDECAR_SERVER_CODE } from "@/lib/services/sidecar-script";

describe("Wave 25a lan-hosts/cron 500 masking and sidecar null-JSON safety", () => {
  test("lan-hosts claim & poll mask internal 500 errors", async () => {
    const claimReq = new NextRequest("https://hivra.cloud/api/infrastructure/lan-hosts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claimToken: "a".repeat(24),
        hostname: "dev-box",
        platform: "darwin",
        arch: "arm64",
      }),
    });
    const claimRes = await claimPost(claimReq);
    expect(claimRes.status).toBe(500);
    const claimBody = await claimRes.json();
    expect(claimBody.error).toBe("Failed to claim host registration.");
    expect(JSON.stringify(claimBody)).not.toContain("PG_SECRET_HOST");

    const pollReq = new NextRequest("https://hivra.cloud/api/infrastructure/lan-hosts/poll", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer host-tok-1234567890" },
      body: JSON.stringify({}),
    });
    const pollRes = await pollPost(pollReq);
    expect(pollRes.status).toBe(500);
    const pollBody = await pollRes.json();
    expect(pollBody.error).toBe("Failed to poll host commands.");
    expect(JSON.stringify(pollBody)).not.toContain("PG_SECRET_POLL");
  });

  test("feedback-emails cron masks internal 500 errors", async () => {
    const prevSecret = process.env.CRON_SECRET;
    const prevFlag = process.env.FEEDBACK_EMAILS_ENABLED;
    process.env.CRON_SECRET = "w25a-secret";
    process.env.FEEDBACK_EMAILS_ENABLED = "true";
    try {
      const req = new NextRequest("https://hivra.cloud/api/cron/feedback-emails", {
        headers: { authorization: "Bearer w25a-secret" },
      });
      const res = await feedbackCronGet(req);
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("Feedback email sweep failed");
      expect(JSON.stringify(body)).not.toContain("RESEND_INTERNAL_TOKEN");
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prevSecret;
      if (prevFlag === undefined) delete process.env.FEEDBACK_EMAILS_ENABLED; else process.env.FEEDBACK_EMAILS_ENABLED = prevFlag;
    }
  });

  test("sidecar server script guards null JSON payloads across POST handlers", () => {
    expect(SIDECAR_SERVER_CODE).toContain("const parsedBody = (rawBody ? JSON.parse(rawBody) : null) || {};");
    expect(SIDECAR_SERVER_CODE).toContain("const b = (rawBody ? JSON.parse(rawBody) : null) || {};");
  });
});
