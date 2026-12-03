"use client";

import { useCallback, useEffect, useRef } from "react";
import { useLatestRef } from "./useLatestRef";

export function useInterval(callback: () => void, delayMs: number | null): void {
  const savedCallback = useLatestRef(callback);

  useEffect(() => {
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 0) return;
    const id = window.setInterval(() => {
      savedCallback.current();
    }, delayMs);
    return () => window.clearInterval(id);
  }, [delayMs, savedCallback]);
}

export function useManagedTimeout(
  callback: () => void,
  delayMs: number | null,
  resetKey?: unknown
): void {
  const savedCallback = useLatestRef(callback);

  useEffect(() => {
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 0) return;
    const id = window.setTimeout(() => {
      savedCallback.current();
    }, delayMs);
    return () => window.clearTimeout(id);
  }, [delayMs, resetKey, savedCallback]);
}

export interface PollingOptions {
  intervalMs: number;
  enabled: boolean;
  immediate?: boolean;
  pauseWhenHidden?: boolean;
  onError?: (error: unknown) => void;
}

export function usePolling(
  task: (signal: AbortSignal) => Promise<void> | void,
  options: PollingOptions
): void {
  const {
    intervalMs,
    enabled,
    immediate = true,
    pauseWhenHidden = true,
    onError,
  } = options;
  const savedTask = useLatestRef(task);
  const savedOnError = useLatestRef(onError);

  useEffect(() => {
    if (!enabled || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
    let disposed = false;
    let timerId: number | null = null;
    let inFlight: AbortController | null = null;

    const schedule = () => {
      if (disposed) return;
      timerId = window.setTimeout(() => {
        void tick();
      }, intervalMs);
    };

    const tick = async () => {
      if (disposed) return;
      if (pauseWhenHidden && typeof document !== "undefined" && document.hidden) {
        schedule();
        return;
      }
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      try {
        await savedTask.current(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted && !disposed) {
          savedOnError.current?.(error);
        }
      } finally {
        if (inFlight === controller) inFlight = null;
        if (!disposed) schedule();
      }
    };

    if (immediate) {
      void tick();
    } else {
      schedule();
    }

    return () => {
      disposed = true;
      if (timerId !== null) window.clearTimeout(timerId);
      inFlight?.abort();
    };
  }, [enabled, intervalMs, immediate, pauseWhenHidden, savedTask, savedOnError]);
}

export function useDebouncedTimer() {
  const timerRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const schedule = useCallback(
    (fn: () => void, delayMs: number) => {
      cancel();
      if (!Number.isFinite(delayMs) || delayMs < 0) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        fn();
      }, delayMs);
    },
    [cancel]
  );

  useEffect(() => cancel, [cancel]);

  return { schedule, cancel };
}
