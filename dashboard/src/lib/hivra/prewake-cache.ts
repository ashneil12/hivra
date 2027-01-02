"use client";

import { wakeAgent, type WakeAgentResult } from "./agent-api";
import { agentSleepUiEnabled } from "./agent-sleep-ui";
import { parseOpenId, resetWorkspaceOpenAttempt } from "@/lib/telemetry/open-id";
import type { UnifiedAgent } from "./unified-agent";

export const PREWAKE_HOVER_DELAY_MS = 180;
export const PREWAKE_COOLDOWN_MS = 15_000;
export const PREWAKE_WINDOW_MS = 10_000;
export const PREWAKE_MAX_PER_WINDOW = 2;
export const PREWAKE_CONSUME_TTL_MS = 20_000;

interface CachedPrewake {
  promise: Promise<WakeAgentResult>;
  startedAt: number;
}

const inFlight = new Map<string, CachedPrewake>();
const lastStartedAt = new Map<string, number>();
let recentStarts: number[] = [];

/**
 * Only pre-wake sleeping Hivra agents whose target surface wakes on open.
 * Retained KVM chat tabs (claude-code / codex on chat) stay asleep until the
 * user sends a message, so hovering a chat agent must not wake it early.
 */
export function canPrewakeAgent(
  agent: Pick<UnifiedAgent, "kind" | "state" | "surfaceKind">,
  targetTab?: string | null,
): boolean {
  if (!agentSleepUiEnabled()) return false;
  if (agent.kind !== "hivra" || agent.state !== "asleep") return false;
  if ((agent.surfaceKind === "chat" || agent.surfaceKind === undefined) && (!targetTab || targetTab === "chat")) return false;
  return true;
}

/**
 * Fires a bounded, deduplicated wake request for a sleeping agent and caches
 * its promise so `useAgentWake` can join the in-flight request on navigation.
 */
export function prewakeAgent(
  agentId: string,
  now: () => number = Date.now,
  wakeImpl: typeof wakeAgent = wakeAgent,
): Promise<WakeAgentResult> | null {
  if (!agentId || !agentSleepUiEnabled()) return null;
  const ts = now();

  const existing = inFlight.get(agentId);
  if (existing && ts - existing.startedAt < PREWAKE_CONSUME_TTL_MS) {
    return existing.promise;
  }
  if (existing) inFlight.delete(agentId);

  const prevStart = lastStartedAt.get(agentId);
  if (prevStart !== undefined && ts - prevStart < PREWAKE_COOLDOWN_MS) {
    return null;
  }

  recentStarts = recentStarts.filter((t) => ts - t < PREWAKE_WINDOW_MS);
  if (recentStarts.length >= PREWAKE_MAX_PER_WINDOW) {
    return null;
  }

  if (lastStartedAt.size >= 256) {
    for (const [k, started] of lastStartedAt) {
      if (ts - started >= PREWAKE_COOLDOWN_MS) lastStartedAt.delete(k);
    }
    while (lastStartedAt.size >= 256) {
      const oldest = lastStartedAt.keys().next().value;
      if (oldest === undefined) break;
      lastStartedAt.delete(oldest);
    }
  }
  lastStartedAt.set(agentId, ts);
  recentStarts.push(ts);

  if (parseOpenId(agentId)) {
    resetWorkspaceOpenAttempt(agentId, ts);
  }
  let rawPromise: Promise<WakeAgentResult>;
  try {
    rawPromise = wakeImpl(agentId);
  } catch (error) {
    rawPromise = Promise.reject(error);
  }
  const promise = rawPromise.then(
    (result) => {
      if (result.state === "failed" && inFlight.get(agentId)?.promise === promise) {
        inFlight.delete(agentId);
      }
      return result;
    },
    (error) => {
      if (inFlight.get(agentId)?.promise === promise) inFlight.delete(agentId);
      throw error;
    },
  );
  // Prevent unhandled rejection if the user hovers and never navigates.
  promise.catch(() => undefined);

  inFlight.set(agentId, { promise, startedAt: ts });
  return promise;
}

/**
 * Claims and removes a cached pre-wake promise if it is still fresh.
 */
export function hasPendingPrewake(
  agentId: string,
  now: () => number = Date.now,
): boolean {
  const entry = inFlight.get(agentId);
  return Boolean(entry && now() - entry.startedAt < PREWAKE_CONSUME_TTL_MS);
}

export function consumePrewake(
  agentId: string,
  now: () => number = Date.now,
): Promise<WakeAgentResult> | null {
  const entry = inFlight.get(agentId);
  if (!entry) return null;
  inFlight.delete(agentId);
  if (now() - entry.startedAt >= PREWAKE_CONSUME_TTL_MS) return null;
  return entry.promise;
}

/**
 * Schedules a debounced hover pre-wake and returns a cancel callback.
 */
export function scheduleHoverPrewake(
  agentId: string,
  delayMs: number = PREWAKE_HOVER_DELAY_MS,
): () => void {
  if (!agentId || typeof window === "undefined" || !agentSleepUiEnabled()) {
    return () => undefined;
  }
  const timer = window.setTimeout(() => {
    prewakeAgent(agentId);
  }, Math.max(0, delayMs));
  return () => {
    window.clearTimeout(timer);
  };
}

export function resetPrewakeCache(): void {
  inFlight.clear();
  lastStartedAt.clear();
  recentStarts = [];
}
