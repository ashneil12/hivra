"use client";

import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { mergePolledMessages } from "./LiteAgentMessageActions";
import type { WatchControls } from "./LiteAgentWatchesSection";
import {
  defaultWatchLimitsForTier,
  liteApi,
  type Agent,
  type Me,
  type Message,
  type MessageAction,
  type ScheduleChannel,
  type ScheduleItem,
  type WatchItem,
  type WatchLimits,
} from "./types";

export interface CheckinsControls extends WatchControls {
  schedules: ScheduleItem[];
  scheduleUsage: { usedToday: number; dailyLimit: number };
  onSchedulesChanged: () => Promise<void>;
}

export function useLiteAgentWatches({
  mountedRef,
  activeContextRef,
  localNewSessionsRef,
  setMessages,
  setChatError,
}: {
  mountedRef: MutableRefObject<boolean>;
  activeContextRef: MutableRefObject<{ agentId: string | null; sessionId: string | null }>;
  localNewSessionsRef: MutableRefObject<Set<string>>;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  setChatError: Dispatch<SetStateAction<string | null>>;
}) {
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [scheduleUsage, setScheduleUsage] = useState({ usedToday: 0, dailyLimit: 3 });
  const [watches, setWatches] = useState<WatchItem[]>([]);
  const [watchLimits, setWatchLimits] = useState<WatchLimits>({ maxActive: 1, minIntervalMinutes: 1440 });
  const [creatingWatchKey, setCreatingWatchKey] = useState<string | null>(null);
  const [watchActionError, setWatchActionError] = useState<{ key: string; message: string } | null>(null);
  const [dismissedWatchKeys, setDismissedWatchKeys] = useState<ReadonlySet<string>>(() => new Set());

  const schedulesSeqRef = useRef(0);
  const watchesSeqRef = useRef(0);
  const acceptingWatchRef = useRef(false);
  const entitlementTierRef = useRef<Me["entitlement"] | undefined>(undefined);

  const syncEntitlementTier = useCallback((entitlement: Me["entitlement"] | undefined) => {
    entitlementTierRef.current = entitlement;
    setWatchLimits(defaultWatchLimitsForTier(entitlement?.tier));
  }, []);

  const resetAll = useCallback(() => {
    schedulesSeqRef.current += 1;
    watchesSeqRef.current += 1;
    acceptingWatchRef.current = false;
    setSchedules([]);
    setWatches([]);
    setCreatingWatchKey(null);
    setWatchActionError(null);
    setDismissedWatchKeys(new Set());
  }, []);

  const loadSchedules = useCallback(
    async (id: string) => {
      const seq = ++schedulesSeqRef.current;
      try {
        const data = await liteApi<{ schedules: ScheduleItem[]; usedToday: number; dailyLimit: number }>(
          "GET",
          `/agents/${id}/schedules`,
        );
        if (!mountedRef.current || seq !== schedulesSeqRef.current || activeContextRef.current.agentId !== id) return;
        setSchedules(data.schedules);
        setScheduleUsage({ usedToday: data.usedToday, dailyLimit: data.dailyLimit });
      } catch {
        if (!mountedRef.current || seq !== schedulesSeqRef.current || activeContextRef.current.agentId !== id) return;
        setSchedules([]);
      }
    },
    [mountedRef, activeContextRef],
  );

  const loadWatches = useCallback(
    async (id: string) => {
      const seq = ++watchesSeqRef.current;
      try {
        const data = await liteApi<{ watches: WatchItem[]; limits?: WatchLimits }>("GET", `/agents/${id}/watches`);
        if (!mountedRef.current || seq !== watchesSeqRef.current || activeContextRef.current.agentId !== id) return;
        setWatches(Array.isArray(data.watches) ? data.watches : []);
        setWatchLimits(data.limits ?? defaultWatchLimitsForTier(entitlementTierRef.current?.tier));
      } catch {
        if (!mountedRef.current || seq !== watchesSeqRef.current || activeContextRef.current.agentId !== id) return;
        setWatches([]);
        setWatchLimits(defaultWatchLimitsForTier(entitlementTierRef.current?.tier));
      }
    },
    [mountedRef, activeContextRef],
  );

  const loadAll = useCallback(
    async (id: string) => {
      await Promise.all([loadSchedules(id), loadWatches(id)]);
    },
    [loadSchedules, loadWatches],
  );

  const acceptSuggestedWatch = useCallback(
    async (
      agent: Agent | null,
      sessionId: string | null,
      defaultChannel: ScheduleChannel,
      action: Extract<MessageAction, { type: "suggest_watch" }>,
      key: string,
    ) => {
      if (!agent || acceptingWatchRef.current) return;
      acceptingWatchRef.current = true;
      const targetAgentId = agent.id;
      setCreatingWatchKey(key);
      setWatchActionError(null);
      setChatError(null);
      try {
        const interval = Math.max(watchLimits.minIntervalMinutes, action.intervalMinutes ?? 1440);
        await liteApi<{ watch: WatchItem }>("POST", `/agents/${targetAgentId}/watches`, {
          title: action.title,
          what: action.what,
          sourceUrl: action.sourceUrl,
          ...(action.sourceLabel ? { sourceLabel: action.sourceLabel } : {}),
          ...(action.compareUrl ? { compareUrl: action.compareUrl } : {}),
          ...(action.compareLabel ? { compareLabel: action.compareLabel } : {}),
          pingCriteria: action.pingCriteria,
          intervalMinutes: interval,
          channel: defaultChannel,
          ...(sessionId ? { originSessionId: sessionId } : {}),
        });
        if (mountedRef.current && activeContextRef.current.agentId === targetAgentId) {
          await loadWatches(targetAgentId);
        }
      } catch (e) {
        if (mountedRef.current && activeContextRef.current.agentId === targetAgentId) {
          setWatchActionError({ key, message: (e as Error).message });
        }
      } finally {
        acceptingWatchRef.current = false;
        if (mountedRef.current && activeContextRef.current.agentId === targetAgentId) {
          setCreatingWatchKey(null);
        }
      }
    },
    [activeContextRef, loadWatches, mountedRef, setChatError, watchLimits.minIntervalMinutes],
  );

  const dismissSuggestedWatch = useCallback((key: string) => {
    setDismissedWatchKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const buildControls = useCallback(
    (agentId: string, sessionId: string | null): CheckinsControls => ({
      schedules,
      scheduleUsage,
      onSchedulesChanged: () => loadSchedules(agentId),
      watches,
      limits: watchLimits,
      currentSessionId: sessionId,
      onChanged: async (reloadThread?: boolean) => {
        const currentSess = activeContextRef.current.sessionId;
        await loadWatches(agentId);
        if (reloadThread && currentSess) {
          localNewSessionsRef.current.delete(currentSess);
          const refreshed = await liteApi<{ messages: Message[] }>(
            "GET",
            `/agents/${agentId}/sessions/${currentSess}`,
          ).catch(() => null);
          if (
            refreshed &&
            mountedRef.current &&
            activeContextRef.current.agentId === agentId &&
            activeContextRef.current.sessionId === currentSess
          ) {
            setMessages((prev) => mergePolledMessages(prev, refreshed.messages));
          }
        }
      },
    }),
    [
      activeContextRef,
      loadSchedules,
      loadWatches,
      localNewSessionsRef,
      mountedRef,
      scheduleUsage,
      schedules,
      setMessages,
      watchLimits,
      watches,
    ],
  );

  const buildCardProps = (
    agent: Agent | null,
    sessionId: string | null,
    onManageWatches: () => void,
  ) => {
    const defaultWatchChannel = resolveDefaultWatchChannel(agent);
    return {
      activeWatches: watches,
      watchLimits,
      defaultWatchChannel,
      creatingWatchKey,
      watchActionError,
      dismissedWatchKeys,
      onAcceptWatch: (action: Extract<MessageAction, { type: "suggest_watch" }>, key: string) =>
        void acceptSuggestedWatch(agent, sessionId, defaultWatchChannel, action, key),
      onDismissWatch: dismissSuggestedWatch,
      onManageWatches,
    };
  };

  return {
    schedules,
    watches,
    watchLimits,
    enabledCount: schedules.filter((s) => s.enabled).length + watches.filter((w) => w.enabled).length,
    syncEntitlementTier,
    resetAll,
    loadAll,
    buildControls,
    buildCardProps,
  };
}

export function resolveDefaultWatchChannel(agent: Agent | null): ScheduleChannel {
  if (agent?.channels?.telegramConnected) return "telegram";
  if (agent?.channels?.whatsappConnected) return "whatsapp";
  if (agent?.channels?.discordConnected) return "discord";
  return "web";
}
