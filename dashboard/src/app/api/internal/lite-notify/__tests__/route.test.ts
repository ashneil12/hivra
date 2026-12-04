import {
  LITE_NOTIFY_CALLBACK_PATH,
  LITE_NOTIFY_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockSendWebPush = jest.fn();

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/canary-qa", () => ({
  readCanaryLiteQaConfig: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/push/web-push", () => ({
  sendWebPushToUser: (...args: unknown[]) => mockSendWebPush(...args),
}));

import { POST } from "../route";

const SECRET = "n".repeat(64);
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function signedReq(payload: Record<string, unknown>, secret = SECRET) {
  const body = JSON.stringify(payload);
  const headers = liteSignatureHeaders(
    secret,
    "POST",
    LITE_NOTIFY_CALLBACK_PATH,
    "user_alice",
    body,
    Date.now(),
    LITE_NOTIFY_SIGNATURE_VERSION,
  );
  return new Request("https://canary.hermesos.cloud/api/internal/lite-notify", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hivra-agent": AGENT_ID, ...headers },
    body,
  });
}

describe("POST /api/internal/lite-notify", () => {
  const prevUrl = process.env.HIVRA_LITE_AGENT_URL;
  const prevSecret = process.env.HIVRA_LITE_AGENT_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.hivra.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
    mockSendWebPush.mockResolvedValue({ attempted: 1, sent: 1, failed: 0, pruned: 0, skippedNoTokens: false });
  });

  afterAll(() => {
    if (prevUrl === undefined) delete process.env.HIVRA_LITE_AGENT_URL;
    else process.env.HIVRA_LITE_AGENT_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.HIVRA_LITE_AGENT_SECRET;
    else process.env.HIVRA_LITE_AGENT_SECRET = prevSecret;
  });

  it("rejects unsigned requests with 404", async () => {
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-notify", {
      method: "POST",
      body: JSON.stringify({ title: "Pip", body: "Check-in ready" }),
    });
    expect((await POST(unsigned)).status).toBe(404);
    expect(mockSendWebPush).not.toHaveBeenCalled();
  });

  it("delivers signed check-in alerts via sendWebPushToUser", async () => {
    const res = await POST(signedReq({ title: "Pip · Morning brief", body: "Top 3 priorities ready." }));
    expect(res.status).toBe(200);
    expect(mockSendWebPush).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_alice",
        title: "Pip · Morning brief",
        body: "Top 3 priorities ready.",
        url: "/dashboard/free-agent",
      }),
    );
  });
});
