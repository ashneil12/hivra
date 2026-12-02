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
