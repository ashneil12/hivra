/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { useChatReadiness } from "../useChatReadiness";
import { inspectChatReadiness } from "@/lib/hivra/chat-readiness";
import { createChatWakeReadiness } from "@/lib/hivra/chat-wake-readiness";
jest.mock("@/lib/hivra/chat-readiness", () => ({ inspectChatReadiness: jest.fn() }));
const inspect = jest.mocked(inspectChatReadiness);
beforeEach(() => inspect.mockReset());

it("discards cross-agent replies and rechecks after model changes and power transitions", async () => {
  let first!: (value: "native_connected") => void;
  inspect.mockImplementationOnce(() => new Promise(resolve => { first = resolve; })).mockResolvedValue("provider_configured");
  const { result, rerender } = renderHook(({ id, revision, status }) => useChatReadiness(id, status, "https://box.test", "codex", "fixture", revision),
    { initialProps: { id: "a", revision: 0, status: "running" } });
  expect(result.current).toBeNull();
  rerender({ id: "b", revision: 0, status: "running" });
  await waitFor(() => expect(result.current).toBe("provider_configured"));
  await act(async () => { first("native_connected"); });
  expect(result.current).toBe("provider_configured");
  inspect.mockResolvedValue("sign_in_required");
  rerender({ id: "b", revision: 1, status: "running" });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toBe("sign_in_required"));
  rerender({ id: "b", revision: 1, status: "stopped" });
  expect(result.current).toBeNull();
  rerender({ id: "b", revision: 1, status: "running" });
  expect(result.current).toBeNull();
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(4));
});

it("uses the active wake result instead of a separate GET, even if the older page read finishes last", async () => {
  let finishOld!: (value: "unavailable") => void;
  inspect.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  const scope = createChatWakeReadiness();
  const owner = new AbortController();
  const { result, rerender } = renderHook(({ revision }) => useChatReadiness("a", "running", "https://box.test", "claude-code", "fixture", revision, scope),
    { initialProps: { revision: 0 } });
  expect(inspect).toHaveBeenCalledTimes(1);
  const verifyWake = jest.fn().mockResolvedValue("native_connected");
  await act(async () => {
    await scope.start(owner.signal, verifyWake).result;
  });
  rerender({ revision: 1 });
  await act(async () => { finishOld("unavailable"); });
  expect(result.current).toBe("native_connected");
  expect(verifyWake).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledTimes(1);
  inspect.mockResolvedValue("sign_in_required");
  await act(async () => { scope.clear(); });
  expect(result.current).toBe("sign_in_required");
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("emits a correlated readiness_probe span for UUID agents without leaking the bearer token", async () => {
  const agentUuid = "88888888-8888-4888-8888-888888888888";
  const secretFixture = "bearer-placeholder-must-not-leak";
  const originalFetch = global.fetch;
  const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 202 });
  global.fetch = mockFetch as unknown as typeof fetch;
  try {
    inspect.mockResolvedValueOnce("native_connected");
    const { result } = renderHook(() =>
      useChatReadiness(agentUuid, "running", "https://box.test", "claude-code", secretFixture, 0),
    );
    await waitFor(() => expect(result.current).toBe("native_connected"));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/telemetry/workspace-open",
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        credentials: "same-origin",
      }),
    );
    const sentBody = String(mockFetch.mock.calls[0][1]?.body ?? "");
    expect(sentBody).not.toContain(secretFixture);
    expect(sentBody).not.toContain("https://box.test");
    const parsed = JSON.parse(sentBody);
    expect(parsed).toMatchObject({
      resourceKind: "hivra_agent",
      resourceId: agentUuid,
      stage: "readiness_probe",
      outcome: "ok",
      runtime: "claude-code",
      detail: { readiness_state: "native_connected", from_wake_overlap: false, revision: 0 },
    });
    expect(parsed.openId).toMatch(/^[0-9a-f-]{36}$/);
    expect(parsed.durationMs).toBeGreaterThanOrEqual(0);
  } finally {
    global.fetch = originalFetch;
  }
});

it("measures overlapped wake readiness duration from scope.start() rather than effect mount", async () => {
  const agentUuid = "77777777-7777-4777-8777-777777777777";
  const originalFetch = global.fetch;
  const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 202 });
  global.fetch = mockFetch as unknown as typeof fetch;
  const nowSpy = jest.spyOn(Date, "now");
  try {
    nowSpy.mockReturnValue(1_000);
    const scope = createChatWakeReadiness();
    const owner = new AbortController();
    let resolveWake!: (value: "native_connected") => void;
    const wakePromise = new Promise<"native_connected">(resolve => { resolveWake = resolve; });
    scope.start(owner.signal, () => wakePromise);

    // Mount hook 450ms after wake readiness started, then settle at +750ms.
    nowSpy.mockReturnValue(1_450);
    const { result } = renderHook(() =>
      useChatReadiness(agentUuid, "running", "https://box.test", "claude-code", "fixture", 0, scope),
    );
    nowSpy.mockReturnValue(1_750);
    await act(async () => { resolveWake("native_connected"); });
    await waitFor(() => expect(result.current).toBe("native_connected"));

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(mockFetch.mock.calls[0][1]?.body ?? ""));
    expect(parsed.durationMs).toBe(750);
    expect(parsed.detail).toMatchObject({ readiness_state: "native_connected", from_wake_overlap: true });
  } finally {
    nowSpy.mockRestore();
    global.fetch = originalFetch;
  }
});
