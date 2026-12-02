import {
  LITE_SEARCH_CALLBACK_PATH,
  LITE_SEARCH_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockRunSearch = jest.fn();

jest.mock("@/lib/lite-agents/managed-search", () => ({
  runLiteManagedSearch: (...args: unknown[]) => mockRunSearch(...args),
}));

import { POST } from "../route";

const SECRET = "a".repeat(64);

describe("POST /api/internal/lite-search", () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.example.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it("rejects unsigned requests with 404", async () => {
    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "hivra" }),
      }),
    );
    expect(res.status).toBe(404);
    expect(mockRunSearch).not.toHaveBeenCalled();
  });

  it("verifies lite-search|v1 HMAC and forwards query to runLiteManagedSearch", async () => {
    mockRunSearch.mockResolvedValue({
      ok: true,
      status: 200,
      body: { query: "hivra", results: [{ title: "Hivra", url: "https://hivra.cloud", snippet: "Agents" }], billing: { source: "starter_allowance", costMicroUsd: 10_000 } },
    });
    const body = JSON.stringify({ query: "hivra", limit: 3 });
    const headers = liteSignatureHeaders(
      SECRET,
      "POST",
      LITE_SEARCH_CALLBACK_PATH,
      "user_alice",
      body,
      Date.now(),
      LITE_SEARCH_SIGNATURE_VERSION,
    );

    const res = await POST(
      new Request("https://canary.hermesos.cloud/api/internal/lite-search", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
    );

    expect(res.status).toBe(200);
    expect(mockRunSearch).toHaveBeenCalledWith({
      userId: "user_alice",
      agentId: null,
      query: "hivra",
      limit: 3,
      searchProvider: undefined,
    });
  });
});
