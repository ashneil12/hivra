/** @jest-environment jsdom */

import React, { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  useDebouncedTimer,
  useDocumentEvent,
  useInterval,
  useLatestRef,
  useManagedTimeout,
  useOncePerKey,
  usePolling,
  useStateMachine,
  useWindowEvent,
} from "../index";

describe("blessed hooks primitives", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("useInterval fires on cadence and stops on unmount or null delay", () => {
    const fn = jest.fn();
    function Harness({ delay }: { delay: number | null }) {
      useInterval(fn, delay);
      return null;
    }
    const { rerender, unmount } = render(<Harness delay={1000} />);
    act(() => { jest.advanceTimersByTime(2500); });
    expect(fn).toHaveBeenCalledTimes(2);
    rerender(<Harness delay={null} />);
    act(() => { jest.advanceTimersByTime(3000); });
    expect(fn).toHaveBeenCalledTimes(2);
    unmount();
  });

  test("useManagedTimeout resets on resetKey and cancels on unmount", () => {
    const fn = jest.fn();
    function Harness({ k }: { k: number }) {
      useManagedTimeout(fn, 500, k);
      return null;
    }
    const { rerender, unmount } = render(<Harness k={1} />);
    act(() => { jest.advanceTimersByTime(300); });
    rerender(<Harness k={2} />);
    act(() => { jest.advanceTimersByTime(300); });
    expect(fn).toHaveBeenCalledTimes(0);
    act(() => { jest.advanceTimersByTime(250); });
    expect(fn).toHaveBeenCalledTimes(1);
    unmount();
  });

  test("useOncePerKey invokes once per unique key without re-firing on prop churn", () => {
    const fn = jest.fn();
    function Harness({ k, payload }: { k: string; payload: number }) {
      useOncePerKey(k, () => fn(k, payload));
      return null;
    }
    const { rerender } = render(<Harness k="step-1" payload={1} />);
    rerender(<Harness k="step-1" payload={2} />);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("step-1", 1);
    rerender(<Harness k="step-2" payload={3} />);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith("step-2", 3);
    rerender(<Harness k="step-1" payload={4} />);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  test("useLatestRef keeps latest value without resetting callbacks", () => {
    let observed = 0;
    function Harness({ value }: { value: number }) {
      const ref = useLatestRef(value);
      return <button onClick={() => { observed = ref.current; }}>read</button>;
    }
    const { rerender } = render(<Harness value={1} />);
    rerender(<Harness value={42} />);
    fireEvent.click(screen.getByText("read"));
    expect(observed).toBe(42);
  });

  test("useWindowEvent and useDocumentEvent bind and unbind cleanly", () => {
    const onKey = jest.fn();
    const onClick = jest.fn();
    function Harness({ active }: { active: boolean }) {
      useWindowEvent("keydown", onKey, active);
      useDocumentEvent("pointerdown", onClick, active);
      return null;
    }
    const { rerender } = render(<Harness active={true} />);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    document.dispatchEvent(new Event("pointerdown"));
    expect(onKey).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<Harness active={false} />);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onKey).toHaveBeenCalledTimes(1);
  });

  test("useDebouncedTimer cancels pending callback on reschedule and unmount", () => {
    const fn = jest.fn();
    function Harness() {
      const { schedule } = useDebouncedTimer();
      const [count, setCount] = useState(0);
      return (
        <button onClick={() => { setCount(c => c + 1); schedule(() => fn(count + 1), 400); }}>
          bump
        </button>
      );
    }
    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByText("bump"));
    act(() => { jest.advanceTimersByTime(200); });
    fireEvent.click(screen.getByText("bump"));
    act(() => { jest.advanceTimersByTime(400); });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(2);
    unmount();
  });

  test("usePolling aborts in-flight work on unmount", async () => {
    let capturedSignal: AbortSignal | null = null;
    function Harness() {
      usePolling(
        (signal) => {
          capturedSignal = signal;
          return new Promise(() => {});
        },
        { intervalMs: 1000, enabled: true, immediate: true }
      );
      return null;
    }
    const { unmount } = render(<Harness />);
    expect(capturedSignal).not.toBeNull();
    expect((capturedSignal as unknown as AbortSignal).aborted).toBe(false);
    unmount();
    expect((capturedSignal as unknown as AbortSignal).aborted).toBe(true);
  });

  test("usePolling swallows abort rejections on unmount and ignores non-finite intervals", async () => {
    const onError = jest.fn();
    function Harness({ intervalMs }: { intervalMs: number }) {
      usePolling(
        (signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("AbortError")));
          }),
        { intervalMs, enabled: true, immediate: true, onError }
      );
      return null;
    }
    const { unmount } = render(<Harness intervalMs={1000} />);
    unmount();
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();

    const nanTask = jest.fn();
    function NanHarness() {
      usePolling(nanTask, { intervalMs: Number.NaN, enabled: true, immediate: true });
      return null;
    }
    render(<NanHarness />);
    act(() => { jest.advanceTimersByTime(1000); });
    expect(nanTask).not.toHaveBeenCalled();
  });

  test("useStateMachine dispatches pure transitions", () => {
    type S = "idle" | "open";
    type E = "TOGGLE";
    function Harness() {
      const [state, send] = useStateMachine<S, E>((s) => (s === "idle" ? "open" : "idle"), "idle");
      return <button onClick={() => send("TOGGLE")}>{state}</button>;
    }
    render(<Harness />);
    expect(screen.getByText("idle")).toBeTruthy();
    fireEvent.click(screen.getByText("idle"));
    expect(screen.getByText("open")).toBeTruthy();
  });
});
