import { createHmac } from "node:crypto";

import {
  sendOpsFatalAdminAlert,
  validateOpsAlertWebhookUrl,
  type OpsFatalAdminAlertInput,
} from "@/lib/email/ops-fatal-admin";
import { reportOpsEvent, reportOpsEventOnce } from "@/lib/ops-events";
import { supabaseAdmin } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

const BASE_INPUT: OpsFatalAdminAlertInput = {
  fingerprint: "a".repeat(64),
  source: "launch_failed",
  title: "Managed launch failed",
  message: "Provisioner returned 503 after timeout",
  route: "/api/instances/launch",
  instanceId: "inst_123",
  userId: "user_456",
  metadata: {
    host: "fixturenode1",
    attempts: 2,
    nested: { apiKey: "should-be-redacted", status: "degraded" },
  },
};

function makeOkResponse(status = 200) {
  const cancel = jest.fn().mockResolvedValue(undefined);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: { cancel },
  } as unknown as Response & { body: { cancel: jest.Mock } };
}

describe("validateOpsAlertWebhookUrl", () => {
  it("accepts valid public HTTPS webhook URLs and strips hash fragments", () => {
    expect(
      validateOpsAlertWebhookUrl("  https://hooks.example.com/webhooks/ops#frag  "),
    ).toEqual({
      ok: true,
      url: "https://hooks.example.com/webhooks/ops",
    });

    expect(
      validateOpsAlertWebhookUrl("https://203.0.113.10:8443/alerts?v=1"),
    ).toEqual({
      ok: true,
      url: "https://203.0.113.10:8443/alerts?v=1",
    });
  });

  it.each([
    ["empty string", "   ", "empty"],
    ["malformed URL", "not a url", "invalid_url"],
    ["http scheme", "http://hooks.example.com/alerts", "https_required"],
    ["file scheme", "file:///etc/passwd", "https_required"],
    ["ftp scheme", "ftp://hooks.example.com/alerts", "https_required"],
    ["embedded credentials", "https://user:pass@hooks.example.com/alerts", "embedded_credentials"],
    ["embedded username only", "https://token@hooks.example.com/alerts", "embedded_credentials"],
    ["localhost", "https://localhost/alerts", "private_hostname"],
    ["subdomain localhost", "https://foo.localhost/alerts", "private_hostname"],
    ["dot local", "https://service.local/alerts", "private_hostname"],
    ["dot internal", "https://metadata.google.internal/computeMetadata/v1/", "private_hostname"],
    ["single-label host", "https://redis/alerts", "single_label_host"],
    ["double-dot numeric host", "https://127.1../alerts", "invalid_hostname"],
    ["IPv4 loopback", "https://127.0.0.1/alerts", "loopback_v4"],
    ["IPv4 loopback decimal", "https://2130706433/alerts", "loopback_v4"],
    ["IPv4 unspecified", "https://0.0.0.0/alerts", "unspecified"],
    ["IPv4 cloud metadata", "https://169.254.169.254/latest/meta-data/", "link_local_v4"],
    ["RFC1918 10/8", "https://10.240.0.5/alerts", "private_v4"],
    ["RFC1918 172.16/12", "https://172.16.0.2/alerts", "private_v4"],
    ["RFC1918 192.168/16", "https://192.168.1.50/alerts", "private_v4"],
    ["CGNAT 100.64/10", "https://100.64.0.1/alerts", "cgnat_v4"],
    ["IPv6 loopback", "https://[::1]/alerts", "loopback_v6"],
    ["IPv6 ULA", "https://[fd12:3456:789a::1]/alerts", "unique_local_v6"],
    ["IPv6 link-local", "https://[fe80::1]/alerts", "link_local_v6"],
    ["IPv6-mapped loopback", "https://[::ffff:127.0.0.1]/alerts", "ipv6_mapped_loopback_v4"],
    ["IPv6-mapped metadata", "https://[::ffff:169.254.169.254]/alerts", "ipv6_mapped_link_local_v4"],
  ])("rejects %s (%s)", (_label, rawUrl, expectedReason) => {
    expect(validateOpsAlertWebhookUrl(rawUrl)).toEqual({
      ok: false,
      reason: expectedReason,
    });
  });
});

describe("sendOpsFatalAdminAlert webhook transport", () => {
  const savedEnv = { ...process.env };
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...savedEnv };
    delete process.env.RESEND_API_KEY;
    delete process.env.HERMES_ADMIN_ALERT_EMAIL;
    delete process.env.TELEGRAM_ADMIN_BOT_TOKEN;
    delete process.env.TELEGRAM_ADMIN_CHAT_ID;
    delete process.env.OPS_ALERT_WEBHOOK_URL;
    delete process.env.OPS_ALERT_WEBHOOK_BEARER_TOKEN;
    delete process.env.OPS_ALERT_WEBHOOK_HMAC_SECRET;

    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    global.fetch = originalFetch;
    warnSpy.mockRestore();
  });

  it("is a silent no-op when OPS_ALERT_WEBHOOK_URL is unset or blank", async () => {
    const res1 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(res1).toEqual({ emailSent: false, telegramSent: false, webhookSent: false });

    process.env.OPS_ALERT_WEBHOOK_URL = "   ";
    const res2 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(res2).toEqual({ emailSent: false, telegramSent: false, webhookSent: false });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("POSTs a compact sanitized JSON alert payload with idempotency header to a valid HTTPS webhook", async () => {
    const webhookUrl = "https://hooks.example.com/api/webhooks/routines/secret-path-token-123";
    process.env.OPS_ALERT_WEBHOOK_URL = webhookUrl;

    const okRes = makeOkResponse(202);
    fetchMock.mockResolvedValueOnce(okRes);

    const result = await sendOpsFatalAdminAlert(BASE_INPUT);

    expect(result).toEqual({ emailSent: false, telegramSent: false, webhookSent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { dispatcher?: unknown },
    ];
    expect(calledUrl).toBe(webhookUrl);
    expect(calledInit.method).toBe("POST");
    expect(calledInit.redirect).toBe("error");
    expect(calledInit.signal).toBeDefined();
    expect(calledInit.dispatcher).toBeDefined();

    const headers = calledInit.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Hivra-Idempotency-Key"]).toBe(`ops-fatal/${BASE_INPUT.fingerprint}`);
    expect(headers.Authorization).toBeUndefined();
    expect(headers["X-Hivra-Signature-256"]).toBeUndefined();
    expect(headers["X-Hivra-Timestamp"]).toBeUndefined();

    const payload = JSON.parse(String(calledInit.body));
    expect(payload).toMatchObject({
      event: "ops_fatal_alert",
      fingerprint: BASE_INPUT.fingerprint,
      source: "launch_failed",
      title: "Managed launch failed",
      message: "Provisioner returned 503 after timeout",
      route: "/api/instances/launch",
      instanceId: "inst_123",
      userId: "user_456",
      metadata: {
        host: "fixturenode1",
        attempts: 2,
        nested: { apiKey: "[REDACTED]", status: "degraded" },
      },
    });
    expect(payload.opsFeedUrl).toMatch(/\/dashboard\/ops$/);
    expect(Number.isFinite(Date.parse(payload.sentAt))).toBe(true);
    expect(okRes.body.cancel).toHaveBeenCalledTimes(1);
  });

  it("attaches optional bearer token and cryptographically verifiable HMAC-SHA256 signature headers", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    process.env.OPS_ALERT_WEBHOOK_BEARER_TOKEN = "  bearer-secret-xyz  ";
    process.env.OPS_ALERT_WEBHOOK_HMAC_SECRET = "  hmac-signing-secret-abc  ";

    fetchMock.mockResolvedValueOnce(makeOkResponse(200));

    const result = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(result.webhookSent).toBe(true);

    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = calledInit.headers as Record<string, string>;
    const rawBody = String(calledInit.body);

    expect(headers.Authorization).toBe("Bearer bearer-secret-xyz");
    expect(headers["X-Hivra-Timestamp"]).toMatch(/^\d{10,}$/);

    const expectedSig = createHmac("sha256", "hmac-signing-secret-abc")
      .update(`${headers["X-Hivra-Timestamp"]}.${rawBody}`)
      .digest("hex");
    expect(headers["X-Hivra-Signature-256"]).toBe(`sha256=${expectedSig}`);
  });

  it("caps oversized metadata safely without breaking JSON structure", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    fetchMock.mockResolvedValueOnce(makeOkResponse(200));

    const result = await sendOpsFatalAdminAlert({
      ...BASE_INPUT,
      metadata: {
        a: "x".repeat(900),
        b: "y".repeat(900),
        c: "z".repeat(900),
        d: "w".repeat(900),
        e: "v".repeat(900),
        f: "u".repeat(900),
      },
    });

    expect(result.webhookSent).toBe(true);
    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(calledInit.body));
    expect(payload.metadata).toEqual({
      _truncated: true,
      preview: expect.stringMatching(/…$/),
    });
    expect(String(payload.metadata.preview).length).toBeLessThanOrEqual(4001);
  });

  it("fails closed on invalid/non-HTTPS/private-IP URLs with zero fetch calls and zero secret URL leakage", async () => {
    const secretUrls = [
      "http://hooks.example.com/routines/SUPER_SECRET_TOKEN_HTTP?k=leak1",
      "https://127.0.0.1/routines/SUPER_SECRET_TOKEN_LOOPBACK?k=leak2",
      "https://169.254.169.254/latest/meta-data/SUPER_SECRET_TOKEN_META",
      "https://10.240.0.4/routines/SUPER_SECRET_TOKEN_RFC1918",
      "https://user:SUPER_SECRET_PASS@hooks.example.com/routines/SUPER_SECRET_CRED",
      "https://[::1]/routines/SUPER_SECRET_TOKEN_V6",
    ];

    for (const url of secretUrls) {
      warnSpy.mockClear();
      process.env.OPS_ALERT_WEBHOOK_URL = url;

      const result = await sendOpsFatalAdminAlert(BASE_INPUT);
      expect(result.webhookSent).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const logged = String(warnSpy.mock.calls[0][0]);
      expect(logged).not.toContain("SUPER_SECRET");
      expect(logged).not.toContain("leak");
      expect(logged).not.toContain(url);
    }
  });

  it("fails closed on non-2xx responses and fetch/timeout errors without throwing or leaking secrets", async () => {
    const secretPath = "SUPER_SECRET_WEBHOOK_PATH_999";
    const secretBearer = "SUPER_SECRET_BEARER_999";
    const secretHmac = "SUPER_SECRET_HMAC_999";
    const webhookUrl = `https://hooks.example.com/api/webhooks/${secretPath}?auth=SECRET_QUERY_999`;

    process.env.OPS_ALERT_WEBHOOK_URL = webhookUrl;
    process.env.OPS_ALERT_WEBHOOK_BEARER_TOKEN = secretBearer;
    process.env.OPS_ALERT_WEBHOOK_HMAC_SECRET = secretHmac;

    // 1. Non-2xx response
    const failRes = makeOkResponse(502);
    fetchMock.mockResolvedValueOnce(failRes);

    const r1 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(r1.webhookSent).toBe(false);
    expect(failRes.body.cancel).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const log1 = String(warnSpy.mock.calls[0][0]);
    expect(log1).toContain("webhook_send_failed");
    expect(log1).toContain("502");
    expect(log1).not.toContain(secretPath);
    expect(log1).not.toContain("SECRET_QUERY_999");
    expect(log1).not.toContain(secretBearer);
    expect(log1).not.toContain(secretHmac);

    // 2. Network/timeout error whose Error.message includes the secret URL
    warnSpy.mockClear();
    const timeoutErr = Object.assign(
      new Error(`request to ${webhookUrl} timed out with ${secretBearer}`),
      { name: "TimeoutError" },
    );
    fetchMock.mockRejectedValueOnce(timeoutErr);

    const r2 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(r2.webhookSent).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const log2 = String(warnSpy.mock.calls[0][0]);
    expect(log2).toContain("webhook_send_threw");
    expect(log2).toContain("timeout");
    expect(log2).not.toContain(secretPath);
    expect(log2).not.toContain("SECRET_QUERY_999");
    expect(log2).not.toContain(secretBearer);
    expect(log2).not.toContain(secretHmac);

    // 3. Undici-wrapped DNS-rebind BlockedAddressError carrying the secret pathname in err.cause
    warnSpy.mockClear();
    const innerSsrfErr = Object.assign(
      new Error(`ssrf_blocked:private_v4 (${webhookUrl} -> 10.240.0.8)`),
      { name: "BlockedAddressError" },
    );
    const wrappedSsrfErr = new TypeError("fetch failed", { cause: innerSsrfErr });
    fetchMock.mockRejectedValueOnce(wrappedSsrfErr);

    const r3 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(r3.webhookSent).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const log3 = String(warnSpy.mock.calls[0][0]);
    expect(log3).toContain("ssrf_blocked:private_v4");
    expect(log3).not.toContain(secretPath);
    expect(log3).not.toContain("SECRET_QUERY_999");

    // 4. Undici-wrapped socket ErrnoException in err.cause
    warnSpy.mockClear();
    const socketErr = Object.assign(new Error(`connect ECONNREFUSED ${webhookUrl}`), {
      code: "ECONNREFUSED",
    });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: socketErr }));

    const r4 = await sendOpsFatalAdminAlert(BASE_INPUT);
    expect(r4.webhookSent).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const log4 = String(warnSpy.mock.calls[0][0]);
    expect(log4).toContain("ECONNREFUSED");
    expect(log4).not.toContain(secretPath);
  });

  it("delivers all customer-impact incident classes without interfering with Telegram delivery", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = "bot-token-test";
    process.env.TELEGRAM_ADMIN_CHAT_ID = "123456";

    const sources = [
      "launch_failed",
      "box_down",
      "box_unreachable",
      "lifecycle_stuck",
      "cron_unhealthy",
    ];

    for (const source of sources) {
      fetchMock.mockResolvedValueOnce(makeOkResponse(200)); // telegram
      fetchMock.mockResolvedValueOnce(makeOkResponse(200)); // webhook

      const result = await sendOpsFatalAdminAlert({
        ...BASE_INPUT,
        source,
      });
      expect(result).toEqual({
        emailSent: false,
        telegramSent: true,
        webhookSent: true,
      });
    }
  });

  it("rejects bearer tokens containing control chars, spaces, or non-ASCII without calling fetch or leaking the token", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";

    for (const badToken of [
      "bad-secret-tok\r\nX-Injected: yes",
      "bad secret with space",
      "bad-secret-emdash—token",
    ]) {
      warnSpy.mockClear();
      process.env.OPS_ALERT_WEBHOOK_BEARER_TOKEN = badToken;

      const result = await sendOpsFatalAdminAlert(BASE_INPUT);
      expect(result.webhookSent).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0][0]);
      expect(logged).toContain("webhook_header_invalid");
      expect(logged).not.toContain("bad-secret");
      expect(logged).not.toContain("X-Injected");
    }
  });

  it("redacts inline secrets in direct-call strings, arrays, Error.message, and preserves Date/BigInt/204/throwing getters", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    const syntheticKey = `sk-ant-api03-${"Ab3Cd5Ef7Gh9Jk2Mn4Pq6Rs8Tu0Vw".repeat(2)}`;

    // 204 No Content (res.body === null)
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, body: null } as unknown as Response);

    const occurredAt = new Date("2027-01-01T00:00:00.000Z");
    const result = await sendOpsFatalAdminAlert({
      ...BASE_INPUT,
      fingerprint: "fp-clean-\r\n—🚀-123",
      message: `upstream failed with ${syntheticKey}`,
      metadata: {
        occurredAt,
        count: BigInt(42),
        note: `refresh_token=inline-secret-val`,
        lines: [`OPENAI_API_KEY=${syntheticKey}`],
        err: new Error(`bearer failed ${syntheticKey}`),
        fn: () => "ignored",
        sym: Symbol("s"),
      },
    });

    expect(result.webhookSent).toBe(true);
    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = calledInit.headers as Record<string, string>;
    expect(headers["X-Hivra-Idempotency-Key"]).toBe("ops-fatal/fp-clean--123");

    const rawBody = String(calledInit.body);
    expect(rawBody).not.toContain(syntheticKey);
    expect(rawBody).not.toContain("inline-secret-val");
    const payload = JSON.parse(rawBody);
    expect(payload.metadata.occurredAt).toBe("2027-01-01T00:00:00.000Z");
    expect(payload.metadata.count).toBe("42");
    expect(payload.metadata.fn).toBe("[FUNCTION]");
    expect(payload.metadata.sym).toBe("[SYMBOL]");

    // Throwing getter in metadata falls back to metadata: null and still delivers the alert
    const hostileMetadata: Record<string, unknown> = {};
    Object.defineProperty(hostileMetadata, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    fetchMock.mockResolvedValueOnce(makeOkResponse(200));
    const hostileRes = await sendOpsFatalAdminAlert({
      ...BASE_INPUT,
      metadata: hostileMetadata,
    });
    expect(hostileRes.webhookSent).toBe(true);
    const hostileBody = JSON.parse(
      String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body),
    );
    expect(hostileBody.metadata).toBeNull();
  });

  it("isolates channel failures so webhook failure never blocks Telegram and vice versa", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = "bot-token-test";
    process.env.TELEGRAM_ADMIN_CHAT_ID = "123456";

    // Telegram succeeds, webhook fails with 500
    fetchMock
      .mockResolvedValueOnce(makeOkResponse(200))
      .mockResolvedValueOnce(makeOkResponse(500));
    expect(await sendOpsFatalAdminAlert(BASE_INPUT)).toEqual({
      emailSent: false,
      telegramSent: true,
      webhookSent: false,
    });

    // Telegram throws, webhook succeeds
    fetchMock
      .mockRejectedValueOnce(new Error("telegram down"))
      .mockResolvedValueOnce(makeOkResponse(200));
    expect(await sendOpsFatalAdminAlert(BASE_INPUT)).toEqual({
      emailSent: false,
      telegramSent: false,
      webhookSent: true,
    });
  });

  it("handles circular metadata objects cleanly without throwing", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    fetchMock.mockResolvedValueOnce(makeOkResponse(200));

    const circular: Record<string, unknown> = { host: "fixturenode1" };
    circular.self = circular;

    const result = await sendOpsFatalAdminAlert({
      ...BASE_INPUT,
      metadata: circular,
    });
    expect(result.webhookSent).toBe(true);
    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(calledInit.body));
    expect(payload.metadata).toEqual({ host: "fixturenode1", self: "[CIRCULAR]" });
  });

  it("wires reportOpsEvent and reportOpsEventOnce fatal/page incidents into webhook delivery without ever breaking DB writes", async () => {
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops-triage";
    const fromMock = supabaseAdmin!.from as jest.Mock;

    // 1. reportOpsEvent with severity: "fatal" persists row and POSTs webhook
    fromMock
      .mockReturnValueOnce({
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
      })
      .mockReturnValueOnce({
        insert: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        single: jest.fn().mockResolvedValue({ data: { id: "evt_fatal_1" }, error: null }),
      });
    fetchMock.mockResolvedValueOnce(makeOkResponse(200));

    const fatalReport = await reportOpsEvent({
      source: "launch_failed",
      severity: "fatal",
      title: "Launch failed on fixturenode1",
      message: "Container failed health check",
      instanceId: "inst_99",
    });

    expect(fatalReport?.id).toBe("evt_fatal_1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const fatalBody = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(fatalBody.event).toBe("ops_fatal_alert");
    expect(fatalBody.source).toBe("launch_failed");
    expect(fatalBody.instanceId).toBe("inst_99");

    // 2. reportOpsEvent with page: true (error severity) persists row even when webhook throws
    fromMock
      .mockReturnValueOnce({
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
      })
      .mockReturnValueOnce({
        insert: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        single: jest.fn().mockResolvedValue({ data: { id: "evt_page_2" }, error: null }),
      });
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }));

    const pagedReport = await reportOpsEvent({
      source: "box_down",
      severity: "error",
      page: true,
      title: "Box unreachable",
      message: "Public probe returned 502",
    });
    expect(pagedReport?.id).toBe("evt_page_2");

    // 3. reportOpsEventOnce with page: true persists row and POSTs webhook
    fromMock.mockReturnValueOnce({
      upsert: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue({ data: [{ id: "evt_once_3" }], error: null }),
    });
    fetchMock.mockResolvedValueOnce(makeOkResponse(202));

    const onceReport = await reportOpsEventOnce({
      source: "cron_unhealthy",
      severity: "error",
      page: true,
      title: "Cron dead-man missed",
      message: "resource-watchdog missed 3 consecutive ticks",
    });
    expect(onceReport).toMatchObject({ id: "evt_once_3", inserted: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
