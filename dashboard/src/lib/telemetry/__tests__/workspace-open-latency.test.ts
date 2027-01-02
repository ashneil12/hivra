/** @jest-environment node */
jest.mock("server-only", () => ({}));

const mockAfter = jest.fn();
const mockInsert = jest.fn();

jest.mock("next/server", () => ({
  after: (cb: () => unknown) => mockAfter(cb),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      insert: (...args: unknown[]) => mockInsert(...args),
    })),
  },
}));

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import {
  clampDurationMs,
  elapsedMsSince,
  extractOpenIdFromHeaders,
  OPEN_ID_HEADER,
  parseOpenId,
  recordWorkspaceOpenSpan,
  resolveOpenId,
  sanitizeOpenLatencyDetail,
  scheduleProvisionAppReadySpan,
  scheduleWorkspaceOpenSpan,
} from "../workspace-open-latency";

const OPEN_ID = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";

describe("workspace-open-latency telemetry helper", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInsert.mockResolvedValue({ error: null });
    mockAfter.mockImplementation((cb: () => unknown) => {
      void cb();
    });
  });

  it("validates UUID open_ids strictly and falls back to a fresh UUID in resolveOpenId", () => {
    expect(parseOpenId(`  ${OPEN_ID.toUpperCase()}  `)).toBe(OPEN_ID);
    expect(parseOpenId("not-a-uuid")).toBeNull();
    expect(parseOpenId("")).toBeNull();
    expect(parseOpenId(null)).toBeNull();

    const headers = new Headers({ [OPEN_ID_HEADER]: OPEN_ID.toUpperCase() });
    expect(extractOpenIdFromHeaders(headers)).toBe(OPEN_ID);
    expect(extractOpenIdFromHeaders(new Headers({ [OPEN_ID_HEADER]: "bad" }))).toBeNull();

    expect(resolveOpenId("bad", OPEN_ID)).toBe(OPEN_ID);
    expect(parseOpenId(resolveOpenId("bad", null))).not.toBeNull();
  });

  it("clamps duration_ms and computes elapsedMsSince safely", () => {
    expect(clampDurationMs(-50)).toBe(0);
    expect(clampDurationMs(123.6)).toBe(124);
    expect(clampDurationMs(999_999_999)).toBe(86_400_000);
    expect(clampDurationMs(Number.NaN)).toBe(0);

    expect(elapsedMsSince("2027-01-02T04:00:00.000Z", Date.parse("2027-01-02T04:00:12.500Z"))).toBe(12_500);
    expect(elapsedMsSince("invalid-date", 1_000)).toBeNull();
  });

  it("strips PII, secrets, URLs, hostnames, IPs, emails, and forbidden keys while preserving long snake_case enums", () => {
    const sanitized = sanitizeOpenLatencyDetail({
      wake_ms: 1420.4,
      container_handoff_observed: true,
      via: "ingress",
      evidence: "remote_desktop_capability_receipt",
      reason: "portable_kvm_owner_wake_required",
      session_id: SESSION_ID.toUpperCase(),
      // Forbidden keys & unsafe values that must NEVER persist:
      api_token: "test-placeholder",
      secret: "test-placeholder",
      cookie: "session=abc",
      email: "user@example.com",
      chat_url: "https://box.example.test",
      authorization: "Bearer test-placeholder",
      hostname_val: "box-123.agents.hermesos.cloud",
      ipv4_val: "10.250.20.93",
      prefixed_secret: "hrs1_placeholder",
      free_text: "hello world with spaces",
      long_hex: "0123456789abcdef0123456789abcdef",
      nested: { a: 1 },
    });

    expect(sanitized).toEqual({
      wake_ms: 1420,
      container_handoff_observed: true,
      via: "ingress",
      evidence: "remote_desktop_capability_receipt",
      reason: "portable_kvm_owner_wake_required",
      session_id: SESSION_ID,
    });
  });

  it("blocks secret/token prefixes, uppercase/mixed-case blobs, embedded hex digests, Clerk IDs, and prototype keys", () => {
    const supabaseStyle = ["sbp", "0123456789abcdef0123456789abcdef01234567"].join("_");
    const stripeStyle = ["sk", "live", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"].join("_");
    const ghAppStyle = ["ghs", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"].join("_");
    const ghPatStyle = ["github", "pat", "zzzzzzzzzzzzzzzzzzzzzzzz"].join("_");
    const npmStyle = ["npm", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"].join("_");
    const hfStyle = ["hf", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"].join("_");
    const awsStyle = ["AK", "IA", "0123456789ABCDEF"].join("");
    const upperHex = "0123456789ABCDEF0123456789ABCDEF";
    const mixedAlpha = "AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGhIj";
    const clerkUser = ["user", "2abc123def456"].join("_");
    const embeddedDigest = "prefix_a1b2c3d4e5f60718_suffix";

    const sanitized = sanitizeOpenLatencyDetail({
      constructor: "polluted",
      prototype: "polluted",
      user_id: "u_123",
      pkce_verifier: "abc",
      access_key: "abc",
      signature: "abc",
      a: supabaseStyle,
      b: awsStyle,
      c: upperHex,
      d: mixedAlpha,
      e: clerkUser,
      g: stripeStyle,
      h: embeddedDigest,
      i: ghAppStyle,
      j: ghPatStyle,
      k: npmStyle,
      l: hfStyle,
      f: "safe_enum_value",
    });

    expect(Object.prototype.hasOwnProperty.call(sanitized, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(sanitized, "prototype")).toBe(false);
    expect(sanitized).toEqual({ f: "safe_enum_value" });
  });

  it("anchors app_ready total_provision_ms on immutable createdAt even if recovery rewrote operation_started_at", () => {
    const nowMs = Date.parse("2027-01-02T04:15:00.000Z");
    const result = scheduleProvisionAppReadySpan({
      agentId: RESOURCE_ID,
      operationId: OPEN_ID,
      agentType: "linux-desktop",
      evidence: "remote_desktop_capability_receipt",
      source: "recover-stuck-provisioning",
      createdAt: "2027-01-02T04:00:00.000Z",
      operationStartedAt: "2027-01-02T04:14:55.000Z",
      operationPayload: { container_ready_at: "2027-01-02T04:05:00.000Z" },
      nowMs,
    });

    expect(result).toEqual({ totalProvisionMs: 900_000, containerToAppMs: 600_000 });
    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "app_ready",
        duration_ms: 600_000,
        detail: {
          evidence: "remote_desktop_capability_receipt",
          container_handoff_observed: true,
          total_provision_ms: 900_000,
          container_ready_ms: 300_000,
        },
      }),
    );
  });

  it("inserts a sanitized span into workspace_open_latency_events and swallows DB failures", async () => {
    const ok = await recordWorkspaceOpenSpan({
      openId: OPEN_ID,
      resourceKind: "hivra_agent",
      resourceId: RESOURCE_ID,
      stage: "wake_agent",
      outcome: "ok",
      durationMs: 1250.4,
      source: "api-hivra-agent-wake",
      runtime: "claude-code",
      detail: {
        healthz_ms: 340,
        email: "must-drop@example.com",
      },
    });

    expect(ok).toBe(true);
    expect(mockInsert).toHaveBeenCalledWith({
      open_id: OPEN_ID,
      resource_kind: "hivra_agent",
      resource_id: RESOURCE_ID,
      stage: "wake_agent",
      outcome: "ok",
      duration_ms: 1250,
      source: "api-hivra-agent-wake",
      runtime: "claude-code",
      detail: { healthz_ms: 340 },
    });

    mockInsert.mockRejectedValueOnce(new Error("db offline"));
    await expect(
      recordWorkspaceOpenSpan({
        openId: OPEN_ID,
        resourceKind: "hivra_agent",
        resourceId: RESOURCE_ID,
        stage: "wake_agent",
        outcome: "ok",
        durationMs: 100,
        source: "api-hivra-agent-wake",
      }),
    ).resolves.toBe(false);
  });

  it("schedules spans off-critical-path via after() and falls back safely outside a request scope", async () => {
    scheduleWorkspaceOpenSpan({
      openId: OPEN_ID,
      resourceKind: "hivra_agent",
      resourceId: RESOURCE_ID,
      stage: "broker_issue",
      outcome: "ok",
      durationMs: 42,
      source: "api-workspace-sessions-issue",
    });
    expect(mockAfter).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledTimes(1);

    mockInsert.mockClear();
    mockAfter.mockImplementationOnce(() => {
      throw new Error("after() was called outside a request scope");
    });

    expect(() =>
      scheduleWorkspaceOpenSpan({
        openId: OPEN_ID,
        resourceKind: "hivra_agent",
        resourceId: RESOURCE_ID,
        stage: "broker_exchange",
        outcome: "ok",
        durationMs: 35,
        source: "api-workspace-sessions-exchange",
      }),
    ).not.toThrow();

    await Promise.resolve();
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });
});
