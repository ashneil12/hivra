import type { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockSameOrigin = jest.fn(() => true);
const mockGetSecretCfg = jest.fn();
const mockSetCfg = jest.fn();
const mockGetEmbSecretCfg = jest.fn();
const mockSetEmbCfg = jest.fn();
const mockUpgrade = jest.fn();
const mockSummarize = jest.fn();
const mockEncrypt = jest.fn((v: string) => `enc:${v}`);
const mockDecrypt = jest.fn((v: string) => v.replace(/^enc:/, ""));

const mockMaybeSingle = jest.fn();
const mockQueryChain: { eq: jest.Mock; maybeSingle: jest.Mock } = {
  eq: jest.fn(),
  maybeSingle: mockMaybeSingle,
};
mockQueryChain.eq.mockReturnValue(mockQueryChain);
const mockSelect = jest.fn(() => mockQueryChain);
const mockFrom = jest.fn(() => ({ select: mockSelect }));

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: () => mockSameOrigin(),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: () => mockFrom() },
}));

jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: () => false,
}));

jest.mock("@/lib/crypto", () => ({
  encryptSecret: (v: string) => mockEncrypt(v),
  decryptSecret: (v: string) => mockDecrypt(v),
}));

jest.mock("@/lib/agent-network/brain-store", () => ({
  getOrgBrainSummarizerSecretConfig: (...args: unknown[]) => mockGetSecretCfg(...args),
  setOrgBrainSummarizerConfig: (...args: unknown[]) => mockSetCfg(...args),
  getOrgBrainEmbeddingSecretConfig: (...args: unknown[]) => mockGetEmbSecretCfg(...args),
  setOrgBrainEmbeddingConfig: (...args: unknown[]) => mockSetEmbCfg(...args),
}));

jest.mock("@/lib/agent-network/brain-summarizer", () => {
  const actual = jest.requireActual("@/lib/agent-network/brain-summarizer");
  return {
    ...actual,
    summarizeMergedEpisodeWithLlm: (...args: unknown[]) => mockSummarize(...args),
    upgradeUnsummarizedParentEpisodes: (...args: unknown[]) => mockUpgrade(...args),
  };
});

import { GET, POST } from "../summarizer/route";

function makeReq(body: unknown): NextRequest {
  return {
    json: async () => body,
    headers: new Headers({ origin: "https://canary.hermesos.cloud" }),
  } as unknown as NextRequest;
}

describe("/api/account/shared-memory/summarizer", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockSameOrigin.mockReturnValue(true);
    mockMaybeSingle.mockResolvedValue({ data: { id: "org_1" }, error: null });
    mockGetEmbSecretCfg.mockResolvedValue({
      provider: "local",
      model: null,
      baseUrl: null,
      hasApiKey: false,
      apiKeyEncrypted: null,
      updatedAt: null,
    });
  });

  it("GET returns safe summarizer metadata + presets and never leaks encrypted keys", async () => {
    mockGetSecretCfg.mockResolvedValue({
      provider: "openrouter",
      model: "google/gemini-2.5-flash-lite",
      baseUrl: null,
      hasApiKey: true,
      apiKeyEncrypted: "enc:super-secret",
      updatedAt: "2026-12-02T00:00:00Z",
    });

    const res = await GET();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.summarizer.provider).toBe("openrouter");
    expect(json.data.summarizer.hasApiKey).toBe(true);
    expect(JSON.stringify(json)).not.toContain("super-secret");
    expect(JSON.stringify(json)).not.toContain("apiKeyEncrypted");
    expect(json.data.presets.openrouter.length).toBeGreaterThan(0);
  });

  it("POST save encrypts API key via encryptSecret and validates SSRF URLs", async () => {
    mockSetCfg.mockResolvedValue({
      provider: "openrouter",
      model: "google/gemini-2.5-flash-lite",
      baseUrl: null,
      hasApiKey: true,
      updatedAt: "2026-12-02T00:00:00Z",
    });

    const badUrl = await POST(
      makeReq({
        action: "save",
        provider: "openai_compatible",
        model: "llama-3.1-8b-instant",
        baseUrl: "http://" + ["169", "254", "169", "254"].join(".") + "/latest",
      })
    );
    expect(badUrl.status).toBe(400);

    const okRes = await POST(
      makeReq({
        action: "save",
        provider: "openrouter",
        model: "google/gemini-2.5-flash-lite",
        apiKey: "my-or-key",
      })
    );
    expect(okRes.status).toBe(200);
    expect(mockEncrypt).toHaveBeenCalledWith("my-or-key");
    expect(mockSetCfg).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: "org_1",
        provider: "openrouter",
        model: "google/gemini-2.5-flash-lite",
        apiKeyEncrypted: "enc:my-or-key",
      })
    );
  });

  it("POST test and upgrade_tree delegate cleanly", async () => {
    mockGetSecretCfg.mockResolvedValue({
      provider: "openrouter",
      model: "google/gemini-2.5-flash-lite",
      baseUrl: null,
      hasApiKey: true,
      apiKeyEncrypted: "enc:saved-key",
      updatedAt: null,
    });
    mockSummarize.mockResolvedValue("Fixed auth bypass and verified MCP tool calls.");
    mockUpgrade.mockResolvedValue({ upgradedCount: 3, scannedCount: 4 });

    const testRes = await POST(
      makeReq({ action: "test", provider: "openrouter", model: "google/gemini-2.5-flash-lite" })
    );
    expect(testRes.status).toBe(200);
    const testJson = await testRes.json();
    expect(testJson.data.preview).toContain("Fixed auth bypass");

    const upgRes = await POST(makeReq({ action: "upgrade_tree" }));
    expect(upgRes.status).toBe(200);
    const upgJson = await upgRes.json();
    expect(upgJson.data.upgradedCount).toBe(3);
  });

  it("POST save and test support local_cli subscription mode with zero API key", async () => {
    mockSetCfg.mockResolvedValue({
      provider: "local_cli",
      model: "claude:haiku",
      baseUrl: null,
      hasApiKey: false,
      updatedAt: "2026-12-02T01:00:00Z",
    });

    const saveRes = await POST(
      makeReq({ action: "save", provider: "local_cli", model: "claude:haiku" })
    );
    expect(saveRes.status).toBe(200);
    expect(mockEncrypt).not.toHaveBeenCalled();

    const testRes = await POST(
      makeReq({ action: "test", provider: "local_cli", model: "claude:haiku" })
    );
    expect(testRes.status).toBe(200);
    const json = await testRes.json();
    expect(json.data.preview).toContain("no API key required");
  });

  it("POST save_embedding encrypts key and test_embedding returns local dimensions", async () => {
    mockSetEmbCfg.mockResolvedValue({
      provider: "openrouter",
      model: "openai/text-embedding-3-small",
      baseUrl: null,
      hasApiKey: true,
      updatedAt: "2026-12-02T02:00:00Z",
    });

    const saveRes = await POST(
      makeReq({
        action: "save_embedding",
        provider: "openrouter",
        model: "openai/text-embedding-3-small",
        apiKey: "or-emb-key",
      })
    );
    expect(saveRes.status).toBe(200);
    expect(mockEncrypt).toHaveBeenCalledWith("or-emb-key");

    const testRes = await POST(makeReq({ action: "test_embedding", provider: "local" }));
    expect(testRes.status).toBe(200);
    const json = await testRes.json();
    expect(json.data.dimensions).toBe(64);
  });

  it("refuses to forward stored summarizer API key to a different provider on test", async () => {
    mockGetSecretCfg.mockResolvedValueOnce({
      provider: "openrouter",
      model: "google/gemini-2.5-flash",
      baseUrl: null,
      apiKeyEncrypted: "enc:sk-or-stored-secret",
      hasApiKey: true,
      updatedAt: "2026-12-01T00:00:00Z",
    });
    const res = await POST(
      makeReq({
        action: "test",
        provider: "anthropic",
        model: "claude-3-5-haiku-latest",
      }),
    );
    expect(res.status).toBe(400);
    expect(mockSummarize).not.toHaveBeenCalled();
  });
});
