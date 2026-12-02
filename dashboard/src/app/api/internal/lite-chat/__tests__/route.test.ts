import {
  LITE_CHAT_CALLBACK_PATH,
  LITE_CHAT_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockRunLiteManagedInference = jest.fn();

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/canary-qa", () => ({
  readCanaryLiteQaConfig: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/lite-agents/managed-inference", () => ({
  runLiteManagedInference: (...args: unknown[]) => mockRunLiteManagedInference(...args),
}));

import { POST } from "../route";

const SECRET = "s".repeat(64);

function signedRequest(bodyObj: Record<string, unknown>, secret = SECRET) {
  const body = JSON.stringify(bodyObj);
  const headers = liteSignatureHeaders(
    secret,
    "POST",
    LITE_CHAT_CALLBACK_PATH,
    "user_alice",
    body,
    Date.now(),
    LITE_CHAT_SIGNATURE_VERSION,
  );
  return new Request("https://canary.hermesos.cloud/api/internal/lite-chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("POST /api/internal/lite-chat", () => {
  const prevUrl = process.env.HIVRA_LITE_AGENT_URL;
  const prevSecret = process.env.HIVRA_LITE_AGENT_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.hivra.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
  });

  afterAll(() => {
    if (prevUrl === undefined) delete process.env.HIVRA_LITE_AGENT_URL;
    else process.env.HIVRA_LITE_AGENT_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.HIVRA_LITE_AGENT_SECRET;
    else process.env.HIVRA_LITE_AGENT_SECRET = prevSecret;
  });

  it("fails closed with 404 on unsigned or wrongly signed requests", async () => {
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-chat", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect((await POST(unsigned)).status).toBe(404);
    expect((await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }, "x".repeat(64)))).status).toBe(404);
    expect(mockRunLiteManagedInference).not.toHaveBeenCalled();
  });

  it("delegates authenticated requests to runLiteManagedInference and forwards status/body", async () => {
    mockRunLiteManagedInference.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        model: "deepseek-v4-1-flash",
        choices: [{ message: { role: "assistant", content: "Hello!" } }],
      },
    });

    const res = await POST(
      signedRequest({
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 400,
      }),
    );

    expect(res.status).toBe(200);
    expect(mockRunLiteManagedInference).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_alice",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 400,
      }),
    );
  });

  it("propagates 402 managed_credits_required and 429 starter_daily_cap_reached", async () => {
    mockRunLiteManagedInference.mockResolvedValueOnce({
      ok: false,
      status: 402,
      body: { error: "managed_credits_required" },
    });
    const r402 = await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(r402.status).toBe(402);
    expect(await r402.json()).toEqual({ error: "managed_credits_required" });

    mockRunLiteManagedInference.mockResolvedValueOnce({
      ok: false,
      status: 429,
      body: { error: "starter_daily_cap_reached" },
    });
    const r429 = await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(r429.status).toBe(429);
    expect(await r429.json()).toEqual({ error: "starter_daily_cap_reached" });
  });
});
