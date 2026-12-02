import {
  LITE_BRAIN_CALLBACK_PATH,
  LITE_BRAIN_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockHandleLiteBrainBridgeCall = jest.fn();

jest.mock("@/lib/agent-network/lite-brain-bridge", () => ({
  handleLiteBrainBridgeCall: (...args: unknown[]) => mockHandleLiteBrainBridgeCall(...args),
}));

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/canary-qa", () => ({
  readCanaryLiteQaConfig: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

import { POST } from "../route";

const SECRET = "s".repeat(64);
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

describe("POST /api/internal/lite-brain", () => {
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
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-brain", {
      method: "POST",
      body: JSON.stringify({ rpc: { jsonrpc: "2.0", id: "1", method: "tools/call" } }),
    });
    const res1 = await POST(unsigned);
    expect(res1.status).toBe(404);

    const body = JSON.stringify({ rpc: { jsonrpc: "2.0", id: "1", method: "tools/call" } });
    const badHeaders = liteSignatureHeaders(
      "x".repeat(64),
      "POST",
      LITE_BRAIN_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_BRAIN_SIGNATURE_VERSION,
    );
    const res2 = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-brain", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hivra-agent": AGENT_ID,
          ...badHeaders,
        },
        body,
      }),
    );
    expect(res2.status).toBe(404);
    expect(mockHandleLiteBrainBridgeCall).not.toHaveBeenCalled();
  });

  it("verifies lite-brain|v1 HMAC signature and forwards MCP RPC payload", async () => {
    mockHandleLiteBrainBridgeCall.mockResolvedValue({
      optedIn: true,
      backend: "gbrain",
      rpc: { jsonrpc: "2.0", id: "1", result: { content: [{ type: "text", text: "brief ok" }] } },
    });

    const rpc = { jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "memory_brief", arguments: {} } };
    const body = JSON.stringify({ rpc });
    const headers = liteSignatureHeaders(
      SECRET,
      "POST",
      LITE_BRAIN_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_BRAIN_SIGNATURE_VERSION,
    );

    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-brain", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hivra-agent": AGENT_ID,
          ...headers,
        },
        body,
      }),
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.optedIn).toBe(true);
    expect(json.backend).toBe("gbrain");
    expect(mockHandleLiteBrainBridgeCall).toHaveBeenCalledWith(expect.anything(), {
      ownerUserId: "user_alice",
      agentId: AGENT_ID,
      rpcBody: rpc,
    });
  });
});
