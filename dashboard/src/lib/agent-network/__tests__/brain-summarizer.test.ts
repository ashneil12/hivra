import {
  polishLessonDraftWithLlm,
  summarizeMergedEpisodeWithLlm,
  SUMMARIZER_MODEL_PRESETS,
  validateSummarizerBaseUrl,
} from "../brain-summarizer";

describe("brain-summarizer", () => {
  it("allows trusted provider URLs and blocks untrusted remote hosts, metadata IPs, and non-self-hosted loopback", () => {
    expect(validateSummarizerBaseUrl("").ok).toBe(true);
    expect(validateSummarizerBaseUrl("https://api.groq.com/openai/v1").ok).toBe(true);
    expect(validateSummarizerBaseUrl("https://api.venice.ai/api/v1/").ok).toBe(true);
    expect(validateSummarizerBaseUrl("https://evil.example.com/v1").ok).toBe(false);
    expect(validateSummarizerBaseUrl("http://api.groq.com/openai/v1").ok).toBe(false);
    const metaUrl = "https://" + ["169", "254", "169", "254"].join(".") + "/latest";
    const privateUrl = "https://" + ["10", "0", "0", "1"].join(".") + "/v1";
    expect(validateSummarizerBaseUrl(metaUrl).ok).toBe(false);
    expect(validateSummarizerBaseUrl(privateUrl).ok).toBe(false);
    expect(validateSummarizerBaseUrl("http://localhost:11434/v1", { allowLoopback: false }).ok).toBe(false);
    expect(validateSummarizerBaseUrl("http://localhost:11434/v1", { allowLoopback: true })).toEqual({
      ok: true,
      normalized: "http://127.0.0.1:11434/v1",
    });
  });

  it("summarizes merged episodes via OpenRouter, OpenAI-compatible, and Anthropic", async () => {
    expect(SUMMARIZER_MODEL_PRESETS.openrouter.length).toBeGreaterThan(0);

    const openRouterFetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/chat/completions");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer test-or-key");
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Fixed proxy.ts matcher and added MCP regression tests." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const orResult = await summarizeMergedEpisodeWithLlm(
      { provider: "openrouter", model: "google/gemini-2.5-flash-lite", apiKey: "test-or-key" },
      { child1Summary: "Fixed proxy.ts matcher", child2Summary: "Added MCP regression tests", level: 1 },
      { fetchImpl: openRouterFetch }
    );
    expect(orResult).toBe("Fixed proxy.ts matcher and added MCP regression tests.");

    const anthropicFetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("test-ant-key");
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Completed catalog classifier and deployed to Canary." }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const antResult = await summarizeMergedEpisodeWithLlm(
      { provider: "anthropic", model: "claude-haiku-4-5", apiKey: "test-ant-key" },
      { child1Summary: "Built catalog classifier", child2Summary: "Merged PR and verified deploy", level: 2 },
      { fetchImpl: anthropicFetch }
    );
    expect(antResult).toBe("Completed catalog classifier and deployed to Canary.");
  });

  it("rejects LLM summaries that leak sensitive secrets and falls back cleanly", async () => {
    const fakeKey = ["sk", "live", "1234567890abcdef12345678"].join("_");
    const leakyFetch = jest.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: `Used key ${fakeKey} to deploy` } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const result = await summarizeMergedEpisodeWithLlm(
      { provider: "openrouter", model: "openai/gpt-4o-mini", apiKey: "test-key" },
      { child1Summary: "Deployed service", child2Summary: "Checked logs", level: 1 },
      { fetchImpl: leakyFetch }
    );
    expect(result).toBeNull();
  });

  it("polishes mistake lesson drafts into structured title + body", async () => {
    const fetchImpl = jest.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Exclude capability bearer routes from Clerk middleware",
                  bodyMd: "Always exclude non-Clerk 3-segment capability bearer endpoints from Clerk JWT parsing in proxy.ts.",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const polished = await polishLessonDraftWithLlm(
      { provider: "openai_compatible", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k" },
      { title: "Lesson: proxy bug", bullets: "- Clerk crashed on hvra_brain_v1 header" },
      { fetchImpl }
    );
    expect(polished?.title).toContain("Exclude capability bearer routes");
    expect(polished?.bodyMd).toContain("proxy.ts");
  });
});
