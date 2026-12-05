import {
  LITE_VENICE_DEFAULT_MODEL,
  LITE_VENICE_VISION_MODEL,
  resolveLiteVeniceModelId,
  runLiteManagedInference,
  type LiteManagedInferenceDeps,
} from "../managed-inference";
import { VENICE_CHAT_MODEL_PRICES } from "@/lib/venice/pricing";
import { ManagedVeniceInsufficientBalanceError } from "@/lib/billing/managed-venice-wallets";
import type { CloudStarterAllowanceClaimRow } from "@/lib/billing/cloud-holder-eligibility";

const PRICING_MAP = new Map(VENICE_CHAT_MODEL_PRICES.map((m) => [m.model, m]));

function makeClaim(overrides: Partial<CloudStarterAllowanceClaimRow> = {}): CloudStarterAllowanceClaimRow {
  return {
    id: "claim-1",
    user_id: "user_alice",
    wallet_address: "0xabc",
    default_model: "deepseek-4.1-flash",
    granted_micro_usd: 1_000_000,
    spent_micro_usd: 0,
    daily_cap_micro_usd: 250_000,
    daily_day_utc: "2026-12-02",
    daily_spent_micro_usd: 0,
    claimed_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function okChatResponse(content = "Hello from DeepSeek!", promptTokens = 100, completionTokens = 50) {
  return new Response(
    JSON.stringify({
      model: "deepseek-v4-1-flash",
      choices: [{ message: { role: "assistant", content } }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeDeps(overrides: Partial<LiteManagedInferenceDeps> = {}): Partial<LiteManagedInferenceDeps> {
  return {
    now: () => new Date("2026-12-02T12:00:00.000Z"),
    randomId: () => "11111111-1111-4111-8111-111111111111",
    fetchFn: jest.fn() as unknown as typeof fetch,
    readStarterClaim: async () => null,
    isStarterAccountActive: async () => true,
    consumeStarterAllowance: jest.fn(),
    refundStarterAllowance: jest.fn().mockResolvedValue({ ok: true, reason: "refunded", remainingMicroUsd: 999_910, remainingDailyMicroUsd: 249_910 }),
    getWalletSummary: async () => null,
    assertSpendCap: async () => {},
    createReservation: jest.fn(),
    captureReservation: jest.fn(),
    releaseReservation: jest.fn(),
    debitWallet: jest.fn(),
    recordWalletUsage: jest.fn().mockResolvedValue(undefined),
    fileReconciliation: jest.fn().mockResolvedValue(undefined),
    getPricingMap: async () => PRICING_MAP,
    resolveUpstreamKey: () => "venice-key",
    ...overrides,
  };
}

describe("runLiteManagedInference", () => {
  it("normalizes legacy deepseek-4.1-flash to Venice deepseek-v4-1-flash", () => {
    expect(resolveLiteVeniceModelId("deepseek-4.1-flash")).toBe(LITE_VENICE_DEFAULT_MODEL);
    expect(resolveLiteVeniceModelId("")).toBe(LITE_VENICE_DEFAULT_MODEL);
    expect(resolveLiteVeniceModelId("deepseek-v4-1-flash")).toBe("deepseek-v4-1-flash");
  });

  it("rejects non-string multimodal content and non-function tools at boundary", async () => {
    const badMsg = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x" } }] }] },
      makeDeps(),
    );
    expect(badMsg).toEqual({ ok: false, status: 400, body: { error: "invalid_messages" } });

    const badTool = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "hi" }], tools: [{ type: "web_search" }] },
      makeDeps(),
    );
    expect(badTool).toEqual({ ok: false, status: 400, body: { error: "invalid_tools" } });
  });

  it("pre-debits Starter allowance atomically before calling Venice and refunds unused delta", async () => {
    const order: string[] = [];
    const consumeStarterAllowance = jest.fn().mockImplementation(async () => {
      order.push("pre_debit");
      return { ok: true, reason: "consumed", remainingMicroUsd: 998_000, remainingDailyMicroUsd: 248_000, dayUtc: "2026-12-02" };
    });
    const refundStarterAllowance = jest.fn().mockImplementation(async () => {
      order.push("refund_delta");
      return { ok: true, reason: "refunded", remainingMicroUsd: 999_910, remainingDailyMicroUsd: 249_910, dayUtc: "2026-12-02" };
    });
    const fetchFn = jest.fn().mockImplementation(async () => {
      order.push("venice");
      return okChatResponse("Hey there!", 100, 50);
    });

    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance,
        refundStarterAllowance,
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(order).toEqual(["pre_debit", "venice", "refund_delta"]);
    expect(result.body.billing.source).toBe("starter_allowance");
    expect(result.body.billing.starterAllowance?.remainingMicroUsd).toBe(999_910);
    const sentPayload = JSON.parse((fetchFn.mock.calls[0][1] as RequestInit).body as string);
    expect(sentPayload.model).toBe("deepseek-v4-1-flash");
  });

  it("never calls Venice when atomic Starter pre-debit loses a concurrent cap race", async () => {
    const fetchFn = jest.fn();
    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Race" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({
          ok: false,
          reason: "daily_cap_reached",
          remainingMicroUsd: 750_000,
          remainingDailyMicroUsd: 0,
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(429);
    expect(result.body.error).toBe("starter_daily_cap_reached");
  });

  it("refunds full Starter pre-debit if upstream Venice returns 503", async () => {
    const refundStarterAllowance = jest.fn().mockResolvedValue({ ok: true, reason: "refunded" });
    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({ ok: true, reason: "consumed", dayUtc: "2026-12-02" }),
        refundStarterAllowance,
        fetchFn: jest.fn().mockResolvedValue(new Response("boom", { status: 503 })) as unknown as typeof fetch,
      }),
    );

    expect(result).toEqual({ ok: false, status: 502, body: { error: "managed_reply_failed" } });
    expect(refundStarterAllowance).toHaveBeenCalledTimes(1);
  });

  it("prefers card USD over larger hermesos token balance and records usage/financial events", async () => {
    const createReservation = jest.fn().mockResolvedValue({ id: "res-1" });
    const captureReservation = jest.fn().mockResolvedValue({ captured: true, capturedMicroUsd: 90, releasedMicroUsd: 100 });
    const recordWalletUsage = jest.fn().mockResolvedValue(undefined);
    const getWalletSummary = jest
      .fn()
      .mockResolvedValueOnce({
        card: { totalValueMicroUsd: 2_000_000, reservedMicroUsd: 0, availableMicroUsd: 2_000_000 },
        hermesos: { totalValueMicroUsd: 20_000_000, reservedMicroUsd: 0, availableMicroUsd: 20_000_000, remainingTokenAmountRaw: "100" },
      })
      .mockResolvedValueOnce({
        card: { totalValueMicroUsd: 1_999_910, reservedMicroUsd: 0, availableMicroUsd: 1_999_910 },
        hermesos: { totalValueMicroUsd: 20_000_000, reservedMicroUsd: 0, availableMicroUsd: 20_000_000, remainingTokenAmountRaw: "100" },
      });

    const result = await runLiteManagedInference(
      { userId: "user_alice", agentId: "22222222-2222-4222-8222-222222222222", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim({ daily_spent_micro_usd: 250_000, spent_micro_usd: 250_000 }),
        getWalletSummary,
        createReservation,
        captureReservation,
        recordWalletUsage,
        fetchFn: jest.fn().mockResolvedValue(okChatResponse("Card reply", 100, 50)) as unknown as typeof fetch,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.billing.source).toBe("managed_venice");
    expect(result.body.billing.walletType).toBe("card");
    expect(result.body.billing.managedVeniceAvailableMicroUsd).toBe(21_999_910);
    expect(createReservation).toHaveBeenCalledWith(expect.objectContaining({ walletType: "card" }));
    expect(recordWalletUsage).toHaveBeenCalledTimes(1);
  });

  it("does NOT release hold when captureReservation throws after Venice 200 OK; files reconciliation instead", async () => {
    const releaseReservation = jest.fn();
    const fileReconciliation = jest.fn().mockResolvedValue(undefined);
    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 5_000_000, reservedMicroUsd: 0, availableMicroUsd: 5_000_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation: jest.fn().mockResolvedValue({ id: "res-1" }),
        captureReservation: jest.fn().mockRejectedValue(new Error("db_timeout")),
        releaseReservation,
        fileReconciliation,
        fetchFn: jest.fn().mockResolvedValue(okChatResponse("Paid reply", 100, 50)) as unknown as typeof fetch,
      }),
    );

    expect(result.ok).toBe(true);
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(fileReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "lite_managed_capture_failed" }),
    );
  });

  it("blocks suspended holder accounts from spending Starter credits", async () => {
    const consumeStarterAllowance = jest.fn();
    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        isStarterAccountActive: async () => false,
        consumeStarterAllowance,
      }),
    );

    expect(consumeStarterAllowance).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(402);
    expect(result.body.error).toBe("managed_credits_required");
  });

  it("accepts bounded inline base64 image parts on user messages and routes them to the Venice vision model", async () => {
    const fetchFn = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: LITE_VENICE_VISION_MODEL,
          choices: [{ message: { role: "assistant", content: "That's a clean screenshot." } }],
          usage: { prompt_tokens: 400, completion_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const result = await runLiteManagedInference(
      {
        userId: "user_alice",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is in this screenshot?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X90AAAAASUVORK5CYII=" } },
            ],
          },
        ],
      },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({
          ok: true,
          reason: "consumed",
          remainingMicroUsd: 990_000,
          remainingDailyMicroUsd: 240_000,
          dayUtc: "2026-12-02",
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );
    expect(result.ok).toBe(true);
    const sentPayload = JSON.parse((fetchFn.mock.calls[0][1] as RequestInit).body as string);
    expect(sentPayload.model).toBe(LITE_VENICE_VISION_MODEL);
    expect(Array.isArray(sentPayload.messages[0].content)).toBe(true);
  });

  it("returns 402 managed_credits_required when Starter is exhausted and wallet reservation fails", async () => {
    const result = await runLiteManagedInference(
      { userId: "user_alice", messages: [{ role: "user", content: "Hi" }] },
      makeDeps({
        readStarterClaim: async () => makeClaim({ spent_micro_usd: 1_000_000 }),
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 500_000, reservedMicroUsd: 0, availableMicroUsd: 500_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation: jest.fn().mockRejectedValue(new ManagedVeniceInsufficientBalanceError()),
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(402);
    expect(result.body.error).toBe("managed_credits_required");
  });

  it("disables Venice's default system prompt and applies validated temperature", async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(okChatResponse("Sharp reply"))
      .mockResolvedValueOnce(okChatResponse("Worker reply"));

    const starterRes = await runLiteManagedInference(
      {
        userId: "user_alice",
        messages: [{ role: "user", content: "Hey" }],
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({
          ok: true,
          reason: "consumed",
          remainingMicroUsd: 999_000,
          remainingDailyMicroUsd: 249_000,
        }),
      }),
    );
    expect(starterRes.ok).toBe(true);
    const starterBody = JSON.parse(String(fetchFn.mock.calls[0][1].body));
    expect(starterBody.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(starterBody.temperature).toBe(0.78);

    const workerRes = await runLiteManagedInference(
      {
        userId: "user_alice",
        messages: [{ role: "user", content: "Run research" }],
        temperature: 0.45,
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 5_000_000, reservedMicroUsd: 0, availableMicroUsd: 5_000_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation: jest.fn().mockResolvedValue({ reservationId: "res-temp-1" }),
        captureReservation: jest.fn().mockResolvedValue({ capturedMicroUsd: 100 }),
      }),
    );
    expect(workerRes.ok).toBe(true);
    const workerBody = JSON.parse(String(fetchFn.mock.calls[1][1].body));
    expect(workerBody.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(workerBody.temperature).toBe(0.45);
  });

  it("bills explicit frontier Venice models strictly to Managed Wallet (never Starter allowance) and rejects unknown models", async () => {
    const consumeStarterAllowance = jest.fn();
    const unknown = await runLiteManagedInference(
      {
        userId: "user_alice",
        model: "nonexistent-model-xyz",
        messages: [{ role: "user", content: "Hi" }],
      },
      makeDeps({ readStarterClaim: async () => makeClaim(), consumeStarterAllowance }),
    );
    expect(unknown).toEqual({ ok: false, status: 400, body: { error: "invalid_model" } });
    expect(consumeStarterAllowance).not.toHaveBeenCalled();

    // Even with $1 Starter allowance intact, frontier model refuses if paid wallet is empty
    const noWallet = await runLiteManagedInference(
      {
        userId: "user_alice",
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "Hi" }],
      },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance,
        getWalletSummary: async () => null,
      }),
    );
    expect(noWallet.ok).toBe(false);
    if (!noWallet.ok) {
      expect(noWallet.status).toBe(402);
      expect(noWallet.body.error).toBe("managed_credits_required");
    }
    expect(consumeStarterAllowance).not.toHaveBeenCalled();

    // With Managed Wallet balance, bills the selected frontier model cleanly
    const fetchFn = jest.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: "claude-sonnet-4-6",
          choices: [{ message: { role: "assistant", content: "Sonnet reply" } }],
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const paidRes = await runLiteManagedInference(
      {
        userId: "user_alice",
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "Hi" }],
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance,
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 5_000_000, reservedMicroUsd: 0, availableMicroUsd: 5_000_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation: jest.fn().mockResolvedValue({ reservationId: "res-frontier-1" }),
        captureReservation: jest.fn().mockResolvedValue({ capturedMicroUsd: 500 }),
      }),
    );
    expect(paidRes.ok).toBe(true);
    if (paidRes.ok) {
      expect(paidRes.body.model).toBe("claude-sonnet-4-6");
      expect(paidRes.body.billing.source).toBe("managed_venice");
    }
    expect(consumeStarterAllowance).not.toHaveBeenCalled();
  });

  it("routes provider='codex' to ChatGPT Codex inference without touching Starter or Venice credits", async () => {
    const consumeStarterAllowance = jest.fn();
    const getWalletSummary = jest.fn();
    const fetchFn = jest.fn().mockResolvedValueOnce(
      new Response(
        'data: {"type":"response.completed","response":{"model":"gpt-6.2-astra","output":[{"type":"message","content":[{"type":"output_text","text":"From GPT-6.2 Astra"}]}]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const res = await runLiteManagedInference(
      {
        userId: "user_alice",
        provider: "codex",
        model: "gpt-6.2-astra",
        messages: [{ role: "user", content: "Hello" }],
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        consumeStarterAllowance,
        getWalletSummary,
        codexDeps: {
          loadBundle: async () => ({
            bundle: { accessToken: "tok", refreshToken: "rt", lastRefresh: "2026-12-03T12:00:00Z" },
            encryptedKey: "enc",
            vaultKeyId: "k1",
          }),
        },
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.body.model).toBe("gpt-6.2-astra");
      expect(res.body.billing).toEqual({
        source: "chatgpt_codex",
        model: "gpt-6.2-astra",
        costMicroUsd: 0,
      });
    }
    expect(consumeStarterAllowance).not.toHaveBeenCalled();
    expect(getWalletSummary).not.toHaveBeenCalled();
  });

  it("accepts Pip's full 30+ function toolset without rejecting at MAX_TOOLS", async () => {
    const fetchFn = jest.fn().mockResolvedValueOnce(okChatResponse("All tools accepted.", 80, 20));
    const manyTools = Array.from({ length: 32 }, (_, i) => ({
      type: "function",
      function: { name: `tool_${i}`, description: "test", parameters: { type: "object", properties: {} } },
    }));
    const res = await runLiteManagedInference(
      {
        userId: "user_alice",
        messages: [{ role: "user", content: "Check my computer screen" }],
        tools: manyTools,
      },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({
          ok: true,
          reason: "consumed",
          remainingMicroUsd: 998_000,
          remainingDailyMicroUsd: 248_000,
          dayUtc: "2026-12-02",
        }),
        refundStarterAllowance: jest.fn().mockResolvedValue({
          ok: true,
          reason: "refunded",
          remainingMicroUsd: 999_900,
          remainingDailyMicroUsd: 249_900,
          dayUtc: "2026-12-02",
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );
    expect(res.ok).toBe(true);
  });

  it("streams Venice SSE deltas with stream_options.include_usage and settles exact usage", async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":"Hello "},"finish_reason":null}]}\n\n',
      'data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":"world!"},"finish_reason":"stop"}]}\n\n',
      'data: {"model":"deepseek-v4-1-flash","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":40}}\n\n',
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of sseChunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    const fetchFn = jest.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body ?? "{}"));
      expect(sent.stream).toBe(true);
      expect(sent.stream_options).toEqual({ include_usage: true });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    });
    const deltas: string[] = [];
    const refundStarter = jest.fn().mockResolvedValue({
      ok: true,
      reason: "refunded",
      remainingMicroUsd: 999_900,
      remainingDailyMicroUsd: 249_900,
      dayUtc: "2026-12-02",
    });
    const res = await runLiteManagedInference(
      {
        userId: "user_stream_venice",
        messages: [{ role: "user", content: "Stream please" }],
        onDelta: (d) => deltas.push(d),
      },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({
          ok: true,
          reason: "consumed",
          remainingMicroUsd: 998_000,
          remainingDailyMicroUsd: 248_000,
          dayUtc: "2026-12-02",
        }),
        refundStarterAllowance: refundStarter,
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );
    expect(res.ok).toBe(true);
    expect(deltas).toEqual(["Hello ", "world!"]);
    if (res.ok) {
      expect((res.body.choices[0] as { message: { content: string } }).message.content).toBe("Hello world!");
      expect(res.body.billing.source).toBe("starter_allowance");
    }
  });

  it("settles partial cost rather than refunding for free if a Venice stream aborts after emitting tokens", async () => {
    const encoder = new TextEncoder();
    const ac = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":"Generated paid tokens already"},"finish_reason":null}]}\n\n'),
        );
        controller.enqueue(
          encoder.encode('data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":" second chunk"},"finish_reason":null}]}\n\n'),
        );
      },
    });
    const consumeStarter = jest.fn().mockResolvedValue({
      ok: true,
      reason: "consumed",
      remainingMicroUsd: 998_000,
      remainingDailyMicroUsd: 248_000,
      dayUtc: "2026-12-02",
    });
    const refundStarter = jest.fn().mockResolvedValue({
      ok: true,
      reason: "refunded",
      remainingMicroUsd: 999_500,
      remainingDailyMicroUsd: 249_500,
      dayUtc: "2026-12-02",
    });
    const res = await runLiteManagedInference(
      {
        userId: "user_partial_abort",
        messages: [{ role: "user", content: "Abort mid stream" }],
        onDelta: () => {
          ac.abort();
        },
        signal: ac.signal,
      },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: consumeStarter,
        refundStarterAllowance: refundStarter,
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ) as unknown as typeof fetch,
      }),
    );
    expect(res.ok).toBe(false);
    // Pre-debit was 2000+ or estimated; refund must be strictly LESS than full pre-debit (partial tokens billed).
    const preDebitCost = consumeStarter.mock.calls[0][0].costMicroUsd;
    if (refundStarter.mock.calls.length > 0) {
      expect(refundStarter.mock.calls[0][0].refundMicroUsd).toBeLessThan(preDebitCost);
    }
  });

  it("tags usage-less/aborted Managed Wallet streams with managed_venice_observed_output_capture so reconciliation never auto-refunds", async () => {
    const encoder = new TextEncoder();
    const ac = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"model":"claude-opus-4-8","choices":[{"delta":{"content":"Expensive partial"},"finish_reason":null}]}\n\n'),
        );
        controller.enqueue(
          encoder.encode('data: {"model":"claude-opus-4-8","choices":[{"delta":{"content":" more"},"finish_reason":null}]}\n\n'),
        );
      },
    });
    const recordWalletUsage = jest.fn().mockResolvedValue(undefined);
    const captureReservation = jest.fn().mockResolvedValue(undefined);
    const releaseReservation = jest.fn().mockResolvedValue(undefined);
    const res = await runLiteManagedInference(
      {
        userId: "user_wallet_abort",
        model: "claude-opus-4-8",
        messages: [{ role: "user", content: "Abort wallet stream" }],
        onDelta: () => {
          ac.abort();
        },
        signal: ac.signal,
      },
      makeDeps({
        readStarterClaim: async () => null,
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 5_000_000, reservedMicroUsd: 0, availableMicroUsd: 5_000_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation: jest.fn().mockResolvedValue({ id: "res_wallet_1" }),
        captureReservation,
        releaseReservation,
        recordWalletUsage,
        fetchFn: jest.fn().mockResolvedValueOnce(
          new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ) as unknown as typeof fetch,
      }),
    );
    expect(res.ok).toBe(false);
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(captureReservation).toHaveBeenCalledTimes(1);
    expect(recordWalletUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          pricingPolicy: "managed_venice_observed_output_capture",
          streamAborted: true,
        }),
      }),
    );
  });
});
