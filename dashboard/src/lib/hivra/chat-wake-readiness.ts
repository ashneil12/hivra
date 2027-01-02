import type { ChatReadiness } from "./chat-readiness";

const wakeReadinessStartedAt = new WeakMap<Promise<ChatReadiness>, number>();

export function getChatWakeReadinessStartedAt(
  promise: Promise<ChatReadiness> | null | undefined,
): number | null {
  return promise ? (wakeReadinessStartedAt.get(promise) ?? null) : null;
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
    start(caller: AbortSignal, inspect: (signal: AbortSignal) => Promise<ChatReadiness>) {
      active?.controller.abort();
      const startedAt = Date.now();
      const controller = new AbortController();
      const { signal } = controller;
      const abort = () => controller.abort();
      if (caller.aborted) abort();
      else caller.addEventListener("abort", abort, { once: true });
      let cancel: () => void = () => {};
      const result = new Promise<ChatReadiness>((resolve) => {
        cancel = () => resolve("unavailable");
        signal.addEventListener("abort", cancel, { once: true });
        void Promise.resolve()
          .then(() => signal.aborted ? "unavailable" as const : inspect(signal))
          .then(value => resolve(signal.aborted ? "unavailable" : value), cancel);
      });
      void result.then(() => {
        signal.removeEventListener("abort", cancel);
        caller.removeEventListener("abort", abort);
      });
      wakeReadinessStartedAt.set(result, startedAt);
      active = { result, controller };
      notify();
      return { result, signal };
    },
  };
}

export type ChatWakeReadiness = ReturnType<typeof createChatWakeReadiness>;
