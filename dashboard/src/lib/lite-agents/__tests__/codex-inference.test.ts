import {
  CURATED_LITE_CODEX_MODELS,
  LITE_CODEX_DEFAULT_MODEL,
  convertChatMessagesToResponsesInput,
  ensureFreshCodexVaultBundle,
  extractChatGptAccountId,
  fetchLiveCodexModels,
  isJwtExpiringSoon,
  parseCodexResponsesBody,
  pollLiteCodexDeviceAuth,
  runLiteCodexInference,
  signCodexDeviceState,
  startLiteCodexDeviceAuth,
  verifyCodexDeviceState,
} from "../codex-inference";
import {
  buildLiteManagedModelCatalog,
  isVeniceModelVisionCapable,
} from "../model-catalog";
import { VENICE_CHAT_MODEL_PRICES } from "@/lib/venice/pricing";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("lite-agents codex OAuth & GPT-6.2 inference bridge", () => {
  it("extracts chatgpt_account_id and expiry from JWT payloads", () => {
    const token = makeFakeJwt({
      exp: Math.floor(Date.parse("2026-12-03T18:00:00Z") / 1000),
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_123" },
    });
    expect(extractChatGptAccountId(token)).toBe("acct_test_123");
    expect(isJwtExpiringSoon(token, Date.parse("2026-12-03T17:00:00Z"))).toBe(false);
    expect(isJwtExpiringSoon(token, Date.parse("2026-12-03T17:59:00Z"))).toBe(true);
    expect(extractChatGptAccountId("not-a-jwt")).toBeNull();
  });

  it("binds HMAC device-auth state strictly to userId and detects tampering or expiry", () => {
    const secret = "test-device-state-secret-32-chars-min";
    const now = Date.parse("2026-12-03T12:00:00Z");
    const token = signCodexDeviceState(
      { uid: "user_alice", did: "dev_123", code: "ABCD-1234", exp: now + 60_000 },
      secret,
    );

    expect(verifyCodexDeviceState(token, "user_alice", secret, now)).toEqual({
      did: "dev_123",
      code: "ABCD-1234",
      expired: false,
    });
    expect(verifyCodexDeviceState(token, "user_bob", secret, now)).toBeNull();
    expect(verifyCodexDeviceState(token + "x", "user_alice", secret, now)).toBeNull();
    expect(verifyCodexDeviceState(token, "user_alice", secret, now + 120_000)).toEqual({
      did: "dev_123",
      code: "ABCD-1234",
      expired: true,
    });
  });

  it("runs device-code start -> pending -> connected exchange and persists encrypted bundle", async () => {
    const secret = "test-device-state-secret-32-chars-min";
    const now = new Date("2026-12-03T12:00:00Z");
    const jwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_live_1" },
    });
    const savedBundles: Array<{ userId: string; accessToken: string }> = [];

    const fetchFn = jest
      .fn()
      // 1. start usercode
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ device_auth_id: "da_1", user_code: "WXYZ-9876", interval: 4 }),
          { status: 200 },
        ),
      )
      // 2. poll pending (404)
      .mockResolvedValueOnce(new Response("pending", { status: 404 }))
      // 3. poll approved (200)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ authorization_code: "auth_code_1", code_verifier: "verifier_1" }),
          { status: 200 },
        ),
      )
      // 4. oauth token exchange
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: jwt, refresh_token: "rt_fresh_1" }),
          { status: 200 },
        ),
      )
      // 5. live models fetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [
              { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" },
              { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra" },
            ],
          }),
          { status: 200 },
        ),
      );

    const deps = {
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => now,
      stateSecret: () => secret,
      saveBundle: async (userId: string, bundle: { accessToken: string }) => {
        savedBundles.push({ userId, accessToken: bundle.accessToken });
      },
    };

    const started = await startLiteCodexDeviceAuth("user_alice", deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.userCode).toBe("WXYZ-9876");
    expect(started.verificationUrl).toBe("https://auth.openai.com/codex/device");

    const pending = await pollLiteCodexDeviceAuth("user_alice", started.stateToken, deps);
    expect(pending).toEqual({ ok: true, status: "pending" });

    const connected = await pollLiteCodexDeviceAuth("user_alice", started.stateToken, deps);
    expect(connected.ok).toBe(true);
    if (!connected.ok || connected.status !== "connected") return;
    expect(connected.defaultModel).toBe("gpt-6.2-sol");
    expect(connected.models.map((m) => m.id)).toContain("gpt-6.2-astra");
    expect(connected.source).toBe("live");
    expect(savedBundles).toHaveLength(1);
    expect(savedBundles[0].userId).toBe("user_alice");
  });

  it("converts chat history (including inline images and tool calls) to Responses API input", () => {
    const converted = convertChatMessagesToResponsesInput([
      { role: "system", content: "You are Pip." },
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this screenshot?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "web_search", arguments: '{"query":"gpt-6.2"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "Result snippet" },
    ]);

    expect(converted.instructions).toBe("You are Pip.");
    expect(converted.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "What is in this screenshot?" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "web_search",
        arguments: '{"query":"gpt-6.2"}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "Result snippet",
      },
    ]);
  });

  it("parses Responses API SSE streams with text deltas, tool calls, and usage", () => {
    const sse = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello " })}`,
      "",
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "world." })}`,
      "",
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call_42",
          name: "remember",
          arguments: JSON.stringify({ note: "likes tea" }),
        },
      })}`,
      "",
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: "gpt-6.2-astra",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Hello world." }] },
            {
              type: "function_call",
              call_id: "call_42",
              name: "remember",
              arguments: JSON.stringify({ note: "likes tea" }),
            },
          ],
          usage: { input_tokens: 50, output_tokens: 12, total_tokens: 62, input_tokens_details: { cached_tokens: 40 } },
        },
      })}`,
      "",
    ].join("\n");

    const parsed = parseCodexResponsesBody(sse, "text/event-stream", LITE_CODEX_DEFAULT_MODEL);
    expect(parsed).toEqual({
      ok: true,
      model: "gpt-6.2-astra",
      content: "Hello world.",
      toolCalls: [
        {
          id: "call_42",
          type: "function",
          function: { name: "remember", arguments: '{"note":"likes tea"}' },
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62, prompt_tokens_details: { cached_tokens: 40 } },
    });
  });

  it("returns 401 codex_auth_required when disconnected and refreshes + retries once on 401", async () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const missing = await runLiteCodexInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      {
        loadBundle: async () => ({ bundle: null, encryptedKey: null, vaultKeyId: null }),
      },
    );
    expect(missing).toEqual({ ok: false, status: 401, body: { error: "codex_auth_required" } });

    const validJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_retry_1" },
    });
    const refreshedJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_retry_1" },
    });

    const saveBundle = jest.fn().mockResolvedValue(undefined);
    const fetchFn = jest
      .fn()
      // 1st attempt -> 401
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      // refresh token exchange -> 200
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: refreshedJwt, refresh_token: "rt_new" }), {
          status: 200,
        }),
      )
      // retry attempt -> 200 SSE
      .mockResolvedValueOnce(
        new Response(
          'data: {"type":"response.completed","response":{"model":"gpt-6.2-sol","output":[{"type":"message","content":[{"type":"output_text","text":"Back online."}]}]}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );

    const res = await runLiteCodexInference(
      { userId: "user_alice", model: "gpt-6.2-sol", messages: [{ role: "user", content: "Ping" }] },
      {
        fetchFn: fetchFn as unknown as typeof fetch,
        now: () => now,
        loadBundle: async () => ({
          bundle: { accessToken: validJwt, refreshToken: "rt_old", lastRefresh: now.toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "key-1",
        }),
        saveBundle,
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.body.model).toBe("gpt-6.2-sol");
    expect(res.body.choices[0].message.content).toBe("Back online.");
    expect(res.body.billing).toEqual({
      source: "chatgpt_codex",
      model: "gpt-6.2-sol",
      costMicroUsd: 0,
    });
    expect(saveBundle).toHaveBeenCalledWith(
      "user_alice",
      expect.objectContaining({ accessToken: refreshedJwt, refreshToken: "rt_new" }),
      "key-1",
      { updateOnly: true },
    );
  });

  it("falls back cleanly to curated GPT-6.2 lineup if live model catalog fails", async () => {
    const res = await fetchLiveCodexModels(
      { accessToken: "plain-token", refreshToken: "rt", lastRefresh: "2026-12-03T12:00:00Z" },
      { fetchFn: jest.fn().mockRejectedValue(new Error("network down")) as unknown as typeof fetch },
    );
    expect(res.source).toBe("curated");
    expect(res.models.map((m) => m.id)).toEqual(CURATED_LITE_CODEX_MODELS.map((m) => m.id));
  });

  it("builds grouped Venice model catalog with Starter default first and frontier models", () => {
    const map = new Map(VENICE_CHAT_MODEL_PRICES.map((m) => [m.model, m]));
    const catalog = buildLiteManagedModelCatalog(map);
    expect(catalog[0].id).toBe("deepseek-v4-1-flash");
    expect(catalog[0].starterIncluded).toBe(true);
    expect(catalog.some((m) => m.group === "frontier" && m.id === "claude-sonnet-4-6")).toBe(true);
    expect(isVeniceModelVisionCapable("claude-sonnet-4-6")).toBe(true);
    expect(isVeniceModelVisionCapable("z-ai-glm-5v-turbo")).toBe(true);
    expect(isVeniceModelVisionCapable("openai-gpt-oss-120b")).toBe(false);
    expect(isVeniceModelVisionCapable("deepseek-v4-pro")).toBe(false);
  });

  it("rejects failed or incomplete Responses API streams even when partial text arrived", () => {
    const failedSse = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Partial" })}`,
      "",
      `data: ${JSON.stringify({ type: "response.completed", response: { status: "failed", output: [] } })}`,
      "",
    ].join("\n");
    expect(parseCodexResponsesBody(failedSse, "text/event-stream", LITE_CODEX_DEFAULT_MODEL)).toEqual({
      ok: false,
      error: "codex_upstream_error",
    });

    const failedJson = JSON.stringify({ status: "incomplete", output: [] });
    expect(parseCodexResponsesBody(failedJson, "application/json", LITE_CODEX_DEFAULT_MODEL)).toEqual({
      ok: false,
      error: "codex_upstream_error",
    });
  });

  it("ensures fresh Codex bundles persist rotated refresh tokens and reports expired sessions accurately", async () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const freshJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_fresh_1" },
    });
    const expiredJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) - 600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_expired_1" },
    });
    const rotatedJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_expired_1" },
    });

    expect(
      await ensureFreshCodexVaultBundle("user_alice", { bundle: null, vaultKeyId: null }),
    ).toEqual({ status: "missing" });

    const noopFetch = jest.fn();
    const noopSave = jest.fn();
    const ready = await ensureFreshCodexVaultBundle(
      "user_alice",
      {
        bundle: { accessToken: freshJwt, refreshToken: "rt_1", lastRefresh: now.toISOString() },
        vaultKeyId: "vk_1",
      },
      { fetchFn: noopFetch as unknown as typeof fetch, saveBundle: noopSave, now: () => now },
    );
    expect(ready).toEqual({
      status: "ready",
      bundle: { accessToken: freshJwt, refreshToken: "rt_1", lastRefresh: now.toISOString() },
    });
    expect(noopFetch).not.toHaveBeenCalled();
    expect(noopSave).not.toHaveBeenCalled();

    const saveRotated = jest.fn().mockResolvedValue(undefined);
    const refreshOkFetch = jest.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: rotatedJwt, refresh_token: "rt_rotated" }), {
        status: 200,
      }),
    );
    const rotated = await ensureFreshCodexVaultBundle(
      "user_alice",
      {
        bundle: { accessToken: expiredJwt, refreshToken: "rt_old", lastRefresh: now.toISOString() },
        vaultKeyId: "vk_2",
      },
      {
        fetchFn: refreshOkFetch as unknown as typeof fetch,
        loadBundle: async () => ({
          bundle: { accessToken: expiredJwt, refreshToken: "rt_old", lastRefresh: now.toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_2",
        }),
        saveBundle: saveRotated,
        now: () => now,
      },
    );
    expect(rotated.status).toBe("ready");
    if (rotated.status === "ready") {
      expect(rotated.bundle.accessToken).toBe(rotatedJwt);
      expect(rotated.bundle.refreshToken).toBe("rt_rotated");
    }
    expect(saveRotated).toHaveBeenCalledWith(
      "user_alice",
      expect.objectContaining({ accessToken: rotatedJwt, refreshToken: "rt_rotated" }),
      "vk_2",
      { updateOnly: true },
    );

    const saveNever = jest.fn();
    const refreshDeadFetch = jest.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    const expired = await ensureFreshCodexVaultBundle(
      "user_bob",
      {
        bundle: { accessToken: expiredJwt, refreshToken: "rt_dead", lastRefresh: now.toISOString() },
        vaultKeyId: "vk_3",
      },
      {
        fetchFn: refreshDeadFetch as unknown as typeof fetch,
        loadBundle: async () => ({
          bundle: { accessToken: expiredJwt, refreshToken: "rt_dead", lastRefresh: now.toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_3",
        }),
        saveBundle: saveNever,
        now: () => now,
      },
    );
    expect(expired).toEqual({ status: "expired" });
    expect(saveNever).not.toHaveBeenCalled();
  });

  it("sends codex_cli_rs user-agent aligned with originator on Codex Responses requests", async () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const validJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_ua_1" },
    });
    const capturedHeaders: Array<Record<string, string>> = [];
    const fetchFn = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        'data: {"type":"response.completed","response":{"model":"gpt-6.2-sol","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const res = await runLiteCodexInference(
      { userId: "user_ua", model: "gpt-6.2-sol", messages: [{ role: "user", content: "Hi" }] },
      {
        fetchFn: fetchFn as unknown as typeof fetch,
        now: () => now,
        loadBundle: async () => ({
          bundle: { accessToken: validJwt, refreshToken: "rt", lastRefresh: now.toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_ua",
        }),
      },
    );
    expect(res.ok).toBe(true);
    expect(capturedHeaders[0].originator).toBe("codex_cli_rs");
    expect(capturedHeaders[0]["user-agent"]).toMatch(/^codex_cli_rs\//);
  });

  it("coalesces concurrent refreshes via singleflight, recovers cross-instance race, and keeps transient 503 distinct from expiry", async () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const expiredJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) - 300,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_sf_1" },
    });
    const rotatedJwt = makeFakeJwt({
      exp: Math.floor(now.getTime() / 1000) + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_sf_1" },
    });

    let resolveFetch!: (res: Response) => void;
    const singleFetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const singleSave = jest.fn().mockResolvedValue(undefined);
    const sharedDeps = {
      fetchFn: singleFetch as unknown as typeof fetch,
      loadBundle: async () => ({
        bundle: { accessToken: expiredJwt, refreshToken: "rt_once", lastRefresh: now.toISOString() },
        encryptedKey: "enc",
        vaultKeyId: "vk_sf",
      }),
      saveBundle: singleSave,
      now: () => now,
    };
    const loaded = {
      bundle: { accessToken: expiredJwt, refreshToken: "rt_once", lastRefresh: now.toISOString() },
      vaultKeyId: "vk_sf",
    };
    const p1 = ensureFreshCodexVaultBundle("user_sf", loaded, sharedDeps);
    const p2 = ensureFreshCodexVaultBundle("user_sf", loaded, sharedDeps);
    await new Promise((r) => setTimeout(r, 10));
    resolveFetch(
      new Response(JSON.stringify({ access_token: rotatedJwt, refresh_token: "rt_next" }), { status: 200 }),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("ready");
    expect(r2.status).toBe("ready");
    expect(singleFetch).toHaveBeenCalledTimes(1);
    expect(singleSave).toHaveBeenCalledTimes(1);

    let loadCalls = 0;
    const raced = await ensureFreshCodexVaultBundle(
      "user_raced",
      loaded,
      {
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "refresh_token_reused" }), { status: 400 }),
        ) as unknown as typeof fetch,
        loadBundle: async () => {
          loadCalls += 1;
          return {
            bundle:
              loadCalls === 1
                ? { accessToken: expiredJwt, refreshToken: "rt_once", lastRefresh: now.toISOString() }
                : { accessToken: rotatedJwt, refreshToken: "rt_winner", lastRefresh: now.toISOString() },
            encryptedKey: "enc",
            vaultKeyId: "vk_sf",
          };
        },
        saveBundle: jest.fn(),
        now: () => now,
      },
    );
    expect(raced.status).toBe("ready");
    if (raced.status === "ready") {
      expect(raced.bundle.accessToken).toBe(rotatedJwt);
    }

    const transient = await runLiteCodexInference(
      { userId: "user_503", model: "gpt-6.2-sol", messages: [{ role: "user", content: "Hi" }] },
      {
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: "x".repeat(1500), code: "server_overloaded" } }), {
            status: 503,
          }),
        ) as unknown as typeof fetch,
        loadBundle: async () => ({
          bundle: { accessToken: expiredJwt, refreshToken: "rt_503", lastRefresh: now.toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_503",
        }),
        saveBundle: jest.fn(),
        now: () => now,
      },
    );
    expect(transient).toEqual({ ok: false, status: 502, body: { error: "codex_reply_failed" } });
  });

  it("streams incremental deltas via onDelta from Codex Responses SSE without buffering", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"type":"response.output_text.delta","delta":"Fast "}\n\n',
      'data: {"type":"response.output_text.delta","delta":"reply!"}\n\n',
      'data: {"type":"response.completed","response":{"status":"completed","model":"gpt-6.2-sol","output":[{"type":"message","content":[{"type":"output_text","text":"Fast reply!"}]}]}}\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    const jwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acc_stream" } });
    const deltas: string[] = [];
    const res = await runLiteCodexInference(
      {
        userId: "user_stream",
        model: "gpt-6.2-sol",
        messages: [{ role: "user", content: "Stream test" }],
        onDelta: (d) => deltas.push(d),
      },
      {
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ) as unknown as typeof fetch,
        loadBundle: async () => ({
          bundle: { accessToken: jwt, refreshToken: "rt_live", lastRefresh: new Date().toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_stream",
        }),
        saveBundle: jest.fn(),
        now: () => new Date(),
      },
    );
    expect(res.ok).toBe(true);
    expect(deltas).toEqual(["Fast ", "reply!"]);
    if (res.ok) {
      expect(res.body.choices[0]?.message.content).toBe("Fast reply!");
    }
  });

  it("handles chunk boundaries splitting data: from { without misclassifying as JSON and rejects response.incomplete", async () => {
    const encoder = new TextEncoder();
    const splitChunks = [
      "data: ",
      '{"type":"response.output_text.delta","delta":"Split "}\n\n',
      "data: ",
      '{"type":"response.completed","response":{"status":"completed","model":"gpt-6.2-sol","output":[{"type":"message","content":[{"type":"output_text","text":"Split ok"}]}]}}\n\n',
    ];
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of splitChunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    const jwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acc_split" } });
    const deltas: string[] = [];
    const okRes = await runLiteCodexInference(
      {
        userId: "user_split",
        model: "gpt-6.2-sol",
        messages: [{ role: "user", content: "Split" }],
        onDelta: (d) => deltas.push(d),
      },
      {
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(splitStream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ) as unknown as typeof fetch,
        loadBundle: async () => ({
          bundle: { accessToken: jwt, refreshToken: "rt_split", lastRefresh: new Date().toISOString() },
          encryptedKey: "enc",
          vaultKeyId: "vk_split",
        }),
        saveBundle: jest.fn(),
        now: () => new Date(),
      },
    );
    expect(okRes.ok).toBe(true);
    expect(deltas).toEqual(["Split "]);

    const incompleteSse = [
      'data: {"type":"response.output_text.delta","delta":"Cut off"}',
      "",
      'data: {"type":"response.incomplete","response":{"status":"incomplete"}}',
      "",
    ].join("\n");
    expect(parseCodexResponsesBody(incompleteSse, "text/event-stream", LITE_CODEX_DEFAULT_MODEL)).toEqual({
      ok: false,
      error: "codex_upstream_error",
    });
  });
});
