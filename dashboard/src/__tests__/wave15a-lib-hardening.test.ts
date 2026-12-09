import { computeVvvHoldingUsd } from "@/lib/billing/venice-compute-boost";
import { validateProviderApiKey } from "@/lib/services/provider-validation";
import { consumeCloudStarterAllowance, refundCloudStarterAllowance } from "@/lib/billing/cloud-holder-eligibility";
import { hivraAgentTunnelJournal } from "@/lib/hivra/agent-tunnel-provisioning";
import { getHomeConnectorStatus } from "@/lib/infrastructure/home-connector-client";
import { getAgent } from "@/lib/hivra/agent-api";
import { searchAnalyticsQuery } from "@/lib/seo/gsc-client";
import { generateTextEmbedding } from "@/lib/agent-network/brain-embeddings";
import { DEFAULT_INGRESS_DEPS } from "@/lib/hivra/ingress/enable";

describe("wave15a dashboard/src/lib hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("computeVvvHoldingUsd rejects invalid threshold/decimals/negative balance and avoids Infinity/Infinity NaN", () => {
    expect(() => computeVvvHoldingUsd(-1n, "10", 100)).toThrow(/negative/i);
    expect(() => computeVvvHoldingUsd(10n, "10", Number.NaN)).toThrow(/threshold/i);
    expect(() => computeVvvHoldingUsd(10n, "10", 100, -1)).toThrow(/decimals/i);

    // Huge raw balance + high decimal precision used to overflow Number(rawProduct) / Number(scale) into NaN
    const hugeBalance = 10n ** 300n;
    const res = computeVvvHoldingUsd(hugeBalance, "2.50000000000000000000", 100, 77);
    expect(Number.isFinite(res.usdValue)).toBe(true);
    expect(res.meetsThreshold).toBe(true);
  });

  it("validateProviderKey cancels response body on 200 OK and safely handles non-string error fields", async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel },
    } as unknown as Response);

    const okRes = await validateProviderApiKey("openai", "sk-test-1234567890");
    expect(okRes).toEqual({ valid: true });
    expect(cancel).toHaveBeenCalledTimes(1);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: { nested: true } } }),
    } as unknown as Response);

    const errRes = await validateProviderApiKey("openai", "sk-bad-1234567890");
    expect(errRes).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("consume/refund cloud starter allowance rejects NaN, Infinity, and <= 0 before calling RPC", async () => {
    const rpc = jest.fn();
    const fakeDb = { from: jest.fn(), rpc } as unknown as Parameters<typeof consumeCloudStarterAllowance>[0]["db"];

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -50]) {
      const c = await consumeCloudStarterAllowance({ userId: "u1", costMicroUsd: bad, db: fakeDb });
      expect(c).toEqual({ ok: false, reason: "invalid_cost" });

      const r = await refundCloudStarterAllowance({ userId: "u1", refundMicroUsd: bad, dayUtc: "2026-12-08", db: fakeDb });
      expect(r).toEqual({ ok: false, reason: "invalid_refund" });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("hivraAgentTunnelJournal rejects PostgREST filter injection characters in hostname and tunnelId", async () => {
    const journal = hivraAgentTunnelJournal({
      userId: "user_1",
      agentId: "agent_1",
      operationId: "op_1",
    });

    await expect(
      journal.cancelBeforeCreate({ hostname: "box.example.com,status.eq.running" }),
    ).rejects.toThrow(/Invalid tunnel hostname/);

    await expect(
      journal.cleanupConfirmed({ tunnelId: "abc,user_id.neq.me", hostname: "box.example.com" }),
    ).rejects.toThrow(/Invalid tunnel identity/);
  });

  it("home-connector-client and agent-api URL-encode path parameters", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
      json: async () => ({ success: false }),
    } as unknown as Response);
    global.fetch = fetchMock;

    await getHomeConnectorStatus("../admin?x=1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/infrastructure/home-connector/..%2Fadmin%3Fx%3D1",
      expect.objectContaining({ cache: "no-store" }),
    );

    await getAgent("../other/secret");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/hivra/agents/..%2Fother%2Fsecret",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("DEFAULT_INGRESS_DEPS.edgeHealthy rejects malformed hostnames before fetch", async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock;

    expect(await DEFAULT_INGRESS_DEPS.edgeHealthy("attacker.test/evil#")).toBe(false);
    expect(await DEFAULT_INGRESS_DEPS.edgeHealthy("user@attacker.test")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brain-embeddings sends redirect: error and cancels non-OK response bodies", async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      body: { cancel },
    } as unknown as Response);

    const emb = await generateTextEmbedding("hello world", {
      provider: "openai_compatible",
      model: "text-embedding-3-small",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.openai.com/v1/embeddings",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(emb.model).toBe("local-trigram-v1");
  });

  it("gsc-client clamps non-positive rowLimit to >= 1 instead of burning 100 pages", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "tok-test", expires_in: 3600 }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ rows: [] }),
      } as unknown as Response);
    global.fetch = fetchMock;

    const rows = await searchAnalyticsQuery(
      "https://example.com/",
      { startDate: "2026-12-01", endDate: "2026-12-02", dimensions: ["query"], rowLimit: 0 },
      { client_email: "wave15a-test@example.iam.gserviceaccount.com", private_key: privateKey },
    );

    expect(rows).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit)?.body ?? "{}"));
    expect(body.rowLimit).toBe(1);
  });
});
