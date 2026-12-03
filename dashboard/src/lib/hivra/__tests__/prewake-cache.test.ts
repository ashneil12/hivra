/** @jest-environment jsdom */

const mockWakeAgent = jest.fn();
jest.mock("../agent-api", () => ({
  wakeAgent: (...args: unknown[]) => mockWakeAgent(...args),
}));

import {
  canPrewakeAgent,
  consumePrewake,
  PREWAKE_CONSUME_TTL_MS,
  PREWAKE_COOLDOWN_MS,
  PREWAKE_HOVER_DELAY_MS,
  PREWAKE_WINDOW_MS,
  prewakeAgent,
  resetPrewakeCache,
  scheduleHoverPrewake,
} from "../prewake-cache";

describe("prewake-cache", () => {
  const prevSleep = process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;

  beforeEach(() => {
    jest.useFakeTimers();
    mockWakeAgent.mockReset();
    resetPrewakeCache();
    process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = "1";
  });

  afterEach(() => {
    jest.useRealTimers();
    if (prevSleep === undefined) delete process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
    else process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = prevSleep;
  });

  it("allows only sleeping Hivra non-retained-chat surfaces when sleep UI is enabled", () => {
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "dashboard" })).toBe(true);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "computer" })).toBe(true);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "chat" })).toBe(false);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "chat" }, "chat")).toBe(false);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: undefined })).toBe(false);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: undefined }, "chat")).toBe(false);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: undefined }, "desktop")).toBe(true);
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "chat" }, "desktop")).toBe(true);
    expect(canPrewakeAgent({ kind: "hivra", state: "running", surfaceKind: "dashboard" })).toBe(false);
    expect(canPrewakeAgent({ kind: "hermes", state: "asleep", surfaceKind: undefined })).toBe(false);

    process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = "0";
    expect(canPrewakeAgent({ kind: "hivra", state: "asleep", surfaceKind: "dashboard" })).toBe(false);
  });

  it("deduplicates in-flight pre-wakes, consumes once, and enforces TTL", async () => {
    let now = 1_000;
    mockWakeAgent.mockResolvedValue({ state: "awake", wakeMs: 320 });

    const first = prewakeAgent("agent-a", () => now);
    const second = prewakeAgent("agent-a", () => now + 500);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(mockWakeAgent).toHaveBeenCalledTimes(1);

    const consumed = consumePrewake("agent-a", () => now + 1_000);
    expect(consumed).toBe(first);
    await expect(consumed).resolves.toEqual({ state: "awake", wakeMs: 320 });
    expect(consumePrewake("agent-a", () => now + 1_100)).toBeNull();

    now += PREWAKE_COOLDOWN_MS + 1;
    const stale = prewakeAgent("agent-a", () => now);
    expect(stale).not.toBeNull();
    expect(consumePrewake("agent-a", () => now + PREWAKE_CONSUME_TTL_MS)).toBeNull();
  });

  it("enforces per-agent cooldown and global sliding window cap", () => {
    let now = 10_000;
    mockWakeAgent.mockResolvedValue({ state: "awake", wakeMs: 200 });

    expect(prewakeAgent("agent-1", () => now)).not.toBeNull();
    consumePrewake("agent-1", () => now);
    expect(prewakeAgent("agent-1", () => now + 1_000)).toBeNull();

    expect(prewakeAgent("agent-2", () => now + 2_000)).not.toBeNull();
    expect(prewakeAgent("agent-3", () => now + 3_000)).toBeNull();
    expect(mockWakeAgent).toHaveBeenCalledTimes(2);

    now += PREWAKE_WINDOW_MS + 1;
    expect(prewakeAgent("agent-3", () => now)).not.toBeNull();
    expect(mockWakeAgent).toHaveBeenCalledTimes(3);
  });

  it("clears failed pre-wake entries so navigation retries cleanly", async () => {
    const now = 5_000;
    mockWakeAgent.mockResolvedValueOnce({ state: "failed", message: "try again" });
    const failed = prewakeAgent("agent-fail", () => now);
    await expect(failed).resolves.toEqual({ state: "failed", message: "try again" });
    expect(consumePrewake("agent-fail", () => now + 100)).toBeNull();
  });

  it("debounces hover pre-wake and cancels cleanly on leave", () => {
    mockWakeAgent.mockResolvedValue({ state: "awake", wakeMs: 250 });
    const cancel = scheduleHoverPrewake("agent-hover");
    jest.advanceTimersByTime(PREWAKE_HOVER_DELAY_MS - 10);
    expect(mockWakeAgent).not.toHaveBeenCalled();
    cancel();
    jest.advanceTimersByTime(500);
    expect(mockWakeAgent).not.toHaveBeenCalled();

    scheduleHoverPrewake("agent-hover");
    jest.advanceTimersByTime(PREWAKE_HOVER_DELAY_MS);
    expect(mockWakeAgent).toHaveBeenCalledWith("agent-hover");
  });
});
