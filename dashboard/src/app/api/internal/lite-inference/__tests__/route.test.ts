import {
  LITE_INFERENCE_CALLBACK_PATH,
  LITE_INFERENCE_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockRunInference = jest.fn();

jest.mock("@/lib/lite-agents/managed-inference", () => ({
  runLiteManagedInference: (...args: unknown[]) => mockRunInference(...args),
}));

import { POST } from "../route";

const SECRET = "a".repeat(64);
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

describe("POST /api/internal/lite-inference", () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.example.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it("fails closed with 404 on unsigned or wrongly signed calls", async () => {
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-inference", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect((await POST(unsigned)).status).toBe(404);

    const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
    const badSig = liteSignatureHeaders(
      "b".repeat(64),
      "POST",
      LITE_INFERENCE_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_INFERENCE_SIGNATURE_VERSION,
    );
    const rejected = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-inference", {
        method: "POST",
        headers: { "content-type": "application/json", ...badSig },
        body,
      }),
    );
    expect(rejected.status).toBe(404);
    expect(mockRunInference).not.toHaveBeenCalled();
  });

  it("verifies lite-inference|v1 HMAC and forwards messages/tools to runLiteManagedInference", async () => {
    mockRunInference.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        model: "deepseek-v4-1-flash",
        choices: [{ message: { role: "assistant", content: "Hi!" } }],
        billing: { source: "starter_allowance", model: "deepseek-v4-1-flash", costMicroUsd: 120 },
      },
    });
    const body = JSON.stringify({
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 512,
    });
    const headers = liteSignatureHeaders(
      SECRET,
      "POST",
      LITE_INFERENCE_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_INFERENCE_SIGNATURE_VERSION,
    );

    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-inference", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hivra-agent": AGENT_ID, ...headers },
        body,
      }),
    );

    expect(res.status).toBe(200);
    expect(mockRunInference).toHaveBeenCalledWith({
      userId: "user_alice",
      agentId: AGENT_ID,
      messages: [{ role: "user", content: "hello" }],
      tools: undefined,
      toolChoice: undefined,
      maxTokens: 512,
    });
  });

  it("forwards explicit temperature when provided by lite-agent-worker", async () => {
    mockRunInference.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        model: "deepseek-v4-1-flash",
        choices: [{ message: { role: "assistant", content: "Done." } }],
      },
    });
    const body = JSON.stringify({
      messages: [{ role: "user", content: "work" }],
      max_tokens: 1500,
      temperature: 0.45,
    });
    const headers = liteSignatureHeaders(
      SECRET,
      "POST",
      LITE_INFERENCE_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_INFERENCE_SIGNATURE_VERSION,
    );
    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-inference", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hivra-agent": AGENT_ID, ...headers },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect(mockRunInference).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.45 }));
  });

  it("streams SSE delta and done events when stream: true is requested", async () => {
    mockRunInference.mockImplementation(async (input: { onDelta?: (d: string) => void }) => {
      input.onDelta?.("Live ");
      input.onDelta?.("tokens");
      return {
        ok: true,
        status: 200,
        body: {
          model: "gpt-6.2-sol",
          choices: [{ message: { role: "assistant", content: "Live tokens" } }],
          billing: { source: "chatgpt_codex", model: "gpt-6.2-sol", costMicroUsd: 0 },
        },
      };
    });
    const body = JSON.stringify({
      provider: "codex",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
    const headers = liteSignatureHeaders(
      SECRET,
      "POST",
      LITE_INFERENCE_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_INFERENCE_SIGNATURE_VERSION,
    );
    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-inference", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "x-hivra-agent": AGENT_ID,
          ...headers,
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sse = await res.text();
    expect(sse).toContain('event: delta\ndata: {"delta":"Live "}');
    expect(sse).toContain('event: delta\ndata: {"delta":"tokens"}');
    expect(sse).toContain('event: done');
    expect(sse).toContain('"source":"chatgpt_codex"');
  });
});
