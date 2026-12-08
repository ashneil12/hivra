"use client";

import { useEffect, useRef, useState } from "react";
import { pollWhenVisible } from "@/lib/poll-when-visible";

export interface AgentsDeployedPollState {
  total: number;
  last24h: number;
  last7d: number;
  series?: { date: string; count: number }[];
  generatedAt?: string;
}

interface UseAgentsDeployedPollingOpts {
  initial?: AgentsDeployedPollState | null;
  includeSeries?: boolean;
  pollMs?: number;
  bumpDurationMs?: number;
}

export function useAgentsDeployedPolling({
  initial = null,
  includeSeries = false,
  pollMs = 60_000,
  bumpDurationMs = 1200,
}: UseAgentsDeployedPollingOpts = {}) {
  const [stats, setStats] = useState<AgentsDeployedPollState | null>(initial);
  const [bumped, setBumped] = useState(false);
  const lastTotalRef = useRef<number | null>(initial?.total ?? null);
  const bumpTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (bumpTimerRef.current !== null) window.clearTimeout(bumpTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const controller = new AbortController();
    const url = includeSeries
      ? "/api/stats/agents-deployed?series=1"
      : "/api/stats/agents-deployed";

    async function fetchOnce() {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        // Plain fetch (no `cache: "no-store"`): the route returns a
        // `public, s-maxage` response, so polls collapse onto Vercel's edge
        // cache instead of hitting the Fluid function on every visitor's tick.
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json().catch(() => null)) as AgentsDeployedPollState | null;
        if (cancelled || !data || typeof data.total !== "number") return;
        const prevTotal = lastTotalRef.current;
        lastTotalRef.current = data.total;
        if (prevTotal !== null && data.total > prevTotal) {
          setBumped(true);
          if (bumpTimerRef.current !== null) window.clearTimeout(bumpTimerRef.current);
          bumpTimerRef.current = window.setTimeout(() => {
            bumpTimerRef.current = null;
            setBumped(false);
          }, bumpDurationMs);
        }
        setStats(data);
      } catch {
        // ignore — next poll retries
      } finally {
        inFlight = false;
      }
    }

    fetchOnce();
    const id = window.setInterval(pollWhenVisible(fetchOnce), pollMs);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(id);
    };
  }, [includeSeries, pollMs, bumpDurationMs]);

  return { stats, bumped };
}
