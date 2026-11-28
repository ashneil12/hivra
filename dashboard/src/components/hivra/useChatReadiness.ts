"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { inspectChatReadiness, type ChatReadiness } from "@/lib/hivra/chat-readiness";
import type { ChatWakeReadiness } from "@/lib/hivra/chat-wake-readiness";

const noWake = () => null;
const noSubscription = () => () => {};

export function useChatReadiness(id: string, status: string | undefined, url: string | null | undefined, kind: string | undefined, token: string | null | undefined, revision: number, scope?: ChatWakeReadiness) {
  const wake = useSyncExternalStore(scope?.subscribe ?? noSubscription, scope?.snapshot ?? noWake, noWake);
  const identity = useMemo(() => ({ id, status, url, kind, token, revision, wake }), [id, status, url, kind, token, revision, wake]);
  const [result, setResult] = useState<{ identity: typeof identity; value: ChatReadiness } | null>(null);
  useEffect(() => {
    let alive = true;
    const { status, url, kind, token, wake } = identity;
    if (status === "running" && url && kind) {
      void (wake ?? inspectChatReadiness(url, kind, token)).then(value => {
        if (alive) setResult({ identity, value });
      });
    }
    return () => { alive = false; };
  }, [identity]);
  return result?.identity === identity ? result.value : null;
}
