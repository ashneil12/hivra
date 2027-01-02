import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockRateLimit = jest.fn();
const mockMaybeSingle = jest.fn();
const mockEnsure = jest.fn();
const mockAfter = jest.fn();
const mockEq = jest.fn();
const mockRpc = jest.fn();
const mockPublicFetch = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({ auth: () => mockAuth() }));
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (...a: unknown[]) => mockAfter(...a) }));
jest.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: (...args: unknown[]) => mockRateLimit(...args),
  getIP: () => "127.0.0.1",
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (...args: unknown[]) => { mockEq(...args); return q; };
      q.maybeSingle = () => mockMaybeSingle();
      return q;
    },
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));
jest.mock("@/lib/hivra/agent-wake", () => ({
  ensureHivraAgentAwake: (...a: unknown[]) => mockEnsure(...a),
  MANAGED_WAKE_WORK_BUDGET_MS: 330_000,
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());
jest.mock("@/lib/ssrf-safe-fetch", () => ({ ssrfSafeFetch: (...args: unknown[]) => mockPublicFetch(...args) }));

import { maxDuration, POST } from "../route";
import { resetAgentLastActivityThrottleForTests } from "@/lib/hivra/agent-last-activity";

const ID = "00000000-0000-4000-8000-000000001022";
const params = { params: Promise.resolve({ id: ID }) };
const CANARY = {
  VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
  VERCEL_GIT_COMMIT_REF: "canary", VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
};
const hostname = "paid-fixture.hermesos.cloud";
const token = "a".repeat(64);
const PAID_KVM = { id: ID, status: "running", deployment_mode: "hivra-managed", computer_substrate: "proxmox-kvm", seat_funding: "paid", type: "claude-code",
  chat_url: `https://${hostname}`, cf_hostname: hostname, api_token: token };
const ready = (loggedIn = true, origin = "*") => new Response(JSON.stringify({ loggedIn }), {
  headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": origin },
});
function ownedWakeRow(row = PAID_KVM) {
  mockMaybeSingle.mockResolvedValueOnce({ data: row, error: null }).mockResolvedValueOnce({ data: row, error: null });
}

function request(headers: Record<string, string> = {}, body: Record<string, unknown> = {}, signal?: AbortSignal) {
  return new NextRequest(`https://canary.hermesos.cloud/api/hivra/agents/${ID}/wake`, {
    method: "POST",
    headers: {
      host: "canary.hermesos.cloud",
      origin: "https://canary.hermesos.cloud",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
}

describe("POST /api/hivra/agents/[id]/wake", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://canary.hermesos.cloud";
    mockAuth.mockResolvedValue({ userId: "user-1" });
    mockRateLimit.mockReturnValue({ success: true });
    mockMaybeSingle.mockResolvedValue({ data: { id: ID }, error: null });
    mockEnsure.mockResolvedValue({ state: "awake", wakeMs: 1400 });
    mockPublicFetch.mockReset().mockImplementation(async () => ready());
  });

  it("requires sign-in, same origin and the owner", async () => {
    mockAuth.mockResolvedValueOnce({ userId: null });
    expect((await POST(request(), params)).status).toBe(401);
    expect((await POST(request({ origin: "https://evil.example", "sec-fetch-site": "cross-site" }), params)).status).toBe(403);
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect((await POST(request(), params)).status).toBe(404);
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it("is rate limited", async () => {
    mockRateLimit.mockReturnValue({ success: false, retryAfterMs: 1000 });
    expect((await POST(request(), params)).status).toBe(429);
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it("wakes with a 45 second wait and answers 200 with the wake time", async () => {
    const response = await POST(request(), params);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ state: "awake", wakeMs: 1400 });
    expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({ trigger: "open", waitMs: 45_000, portableOwnerId: "user-1" }));
    expect(mockEnsure.mock.calls[0][1]).not.toHaveProperty("knownAsleepRow");
  });

  it("passes full knownAsleepRow lapse fields when the owned row is asleep and forwards sleepGeneration", async () => {
    mockMaybeSingle.mockResolvedValueOnce({
      data: {
        id: ID,
        sleep_state: "hibernated",
        deployment_mode: "hivra-managed",
        computer_substrate: "proxmox-kvm",
        deployment_target_id: null,
        infrastructure_connection_id: null,
        canary_qa_holder_expires_at: null,
      },
      error: null,
    });
    mockEnsure.mockResolvedValueOnce({ state: "awake", wakeMs: 1400, sleepGeneration: 12 });
    const response = await POST(request(), params);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ state: "awake", wakeMs: 1400, sleepGeneration: 12 });
    expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({
      trigger: "open",
      portableOwnerId: "user-1",
      knownAsleepRow: {
        user_id: "user-1",
        deployment_mode: "hivra-managed",
        computer_substrate: "proxmox-kvm",
        deployment_target_id: null,
        infrastructure_connection_id: null,
        canary_qa_holder_expires_at: null,
      },
    }));
  });

  it("distinguishes a signed-in owner’s chat send from an owner-open wake", async () => {
    expect((await POST(request({}, { source: "chat" }), params)).status).toBe(200);
    expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({ trigger: "action", portableOwnerId: "user-1" }));
    mockEnsure.mockClear();
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect((await POST(request({}, { source: "chat" }), params)).status).toBe(404);
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it.each(["claude-code", "codex"])("accepts typing wake for an owned paid Git Canary %s KVM", async (type) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      ownedWakeRow({ ...PAID_KVM, type });
      if (type === "codex") mockPublicFetch.mockResolvedValueOnce(ready(false));
      expect((await POST(request({}, { source: "chat-typing" }), params)).status).toBe(200);
      expect(mockEq).toHaveBeenCalledWith("user_id", "user-1");
      expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({ trigger: "action", portableOwnerId: "user-1" }));
    } finally { env.restore(); }
  });

  it("counts chat open as owner open and requires authenticated gateway readiness", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      ownedWakeRow();
      expect((await POST(request({}, { source: "chat-open" }), params)).status).toBe(200);
      expect(mockEq).toHaveBeenCalledWith("user_id", "user-1");
      expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({
        trigger: "open",
        portableOwnerId: "user-1",
        chatGateway: expect.objectContaining({
          expected: { chat_url: PAID_KVM.chat_url, cf_hostname: hostname, api_token: token },
        }),
      }));
      expect(mockPublicFetch).toHaveBeenCalledWith(`https://${hostname}/api/login/status`, expect.objectContaining({ method: "GET" }));
    } finally { env.restore(); }
  });

  it("skips the redundant serial chat gateway probe when the wake already confirmed it, while still re-checking ownership and coordinates", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      ownedWakeRow();
      mockEnsure.mockResolvedValueOnce({ state: "awake", wakeMs: 4200, chatGatewayReady: true });
      const okRes = await POST(request({}, { source: "chat" }), params);
      expect(okRes.status).toBe(200);
      expect(mockPublicFetch).not.toHaveBeenCalled();

      mockMaybeSingle.mockResolvedValueOnce({ data: PAID_KVM, error: null })
        .mockResolvedValueOnce({ data: { ...PAID_KVM, api_token: "b".repeat(64) }, error: null });
      mockEnsure.mockResolvedValueOnce({ state: "awake", wakeMs: 4200, chatGatewayReady: true });
      const rotatedRes = await POST(request({}, { source: "chat" }), params);
      expect(rotatedRes.status).toBe(503);
      expect(mockPublicFetch).not.toHaveBeenCalled();
    } finally { env.restore(); }
  });

  it("does not acknowledge chat wake until the authenticated public gateway serves", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    jest.useFakeTimers();
    try {
      ownedWakeRow();
      mockPublicFetch.mockResolvedValueOnce(new Response("<html>gateway temporarily unavailable</html>", { status: 502 }));
      const response = POST(request({}, { source: "chat" }), params);
      const settled = jest.fn();
      void response.then(settled);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockPublicFetch).toHaveBeenCalledWith(`https://${hostname}/api/login/status`, expect.objectContaining({
        method: "GET", cache: "no-store", redirect: "manual", headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      }));
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(500);
      expect((await response).status).toBe(200);
      expect(mockPublicFetch).toHaveBeenCalledTimes(2);
      expect(mockEnsure).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); env.restore(); }
  });

  it.each([
    ["refused bearer", () => new Response(null, { status: 401 })],
    ["redirect", () => new Response(null, { status: 302, headers: { Location: "https://evil.example" } })],
    ["unexpected response shape", () => new Response("{}", { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } })],
    ["missing browser CORS", () => ready(true, "https://evil.example")],
    ["malformed success", () => new Response("{", { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } })],
  ])("does not acknowledge chat wake for %s", async (_name, reply) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      ownedWakeRow();
      mockPublicFetch.mockResolvedValueOnce(reply());
      const response = await POST(request({}, { source: "chat" }), params);
      expect(response.status).toBe(503);
      expect((await response.json()).reason).toBe("public_chat_not_ready");
      expect(mockPublicFetch).toHaveBeenCalledTimes(1);
    } finally { env.restore(); }
  });

  it("never sends the managed gateway credential to a mismatched hostname", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      ownedWakeRow({ ...PAID_KVM, chat_url: "https://evil.example" });
      expect((await POST(request({}, { source: "chat" }), params)).status).toBe(503);
      expect(mockPublicFetch).not.toHaveBeenCalled();
    } finally { env.restore(); }
  });

  it("bounds a sustained edge outage without repeating the physical wake", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    jest.useFakeTimers();
    try {
      ownedWakeRow();
      mockPublicFetch.mockImplementation(async () => new Response(null, { status: 502 }));
      const response = POST(request({}, { source: "chat-typing" }), params);
      await jest.advanceTimersByTimeAsync(8000);
      expect((await response).status).toBe(503);
      expect(mockEnsure).toHaveBeenCalledTimes(1);
      const total = mockPublicFetch.mock.calls.length;
      expect(total).toBe(16);
      await jest.advanceTimersByTimeAsync(1000);
      expect(mockPublicFetch).toHaveBeenCalledTimes(total);
    } finally { jest.useRealTimers(); env.restore(); }
  });

  it.each([
    ["owner lost", null],
    ["credential changed", { ...PAID_KVM, api_token: "b".repeat(64) }],
    ["hostname changed", { ...PAID_KVM, cf_hostname: "new.hermesos.cloud", chat_url: "https://new.hermesos.cloud" }],
  ])("does not contact an old or newly rebound gateway after wake: %s", async (_name, row) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    try {
      mockMaybeSingle.mockResolvedValueOnce({ data: PAID_KVM, error: null }).mockResolvedValueOnce({ data: row, error: null });
      expect((await POST(request({}, { source: "chat-typing" }), params)).status).toBe(503);
      expect(mockEq.mock.calls.filter(([key]) => key === "user_id")).toEqual([["user_id", "user-1"], ["user_id", "user-1"]]);
      expect(mockPublicFetch).not.toHaveBeenCalled();
    } finally { env.restore(); }
  });

  it.each(["headers", "body", "backoff"])("stops the edge probe when the caller leaves during %s", async (stage) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    const controller = new AbortController();
    jest.useFakeTimers();
    try {
      ownedWakeRow();
      mockPublicFetch.mockImplementation(async (_url, { signal }: { signal: AbortSignal }) => {
        if (stage === "headers") return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        if (stage === "backoff") return new Response(null, { status: 502 });
        return new Response(new ReadableStream({
          start(stream) { signal.addEventListener("abort", () => stream.error(signal.reason), { once: true }); },
        }), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
      });
      const response = POST(request({}, { source: "chat-typing" }, controller.signal), params);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockPublicFetch).toHaveBeenCalledTimes(1);
      controller.abort();
      expect((await response).status).toBe(503);
      await jest.advanceTimersByTimeAsync(8000);
      expect(mockPublicFetch).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); env.restore(); }
  });

  it("never starts an edge probe after the foreground response budget", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY });
    jest.useFakeTimers();
    try {
      ownedWakeRow();
      mockEnsure.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({ state: "awake" }), 45_000)));
      const response = POST(request({}, { source: "chat" }), params);
      await jest.advanceTimersByTimeAsync(45_000);
      expect((await response).status).toBe(503);
      expect(mockPublicFetch).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); env.restore(); }
  });

  it.each([
    ["production", { VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud" }, {}],
    ["preview", { VERCEL_ENV: "preview" }, {}],
    ["non-Git deployment", { VERCEL_GIT_COMMIT_REF: undefined }, {}],
    ["holder", {}, { seat_funding: "holder" }],
    ["offloaded", {}, { sleep_stored_at: "2026-11-28T12:00:00Z" }],
    ["provider VM", {}, { computer_substrate: "provider-vm" }],
    ["self-managed", {}, { deployment_mode: "self-managed" }],
    ["Hermes", {}, { type: "hermes" }],
    ["stopped", {}, { status: "stopped" }],
  ])("does not accept chat pre-wake for %s even at the Canary request host", async (_reason, deployment, row) => {
    const env = jest.replaceProperty(process, "env", { ...process.env, ...CANARY, ...deployment });
    try {
      for (const source of ["chat-open", "chat-typing"]) {
        mockMaybeSingle.mockResolvedValueOnce({ data: { ...PAID_KVM, ...row }, error: null });
        expect((await POST(request({}, { source }), params)).status).toBe(403);
      }
      expect(mockEnsure).not.toHaveBeenCalled();
    } finally { env.restore(); }
  });

  it("hands unfinished wake work to after()", async () => {
    const started = Date.now();
    mockEnsure.mockImplementation(async (_id: string, options: { onBackground: (work: Promise<unknown>) => void }) => {
      options.onBackground(Promise.resolve());
      return { state: "waking", reason: "in_progress" };
    });
    const response = await POST(request(), params);
    expect(response.status).toBe(202);
    expect((await response.json()).data).toEqual({ state: "waking" });
    expect(mockAfter).toHaveBeenCalledTimes(1);
    const { workDeadlineMs } = mockEnsure.mock.calls[0][1] as { workDeadlineMs: number };
    expect(workDeadlineMs - started).toBeGreaterThanOrEqual(330_000);
    expect(workDeadlineMs - started).toBeLessThan(maxDuration * 1000 - 15_000);
  });

  it("answers 402 for a lapsed owner and 503 for a failed wake", async () => {
    mockEnsure.mockResolvedValueOnce({ state: "failed", reason: "lapsed" });
    const lapsed = await POST(request(), params);
    expect(lapsed.status).toBe(402);
    mockEnsure.mockResolvedValueOnce({ state: "failed", reason: "no_receipt" });
    const failed = await POST(request(), params);
    expect(failed.status).toBe(503);
    expect((await failed.json()).state).toBe("failed");
  });

  it("never reports a switched off computer as awake: it answers 409 not_running", async () => {
    mockEnsure.mockResolvedValueOnce({ state: "cold", reason: "cold" });
    const response = await POST(request(), params);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ success: false, code: "not_running", state: "cold" });
    expect(body.error).toMatch(/switched off/i);
  });

  it("looks the agent up by id and signed-in owner before it wakes anything", async () => {
    expect((await POST(request(), params)).status).toBe(200);
    expect(mockEq).toHaveBeenCalledWith("id", ID);
    expect(mockEq).toHaveBeenCalledWith("user_id", "user-1");
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    mockEnsure.mockClear();
    expect((await POST(request(), params)).status).toBe(404);
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it("stamps last_activity_at strictly on explicit chat/chat-typing wakes, never passive hover or open pre-wakes", async () => {
    resetAgentLastActivityThrottleForTests();
    mockRpc.mockReset().mockResolvedValue({ data: true, error: null });
    const prevEnv = { ...process.env };
    Object.assign(process.env, CANARY);
    try {
      // Passive open / hover pre-wakes MUST NOT stamp last_activity_at.
      for (const body of [{}, { source: "switcher" }, { source: "home" }, { source: "chat-open" }]) {
        ownedWakeRow();
        mockPublicFetch.mockResolvedValueOnce(ready());
        const res = await POST(request({}, body), params);
        expect(res.status).toBe(200);
      }
      expect(mockRpc).not.toHaveBeenCalled();

      // Explicit chat action wake DOES stamp last_activity_at.
      ownedWakeRow();
      mockPublicFetch.mockResolvedValueOnce(ready());
      const chatRes = await POST(request({}, { source: "chat" }), params);
      expect(chatRes.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith("touch_hivra_agent_last_activity", expect.objectContaining({
        p_agent_id: ID,
        p_user_id: "user-1",
      }));

      // Explicit chat-typing wake also stamps after throttle reset.
      resetAgentLastActivityThrottleForTests();
      mockRpc.mockClear();
      ownedWakeRow();
      mockPublicFetch.mockResolvedValueOnce(ready());
      const typingRes = await POST(request({}, { source: "chat-typing" }), params);
      expect(typingRes.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith("touch_hivra_agent_last_activity", expect.objectContaining({
        p_agent_id: ID,
        p_user_id: "user-1",
      }));
    } finally {
      process.env = prevEnv;
    }
  });

  it("propagates a strict UUID x-hivra-open-id into ensureHivraAgentAwake and echoes it in response headers", async () => {
    const openId = "77777777-7777-4777-8777-777777777777";
    const response = await POST(request({ "x-hivra-open-id": openId }), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-hivra-open-id")).toBe(openId);
    expect(mockEnsure).toHaveBeenCalledWith(ID, expect.objectContaining({
      openId,
      trigger: "open",
    }));
  });
});
