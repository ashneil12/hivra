import {
  isPrivateIpAddress,
  parseSafePublicByokBaseUrl,
  verifyLiteByokCredentials,
} from "../byok-providers";

describe("lite BYOK providers & verification", () => {
  it("blocks private, loopback, metadata, trailing-dot, wildcard-DNS, non-443, and non-HTTPS URLs", () => {
    expect(parseSafePublicByokBaseUrl("https://api.anthropic.com/v1")?.toString()).toBe(
      "https://api.anthropic.com/v1",
    );
    expect(parseSafePublicByokBaseUrl("https://api.openai.com/v1///")?.toString()).toBe(
      "https://api.openai.com/v1///",
    );
    for (const bad of [
      "http://api.openai.com/v1",
      "https://localhost/v1",
      "https://localhost./v1",
      "https://metadata.google.internal./v1",
      "https://127.0.0.1.nip.io/v1",
      "https://169-254-169-254.sslip.io/v1",
      "https://127.0.0.1/v1",
      "https://169.254.169.254/v1",
      "https://10.240.0.5/v1",
      "https://192.168.1.10/v1",
      "https://[::1]/v1",
      "https://metadata.google.internal/v1",
      "https://api.openai.com:8443/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?",
      "https://api.openai.com/v1#frag",
      "https://api.openai.com/v1/../admin",
    ]) {
      expect(parseSafePublicByokBaseUrl(bad)).toBeNull();
    }
    expect(isPrivateIpAddress("127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("169.254.169.254")).toBe(true);
    expect(isPrivateIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("1.1.1.1")).toBe(false);
  });

  it("verifies Anthropic keys with x-api-key + anthropic-version and merges curated + live models", async () => {
    const fetchMock = jest.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
            { id: "claude-opus-4-8", display_name: "Claude Opus 4.8" },
            { id: "not-a-claude-model", display_name: "Noise" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await verifyLiteByokCredentials(
      { providerId: "anthropic", apiKey: "sk-ant-api03-testkey9988" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.wire).toBe("anthropic");
    expect(res.source).toBe("live");
    expect(res.models.some((m) => m.id === "claude-sonnet-4-6")).toBe(true);
    expect(res.models.some((m) => m.id === "claude-opus-4-8")).toBe(true);
    expect(res.models.some((m) => m.id === "not-a-claude-model")).toBe(false);

    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe("https://api.anthropic.com/v1/models");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant-api03-testkey9988");
    expect((init.headers as Record<string, string>)["anthropic-version"]).toBe("2023-06-01");
  });

  it("rejects Claude.ai consumer OAuth tokens and CR/LF header injection before network", async () => {
    const fetchMock = jest.fn();
    const res = await verifyLiteByokCredentials(
      { providerId: "anthropic", apiKey: "sk-ant-oat01-consumer-token" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(400);
      expect(res.error).toMatch(/consumer OAuth token/i);
    }

    const crlf = await verifyLiteByokCredentials(
      { providerId: "openai", apiKey: "sk-proj-abc\r\nX-Injected: 1" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(crlf.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks custom hosts rejected by ssrfSafeFetch DNS lookup and rejects 200 HTML fake positives", async () => {
    const blockedFetch = jest.fn(async () => {
      throw new Error("ssrf_blocked:private_ipv4 (rebind.example.test -> 10.240.0.42)");
    });

    const privateDns = await verifyLiteByokCredentials(
      { providerId: "custom", baseUrl: "https://rebind.example.test/v1", model: "m", apiKey: "test-key-0000" },
      { fetchFn: blockedFetch as unknown as typeof fetch },
    );
    expect(privateDns.ok).toBe(false);
    if (!privateDns.ok) expect(privateDns.code).toBe("own_key_base_url_unsafe");

    const htmlFetch = jest.fn(async () => new Response("<html>Not an API</html>", { status: 200 }));
    const htmlFake = await verifyLiteByokCredentials(
      { providerId: "custom", baseUrl: "https://site.example.test/v1", model: "m", apiKey: "test-key-0000" },
      { fetchFn: htmlFetch as unknown as typeof fetch },
    );
    expect(htmlFake.ok).toBe(false);
    if (!htmlFake.ok) expect(htmlFake.code).toBe("own_key_verify_failed");
  });

  it("filters non-chat OpenAI models and surfaces 401/429 cleanly", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: "gpt-5.4" }, { id: "whisper-1" }, { id: "text-embedding-3-large" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Bad key" } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Quota" } }), { status: 429 }));

    const ok = await verifyLiteByokCredentials(
      { providerId: "openai", apiKey: "sk-proj-goodkey123456" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.models.some((m) => m.id === "gpt-5.4")).toBe(true);
      expect(ok.models.some((m) => m.id === "whisper-1")).toBe(false);
      expect(ok.models.some((m) => m.id === "text-embedding-3-large")).toBe(false);
    }

    const authErr = await verifyLiteByokCredentials(
      { providerId: "openai", apiKey: "sk-test-000000000000" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(authErr.ok).toBe(false);
    if (!authErr.ok) expect(authErr.code).toBe("own_key_auth_failed");

    const quotaErr = await verifyLiteByokCredentials(
      { providerId: "openai", apiKey: "sk-test-000000000001" },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(quotaErr.ok).toBe(false);
    if (!quotaErr.ok) expect(quotaErr.code).toBe("own_key_quota_exceeded");
  });

  it("falls back to a 1-token chat completion probe with max_completion_tokens on gpt-5 when /models returns 404", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const res = await verifyLiteByokCredentials(
      {
        providerId: "custom",
        baseUrl: "https://gateway.example.test/v1",
        model: "gpt-5.4",
        apiKey: "custom-secret-123456",
      },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.defaultModel).toBe("gpt-5.4");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody.max_completion_tokens).toBe(1);
    expect(sentBody.max_tokens).toBeUndefined();
  });

  it("uses thinking-safe probe parameters for Claude 5+ / Opus 4.7+ models when /models returns 404", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const res = await verifyLiteByokCredentials(
      {
        providerId: "anthropic",
        model: "claude-sonnet-5-5",
        apiKey: "sk-ant-api03-testkey9988",
      },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );
    expect(res.ok).toBe(true);
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody.model).toBe("claude-sonnet-5-5");
    expect(sentBody.max_tokens).toBe(16);
    expect(sentBody.output_config).toEqual({ effort: "low" });

    // Date-stamped Claude 4.0 must NOT parse 20250514 as minor >= 7; dot-separated 4.7 and mythos MUST use thinking-safe probe
    for (const [model, expectSafe] of [
      ["claude-sonnet-4-20250514", false],
      ["claude-opus-4-20250514", false],
      ["claude-opus-4.7", true],
      ["claude-opus-4-8[1m]", true],
      ["claude-opus-4-7@20260416", true],
      ["claude-opus-4.7:thinking", true],
      ["claude-mythos-preview", true],
    ] as const) {
      const probeMock = jest
        .fn()
        .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      const r = await verifyLiteByokCredentials(
        { providerId: "anthropic", model, apiKey: "sk-ant-api03-testkey9988" },
        { fetchFn: probeMock as unknown as typeof fetch },
      );
      expect(r.ok).toBe(true);
      const [, pInit] = probeMock.mock.calls[1] as unknown as [string, RequestInit];
      const body = JSON.parse(String(pInit.body));
      if (expectSafe) {
        expect(body.max_tokens).toBe(16);
        expect(body.output_config).toEqual({ effort: "low" });
      } else {
        expect(body.max_tokens).toBe(1);
        expect(body.output_config).toBeUndefined();
      }
    }
  });

  it("filters non-chat Gemini models and uses thinking-safe probes for Gemini 4, OpenAI GPT-6, and DeepSeek Reasoner", async () => {
    const gemListMock = jest.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "models/gemini-4-argon" },
            { id: "models/gemini-4-custom-preview" },
            { id: "gemini-embedding-001" },
            { id: "imagen-3.0-generate-002" },
            { id: "gemini-2.5-flash-tts" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const gemRes = await verifyLiteByokCredentials(
      { providerId: "gemini", apiKey: "AIzaTestKey1234567890" },
      { fetchFn: gemListMock as unknown as typeof fetch },
    );
    expect(gemRes.ok).toBe(true);
    if (gemRes.ok) {
      expect(gemRes.defaultModel).toBe("gemini-4-argon");
      expect(gemRes.models.filter((m) => m.id === "gemini-4-argon")).toHaveLength(1);
      expect(gemRes.models.some((m) => m.id === "models/gemini-4-argon")).toBe(false);
      expect(gemRes.models.some((m) => m.id === "gemini-4-custom-preview")).toBe(true);
      expect(gemRes.models.some((m) => m.id === "gemini-embedding-001")).toBe(false);
      expect(gemRes.models.some((m) => m.id === "imagen-3.0-generate-002")).toBe(false);
      expect(gemRes.models.some((m) => m.id === "gemini-2.5-flash-tts")).toBe(false);
    }

    const gemProbeMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const gemProbe = await verifyLiteByokCredentials(
      { providerId: "gemini", model: "gemini-4-carbon", apiKey: "AIzaTestKey1234567890" },
      { fetchFn: gemProbeMock as unknown as typeof fetch },
    );
    expect(gemProbe.ok).toBe(true);
    const gemBody = JSON.parse(String((gemProbeMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(gemBody.max_tokens).toBe(16);
    expect(gemBody.reasoning_effort).toBe("low");

    const oa6ProbeMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const oa6Probe = await verifyLiteByokCredentials(
      { providerId: "openai", model: "gpt-6.1-sol", apiKey: "sk-proj-testkey123456" },
      { fetchFn: oa6ProbeMock as unknown as typeof fetch },
    );
    expect(oa6Probe.ok).toBe(true);
    const oa6Body = JSON.parse(String((oa6ProbeMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(oa6Body.max_completion_tokens).toBe(16);
    expect(oa6Body.reasoning_effort).toBe("low");

    const dsProbeMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const dsProbe = await verifyLiteByokCredentials(
      { providerId: "deepseek", model: "deepseek-reasoner", apiKey: "sk-deepseek-test123456" },
      { fetchFn: dsProbeMock as unknown as typeof fetch },
    );
    expect(dsProbe.ok).toBe(true);
    const dsBody = JSON.parse(String((dsProbeMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(dsBody.max_tokens).toBe(16);
    expect(dsBody.reasoning_effort).toBeUndefined();

    const orProbeMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const orProbe = await verifyLiteByokCredentials(
      { providerId: "openrouter", model: "google/gemini-4-carbon", apiKey: "sk-or-v1-test1234567890" },
      { fetchFn: orProbeMock as unknown as typeof fetch },
    );
    expect(orProbe.ok).toBe(true);
    const orBody = JSON.parse(String((orProbeMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(orBody.max_tokens).toBe(16);

    const orAnthropicMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const orAnthropicProbe = await verifyLiteByokCredentials(
      { providerId: "openrouter", model: "anthropic/claude-sonnet-5.5", apiKey: "sk-or-v1-test1234567890" },
      { fetchFn: orAnthropicMock as unknown as typeof fetch },
    );
    expect(orAnthropicProbe.ok).toBe(true);
    const orAnthropicBody = JSON.parse(String((orAnthropicMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(orAnthropicBody.max_tokens).toBe(16);

    const veniceMock = jest
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const veniceProbe = await verifyLiteByokCredentials(
      { providerId: "venice", model: "deepseek-v4-1-flash", apiKey: "venice-testkey123456" },
      { fetchFn: veniceMock as unknown as typeof fetch },
    );
    expect(veniceProbe.ok).toBe(true);
    const veniceBody = JSON.parse(String((veniceMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(veniceBody.max_tokens).toBe(1);
  });
});
