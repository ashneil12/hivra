import crypto from "node:crypto";
import { NextRequest } from "next/server";

import { POST } from "../route";
import { normalizeUsageRows } from "../usage-normalization";
import { supabaseAdmin } from "@/lib/supabase";
import { decryptApiKey } from "@/lib/crypto";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: jest.fn(), rpc: jest.fn() },
}));

jest.mock("@/lib/crypto", () => ({
  decryptApiKey: jest.fn(),
}));

const ORIGINAL_ENV = process.env;

function makeRequest(body: unknown, authorization?: string) {
  return new Request("http://localhost/api/agent-usage/ingest", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function mockInstance(row: unknown) {
  const instanceQuery = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    neq: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: row, error: null }),
  };
  const upsert = jest.fn().mockResolvedValue({ error: null });
  const snapshots = { upsert };

  (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
    if (table === "hermes_instances") return instanceQuery;
    if (table === "instance_usage_snapshots") return snapshots;
    throw new Error(`Unexpected table ${table}`);
  });

  return { instanceQuery, upsert };
}

function mockOperatorSource(row: unknown) {
  const instanceQuery = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    neq: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
  };
  const sourceQuery = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: row, error: null }),
  };
  const upsert = jest.fn().mockResolvedValue({ error: null });
  const snapshots = { upsert };

  (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
    if (table === "hermes_instances") return instanceQuery;
    if (table === "operator_usage_sources") return sourceQuery;
    if (table === "operator_usage_snapshots") return snapshots;
    throw new Error(`Unexpected table ${table}`);
  });

  return { instanceQuery, sourceQuery, upsert };
}

const VALID_BODY = {
  instanceId: "00000000-0000-4000-8000-000000001032",
  days: [
    {
      stat_date: "2026-05-27",
      input_tokens: 100,
      output_tokens: 40,
      cache_read_tokens: 500,
      reasoning_tokens: 7,
      estimated_cost_usd: 0.03,
      sessions: 2,
      api_calls: 6,
      by_model: { "gpt-5.5": { tokens: 140, requests: 6 } },
      by_provider: { "openai-codex": { tokens: 140, requests: 6 } },
    },
  ],
};

describe("normalizeUsageRows", () => {
  it("normalizes totals and legacy day/estimated_cost field names", () => {
    expect(
      normalizeUsageRows([
        {
          day: "2026-05-27",
          input_tokens: 10,
          output_tokens: 5,
          estimated_cost: 0.02,
        },
      ])
    ).toEqual([
      expect.objectContaining({
        stat_date: "2026-05-27",
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        estimated_cost_usd: 0.02,
        by_model: {},
        by_provider: {},
      }),
    ]);
  });

  it("rejects invalid dates, impossible calendar dates, duplicates, and negative counters", () => {
    expect(normalizeUsageRows([{ stat_date: "2026-5-7", input_tokens: 1, output_tokens: 1 }])).toBeNull();
    expect(normalizeUsageRows([{ stat_date: "2026-02-31", input_tokens: 1, output_tokens: 1 }])).toBeNull();
    expect(
      normalizeUsageRows([
        { stat_date: "2026-05-27", input_tokens: 1, output_tokens: 1 },
        { stat_date: "2026-05-27", input_tokens: 2, output_tokens: 2 },
      ])
    ).toBeNull();
    expect(normalizeUsageRows([{ stat_date: "2026-05-27", input_tokens: -1, output_tokens: 1 }])).toBeNull();
  });
});

describe("POST /api/agent-usage/ingest", () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...ORIGINAL_ENV };
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (decryptApiKey as jest.Mock).mockReturnValue("agent-secret");
    (supabaseAdmin!.rpc as jest.Mock).mockResolvedValue({ error: null });
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    consoleErrorSpy.mockRestore();
  });

  it("returns 401 without a bearer", async () => {
    mockInstance({ api_server_key_encrypted: "enc" });
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(401);
    expect(supabaseAdmin!.from).not.toHaveBeenCalled();
  });

  it("returns 401 when the bearer does not match the instance key", async () => {
    mockInstance({ api_server_key_encrypted: "enc" });
    const res = await POST(makeRequest(VALID_BODY, "Bearer wrong"));
    expect(res.status).toBe(401);
  });

  it("upserts aggregate usage rows without running synchronous rollup RPCs", async () => {
    const { instanceQuery, upsert } = mockInstance({ api_server_key_encrypted: "enc" });

    const res = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      ingested: 1,
      instanceId: VALID_BODY.instanceId,
      source: "agent_usage_beacon",
      rollupOk: true,
      rollupDeferred: true,
    });
    expect(instanceQuery.eq).toHaveBeenCalledWith("id", VALID_BODY.instanceId);
    expect(upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          instance_id: VALID_BODY.instanceId,
          stat_date: "2026-05-27",
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 140,
          cache_read_tokens: 500,
          reasoning_tokens: 7,
          estimated_cost_usd: 0.03,
          sessions: 2,
          api_calls: 6,
          by_model: { "gpt-5.5": { tokens: 140, requests: 6 } },
          by_provider: { "openai-codex": { tokens: 140, requests: 6 } },
          source: "agent_usage_beacon",
        }),
      ],
      { onConflict: "instance_id,stat_date" }
    );
    expect(supabaseAdmin!.rpc).not.toHaveBeenCalledWith("compute_platform_stats_snapshot", expect.anything());
  });

  it("accepts a registered internal operator source without a prod instance row", async () => {
    const { sourceQuery, upsert } = mockOperatorSource({
      id: VALID_BODY.instanceId,
      name: "PB10 Augustine",
      source_type: "internal_operator_canary",
      api_key_sha256: sha256Hex("agent-secret"),
      active: true,
    });

    const res = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ ingested: 1, instanceId: VALID_BODY.instanceId, source: "operator_usage_beacon" });
    expect(sourceQuery.eq).toHaveBeenCalledWith("id", VALID_BODY.instanceId);
    expect(sourceQuery.eq).toHaveBeenCalledWith("active", true);
    expect(upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          source_id: VALID_BODY.instanceId,
          stat_date: "2026-05-27",
          source_type: "internal_operator_canary",
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 140,
          cache_read_tokens: 500,
          reasoning_tokens: 7,
          source: "operator_usage_beacon",
        }),
      ],
      { onConflict: "source_id,stat_date" }
    );
    expect(supabaseAdmin!.rpc).not.toHaveBeenCalledWith("compute_platform_stats_snapshot", expect.anything());
  });

  it("rejects an operator source when the bearer hash does not match", async () => {
    mockOperatorSource({
      id: VALID_BODY.instanceId,
      name: "PB10 Augustine",
      source_type: "internal_operator_canary",
      api_key_sha256: sha256Hex("different-secret"),
      active: true,
    });

    const res = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    expect(res.status).toBe(401);
  });

  // An unknown id, a deleted or keyless instance and a live id with a wrong bearer
  // must look identical from outside, or the response reveals which ids are live.
  it("answers an unknown agent id with the same 401 as a wrong bearer on a live one", async () => {
    mockInstance({ api_server_key_encrypted: "enc" });
    const wrongBearer = await POST(makeRequest(VALID_BODY, "Bearer wrong"));
    const wrongBearerBody = await wrongBearer.json();

    mockOperatorSource(null);
    const unknown = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    const unknownBody = await unknown.json();

    expect(wrongBearer.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknownBody).toEqual(wrongBearerBody);
    expect(unknownBody).toEqual({ success: false, error: "Unauthorized" });
  });

  it("answers a registered operator source whose key was never set with the same 401", async () => {
    mockOperatorSource({
      id: VALID_BODY.instanceId,
      name: "PB10 Augustine",
      source_type: "internal_operator_canary",
      api_key_sha256: null,
      active: true,
    });

    const res = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Unauthorized" });
  });

  it("reports an operator-source lookup failure as a server error, not as a missing agent", async () => {
    mockInstance(null);
    const sourceQuery = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: null, error: { message: "connection reset" } }),
    };
    (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
      if (table === "hermes_instances") return { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), neq: jest.fn().mockReturnThis(), maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }) };
      if (table === "operator_usage_sources") return sourceQuery;
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await POST(makeRequest(VALID_BODY, "Bearer agent-secret"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Failed to load agent" });
  });

  it("caps payloads at 31 daily rows", async () => {
    const days = Array.from({ length: 32 }, (_, idx) => ({
      stat_date: `2026-05-${String((idx % 28) + 1).padStart(2, "0")}`,
      input_tokens: 1,
      output_tokens: 1,
    }));
    mockInstance({ api_server_key_encrypted: "enc" });
    const res = await POST(makeRequest({ instanceId: VALID_BODY.instanceId, days }, "Bearer agent-secret"));
    expect(res.status).toBe(400);
  });

  it("rejects oversized request bodies with 413", async () => {
    mockInstance({ api_server_key_encrypted: "enc" });
    const oversized = {
      instanceId: VALID_BODY.instanceId,
      days: [
        {
          stat_date: "2026-05-27",
          input_tokens: 1,
          output_tokens: 1,
          padding: "x".repeat(300 * 1024),
        },
      ],
    };
    const res = await POST(makeRequest(oversized, "Bearer agent-secret"));
    expect(res.status).toBe(413);
  });

  it("enforces per-instance rate limiting", async () => {
    const rateLimitedInstanceId = "00000000-0000-4000-8000-000000009999";
    mockInstance({ api_server_key_encrypted: "enc" });
    const payload = { ...VALID_BODY, instanceId: rateLimitedInstanceId };

    for (let i = 0; i < 12; i += 1) {
      const res = await POST(makeRequest(payload, "Bearer agent-secret"));
      expect(res.status).toBe(200);
    }

    const blocked = await POST(makeRequest(payload, "Bearer agent-secret"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });
});
