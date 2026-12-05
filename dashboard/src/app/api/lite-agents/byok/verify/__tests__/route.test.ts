import { POST } from "../route";

const mockRequireAccess = jest.fn();
const mockReadVaultKey = jest.fn();
const mockVerifyCreds = jest.fn();

jest.mock("@/lib/lite-agents/browser-access", () => ({
  requireLiteAgentBrowserAccess: (...args: unknown[]) => mockRequireAccess(...args),
  liteNoStoreJson: (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    }),
}));

jest.mock("@/lib/lite-agents/byok-providers", () => {
  const actual = jest.requireActual("@/lib/lite-agents/byok-providers");
  return {
    ...actual,
    readOwnerByokVaultKey: (...args: unknown[]) => mockReadVaultKey(...args),
    verifyLiteByokCredentials: (...args: unknown[]) => mockVerifyCreds(...args),
  };
});

function req(body: unknown) {
  return new Request("https://hivra.test/api/lite-agents/byok/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/lite-agents/byok/verify", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireAccess.mockResolvedValue({ ok: true, userId: "user_1" });
  });

  it("verifies a pasted Anthropic key and returns models without echoing apiKey", async () => {
    mockVerifyCreds.mockResolvedValue({
      ok: true,
      providerId: "anthropic",
      wire: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      keyPreview: "sk-ant-...8877",
      models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
      defaultModel: "claude-sonnet-4-6",
      source: "live",
    });

    const res = await POST(req({ providerId: "anthropic", apiKey: "sk-ant-api03-secret8877" }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.wire).toBe("anthropic");
    expect("apiKey" in data).toBe(false);
    expect(mockVerifyCreds).toHaveBeenCalledWith({
      providerId: "anthropic",
      wire: undefined,
      baseUrl: undefined,
      apiKey: "sk-ant-api03-secret8877",
      model: undefined,
    });
  });

  it("verifies a saved Hivra Vault key server-side without browser supplying apiKey", async () => {
    mockReadVaultKey.mockResolvedValue({
      ok: true,
      key: {
        id: "00000000-0000-4000-8000-000000000088",
        providerId: "openai",
        headerValue: "sk-proj-vaultsecret",
        keyPreview: "sk-p...cret",
      },
    });
    mockVerifyCreds.mockResolvedValue({
      ok: true,
      providerId: "openai",
      wire: "openai",
      baseUrl: "https://api.openai.com/v1",
      keyPreview: "sk-p...cret",
      models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
      defaultModel: "gpt-5.4",
      source: "live",
    });

    const res = await POST(req({ vaultKeyId: "00000000-0000-4000-8000-000000000088" }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(mockReadVaultKey).toHaveBeenCalledWith("user_1", "00000000-0000-4000-8000-000000000088");
    expect(data.providerId).toBe("openai");
    expect("apiKey" in data).toBe(false);
  });

  it("propagates 401 when the provider rejects the key", async () => {
    mockVerifyCreds.mockResolvedValue({
      ok: false,
      status: 401,
      code: "own_key_auth_failed",
      error: "Anthropic rejected this API key.",
    });

    const res = await POST(req({ providerId: "anthropic", apiKey: "sk-ant-api03-bad" }));
    const data = await res.json();
    expect(res.status).toBe(401);
    expect(data.code).toBe("own_key_auth_failed");
  });
});
