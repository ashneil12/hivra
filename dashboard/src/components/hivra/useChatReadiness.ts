"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { inspectChatReadiness, type ChatReadiness } from "@/lib/hivra/chat-readiness";
import {
  getChatWakeReadinessTiming,
  type ChatWakeReadiness,
} from "@/lib/hivra/chat-wake-readiness";
import {
  getOrCreateWorkspaceOpenAttempt,
  reportClientWorkspaceOpenSpan,
} from "@/lib/telemetry/open-id";

const noWake = () => null;
const noSubscription = () => () => {};
const reportedWakePromises = new WeakSet<Promise<ChatReadiness>>();

export function useChatReadiness(id: string, status: string | undefined, url: string | null | undefined, kind: string | undefined, token: string | null | undefined, revision: number, scope?: ChatWakeReadiness) {
  const wake = useSyncExternalStore(scope?.subscribe ?? noSubscription, scope?.snapshot ?? noWake, noWake);
  const identity = useMemo(() => ({ id, status, url, kind, token, revision, wake }), [id, status, url, kind, token, revision, wake]);
  const [result, setResult] = useState<{ identity: typeof identity; value: ChatReadiness } | null>(null);
  useEffect(() => {
    let alive = true;
    const { id: resourceId, status, url, kind, token, revision: rev, wake } = identity;
    if (status === "running" && url && kind) {
      const startedAt = Date.now();
      const { openId } = getOrCreateWorkspaceOpenAttempt(resourceId, startedAt);
      void (wake ?? inspectChatReadiness(url, kind, token)).then(value => {
        if (!alive) return;
        setResult({ identity, value });
        if (wake) {
          if (reportedWakePromises.has(wake)) return;
          reportedWakePromises.add(wake);
        }
        const wakeTiming = getChatWakeReadinessTiming(wake);
        const spanStart = wakeTiming ? (wakeTiming.probeStartedAt ?? wakeTiming.startedAt) : startedAt;
        const spanEnd = wakeTiming?.settledAt ?? Date.now();
        reportClientWorkspaceOpenSpan({
          openId,
          resourceKind: "hivra_agent",
          resourceId,
          stage: "readiness_probe",
          outcome: value === "unavailable" ? "unavailable" : "ok",
          durationMs: Math.max(0, spanEnd - spanStart),
          runtime: kind,
          detail: {
            readiness_state: value,
            from_wake_overlap: Boolean(wake),
            revision: rev,
          },
        });
      });
    }
    return () => { alive = false; };
  }, [identity]);
  return result?.identity === identity ? result.value : null;
}
