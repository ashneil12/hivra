import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/** Minimum staleness (15 minutes) before rewriting hivra_agents.last_activity_at. */
export const HIVRA_AGENT_LAST_ACTIVITY_THROTTLE_SECONDS = 900;
const MAX_INT4_THROTTLE_SECONDS = 2_147_483_647;
const MAX_THROTTLE_CACHE_ENTRIES = 2048;

const lastAttemptByAgent = new Map<string, number>();

export function resetAgentLastActivityThrottleForTests(): void {
  lastAttemptByAgent.clear();
}

export interface TouchHivraAgentLastActivityInput {
  agentId: string;
  userId: string;
  activityAt?: Date | string;
  throttleSeconds?: number;
}

function parseTimestampMs(value: Date | string | undefined): number | null {
  if (value === undefined) return Date.now();
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function rememberTouch(cacheKey: string, atMs: number): void {
  const existing = lastAttemptByAgent.get(cacheKey);
  const nextMs = existing !== undefined ? Math.max(existing, atMs) : atMs;
  if (existing !== undefined) {
    lastAttemptByAgent.delete(cacheKey);
  } else if (lastAttemptByAgent.size >= MAX_THROTTLE_CACHE_ENTRIES) {
    const oldest = lastAttemptByAgent.keys().next().value;
    if (typeof oldest === "string") lastAttemptByAgent.delete(oldest);
  }
  lastAttemptByAgent.set(cacheKey, nextMs);
}

/**
 * Stamp `public.hivra_agents.last_activity_at` monotonically and write-throttled
 * (only when null or >15 minutes stale) strictly for real owner/agent activity.
 *
 * Fail-open and best-effort: never throws and never fails the caller if the DB
 * RPC is unavailable or a test stub omits `.rpc()`.
 */
export async function touchHivraAgentLastActivity(
  client: SupabaseClient | null | undefined,
  input: TouchHivraAgentLastActivityInput,
): Promise<boolean> {
  if (!client || typeof client.rpc !== "function") return false;
  const agentId = input.agentId?.trim().toLowerCase();
  const userId = input.userId?.trim();
  if (!agentId || !userId) return false;

  const atMs = parseTimestampMs(input.activityAt);
  if (atMs === null) return false;

  const rawThrottle = input.throttleSeconds ?? HIVRA_AGENT_LAST_ACTIVITY_THROTTLE_SECONDS;
  const throttleSeconds = Number.isFinite(rawThrottle)
    ? Math.min(MAX_INT4_THROTTLE_SECONDS, Math.max(0, Math.floor(rawThrottle)))
    : HIVRA_AGENT_LAST_ACTIVITY_THROTTLE_SECONDS;
  const throttleMs = throttleSeconds * 1000;
  const cacheKey = `${userId}\0${agentId}`;
  const prevMs = lastAttemptByAgent.get(cacheKey);
  if (prevMs !== undefined && atMs <= prevMs + throttleMs) {
    return false;
  }

  try {
    const { data, error } = await client.rpc("touch_hivra_agent_last_activity", {
      p_agent_id: agentId,
      p_user_id: userId,
      p_activity_at: new Date(atMs).toISOString(),
      p_throttle_seconds: throttleSeconds,
    });
    if (error) return false;
    if (data === true) {
      rememberTouch(cacheKey, atMs);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
