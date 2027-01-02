import type { ChatReadiness } from "./chat-readiness";

export interface ChatWakeReadinessTiming {
  startedAt: number;
  probeStartedAt: number | null;
  settledAt: number | null;
}

const wakeReadinessTiming = new WeakMap<Promise<ChatReadiness>, ChatWakeReadinessTiming>();

export function getChatWakeReadinessTiming(
  promise: Promise<ChatReadiness> | null | undefined,
): ChatWakeReadinessTiming | null {
  return promise ? (wakeReadinessTiming.get(promise) ?? null) : null;
}

export function getChatWakeReadinessStartedAt(
  promise: Promise<ChatReadiness> | null | undefined,
): number | null {
  const timing = getChatWakeReadinessTiming(promise);
  return timing ? (timing.probeStartedAt ?? timing.startedAt) : null;
}

export function createChatWakeReadiness() {
  let active: { result: Promise<ChatReadiness>; controller: AbortController } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => active?.result ?? null,
    clear() {
      if (!active) return;
      active.controller.abort();
      active = null;
      notify();
    },
    start(
      caller: AbortSignal,
      inspect: (signal: AbortSignal, markProbeStart: () => void) => Promise<ChatReadiness>,
    ) {
      active?.controller.abort();
      const timing: ChatWakeReadinessTiming = {
        startedAt: Date.now(),
        probeStartedAt: null,
        settledAt: null,
      };
      const markProbeStart = () => {
        if (timing.probeStartedAt === null) {
          timing.probeStartedAt = Date.now();
        }
      };
      const controller = new AbortController();
      const { signal } = controller;
      const abort = () => controller.abort();
      if (caller.aborted) abort();
      else caller.addEventListener("abort", abort, { once: true });
      let cancel: () => void = () => {};
      const result = new Promise<ChatReadiness>((resolve) => {
        const settle = (value: ChatReadiness) => {
          if (timing.settledAt === null) {
            timing.settledAt = Date.now();
          }
          resolve(value);
        };
        cancel = () => settle("unavailable");
        signal.addEventListener("abort", cancel, { once: true });
        void Promise.resolve()
          .then(() => signal.aborted ? "unavailable" as const : inspect(signal, markProbeStart))
          .then(value => settle(signal.aborted ? "unavailable" : value), cancel);
      });
      void result.then(() => {
        signal.removeEventListener("abort", cancel);
        caller.removeEventListener("abort", abort);
      });
      wakeReadinessTiming.set(result, timing);
      active = { result, controller };
      notify();
      return { result, signal };
    },
  };
}

export type ChatWakeReadiness = ReturnType<typeof createChatWakeReadiness>;
