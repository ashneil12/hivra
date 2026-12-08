/**
 * @jest-environment node
 */

const mockSend = jest.fn();
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));

const mockGetUser = jest.fn();
jest.mock("@clerk/nextjs/server", () => ({
  clerkClient: jest.fn(async () => ({
    users: { getUser: mockGetUser },
  })),
}));

import { buildAgentLaunchReadyEmail, sendAgentLaunchReadyEmail } from "../agent-launch-ready";

describe("agent-launch-ready email", () => {
  const prevApiKey = process.env.RESEND_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RESEND_API_KEY = "re_test_key";
  });

  afterAll(() => {
    if (prevApiKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevApiKey;
  });

  test("builds subject, plain text, html, and direct agent CTA", () => {
    const email = buildAgentLaunchReadyEmail({
      agentId: "agent_123",
      agentName: "n8n",
      firstName: "Ash",
    });
    expect(email.subject).toBe("n8n is ready on Hivra");
    expect(email.ctaUrl).toContain("/dashboard/agent/agent_123");
    expect(email.text).toContain("Hey Ash,");
    expect(email.text).toContain("n8n finished starting up and is live now.");
    expect(email.html).toContain("Open n8n");
    const xss = buildAgentLaunchReadyEmail({
      agentId: "agent_123",
      agentName: 'Bot"><a href="https://evil.example">Click</a>',
    });
    expect(xss.html).not.toContain('<a href="https://evil.example">');
  });

  test("skips cleanly when RESEND_API_KEY is missing", async () => {
    delete process.env.RESEND_API_KEY;
    const res = await sendAgentLaunchReadyEmail({ userId: "user_1", agentId: "agent_1", agentName: "n8n" });
    expect(res).toEqual({ sent: false, reason: "not_configured" });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("skips users without a verified email address", async () => {
    mockGetUser.mockResolvedValue({
      primaryEmailAddressId: "em_1",
      emailAddresses: [{ id: "em_1", emailAddress: "unverified@example.org", verification: { status: "unverified" } }],
    });
    const res = await sendAgentLaunchReadyEmail({ userId: "user_1", agentId: "agent_1", agentName: "n8n" });
    expect(res).toEqual({ sent: false, reason: "no_email" });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("sends once with stable idempotency key for verified user and never throws on Resend error", async () => {
    mockGetUser.mockResolvedValue({
      firstName: "Ash",
      primaryEmailAddressId: "em_1",
      emailAddresses: [{ id: "em_1", emailAddress: "ash@example.org", verification: { status: "verified" } }],
    });
    mockSend.mockResolvedValueOnce({ data: { id: "msg_1" }, error: null });

    const ok = await sendAgentLaunchReadyEmail({ userId: "user_1", agentId: "agent_99", agentName: "n8n" });
    expect(ok).toEqual({ sent: true, messageId: "msg_1" });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "ash@example.org",
        subject: "n8n is ready on Hivra",
      }),
      { idempotencyKey: "agent-launch-ready/agent_99" },
    );

    mockSend.mockRejectedValueOnce(new Error("Resend outage"));
    const failed = await sendAgentLaunchReadyEmail({ userId: "user_1", agentId: "agent_99", agentName: "n8n" });
    expect(failed).toEqual({ sent: false, reason: "send_failed", errorMessage: "Resend outage" });
  });
});
