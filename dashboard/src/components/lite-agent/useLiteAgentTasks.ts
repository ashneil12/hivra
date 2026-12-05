"use client";

import { useCallback, useRef, useState, type MutableRefObject } from "react";

import { usePolling } from "@/hooks/primitives";
import { useWindowEvent } from "@/hooks/primitives/useDomEvent";
import { mergePolledMessages, type TaskActionKind } from "./LiteAgentMessageActions";
import { liteApi, type BackgroundTask, type CuaGrant, type Message } from "./types";

interface ActiveContext {
  agentId: string | null;
  sessionId: string | null;
}

export interface TaskSnapshot {
  tasks: BackgroundTask[];
  cuaGrants: CuaGrant[];
}

export function useLiteAgentTasks({
  agentId,
  mountedRef,
  activeContextRef,
  localNewSessionsRef,
  onSyncMessages,
  onError,
}: {
  agentId: string | null;
  mountedRef: MutableRefObject<boolean>;
  activeContextRef: MutableRefObject<ActiveContext>;
  localNewSessionsRef: MutableRefObject<Set<string>>;
  onSyncMessages: (updater: (prev: Message[]) => Message[]) => void;
  onError: (message: string | null) => void;
}) {
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const [cuaGrants, setCuaGrants] = useState<CuaGrant[]>([]);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [busyGrantTargetId, setBusyGrantTargetId] = useState<string | null>(null);

  const tasksRef = useRef<BackgroundTask[]>([]);
  const snapshotEpochRef = useRef(0);
  const busyTaskRef = useRef<string | null>(null);
  const busyGrantRef = useRef<string | null>(null);

  const refreshSessionMessages = useCallback(
    (targetAgentId: string, targetSessionId: string) => {
      localNewSessionsRef.current.delete(targetSessionId);
      void liteApi<{ messages: Message[] }>("GET", `/agents/${targetAgentId}/sessions/${targetSessionId}`)
        .then(({ messages: list }) => {
          if (
            !mountedRef.current ||
            activeContextRef.current.agentId !== targetAgentId ||
            activeContextRef.current.sessionId !== targetSessionId
          ) {
            return;
          }
          onSyncMessages((prev) => mergePolledMessages(prev, list));
        })
        .catch(() => {});
    },
    [activeContextRef, localNewSessionsRef, mountedRef, onSyncMessages],
  );

  const resetTasks = useCallback(() => {
    snapshotEpochRef.current += 1;
    tasksRef.current = [];
    setTasks([]);
    setCuaGrants([]);
  }, []);

  const applyTaskSnapshot = useCallback(
    (
      nextTasks: BackgroundTask[],
      nextGrants?: CuaGrant[],
      options?: { checkTransitions?: boolean; includeCancelled?: boolean; targetAgentId?: string | null },
    ) => {
      const prevTasks = tasksRef.current;
      snapshotEpochRef.current += 1;
      tasksRef.current = nextTasks;
      setTasks(nextTasks);
      setCuaGrants(nextGrants ?? []);

      if (options?.checkTransitions === false) return;
      const targetAgent = options?.targetAgentId ?? activeContextRef.current.agentId;
      const currentSession = activeContextRef.current.sessionId;
      if (!targetAgent || !currentSession) return;

      const prevActiveIds = new Set(
        prevTasks
          .filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_approval")
          .map((t) => t.id),
      );
      const transitioned = nextTasks.some(
        (t) =>
          prevActiveIds.has(t.id) &&
          t.sessionId === currentSession &&
          (t.status === "completed" ||
            t.status === "failed" ||
            (options?.includeCancelled === true && t.status === "cancelled")),
      );
      if (transitioned) {
        refreshSessionMessages(targetAgent, currentSession);
      }
    },
    [activeContextRef, refreshSessionMessages],
  );

  const fetchTasksForAgent = useCallback(async (id: string): Promise<TaskSnapshot | null> => {
    try {
      const res = await liteApi<{ tasks: BackgroundTask[]; cuaGrants?: CuaGrant[] }>("GET", `/agents/${id}/tasks`);
      return { tasks: res.tasks, cuaGrants: res.cuaGrants ?? [] };
    } catch {
      return null;
    }
  }, []);

  const actOnTask = useCallback(
    async (taskId: string, action: TaskActionKind) => {
      if (!agentId || busyTaskRef.current) return;
      busyTaskRef.current = taskId;
      setBusyTaskId(taskId);
      snapshotEpochRef.current += 1;
      onError(null);
      try {
        if (action === "cancel") {
          await liteApi("POST", `/agents/${agentId}/tasks/${taskId}/cancel`, {});
        } else {
          const approveRes = await liteApi<{ task?: BackgroundTask; cuaGrants?: CuaGrant[] }>(
            "POST",
            `/agents/${agentId}/tasks/${taskId}/approve`,
            {
              approved: action === "approve" || action === "approve_10m",
              ...(action === "approve_10m" ? { grantMode: "session_10m" } : {}),
            },
          );
          if (activeContextRef.current.agentId === agentId && Array.isArray(approveRes.cuaGrants)) {
            setCuaGrants(approveRes.cuaGrants);
          }
        }
        const { tasks: list, cuaGrants: nextGrants } = await liteApi<{
          tasks: BackgroundTask[];
          cuaGrants?: CuaGrant[];
        }>("GET", `/agents/${agentId}/tasks`);
        if (activeContextRef.current.agentId === agentId) {
          applyTaskSnapshot(list, nextGrants, {
            checkTransitions: true,
            includeCancelled: action === "deny",
            targetAgentId: agentId,
          });
        }
      } catch (e) {
        onError((e as Error).message);
      } finally {
        busyTaskRef.current = null;
        setBusyTaskId(null);
      }
    },
    [activeContextRef, agentId, applyTaskSnapshot, onError],
  );

  const revokeCuaGrant = useCallback(
    async (targetId: string) => {
      if (!agentId || busyGrantRef.current) return;
      busyGrantRef.current = targetId;
      setBusyGrantTargetId(targetId);
      snapshotEpochRef.current += 1;
      onError(null);
      try {
        const res = await liteApi<{ tasks?: BackgroundTask[]; cuaGrants?: CuaGrant[] }>(
          "POST",
          `/agents/${agentId}/cua-grants/${encodeURIComponent(targetId)}/revoke`,
          {},
        );
        if (activeContextRef.current.agentId === agentId) {
          const nextTasks = Array.isArray(res.tasks) ? res.tasks : tasksRef.current;
          const nextGrants = Array.isArray(res.cuaGrants) ? res.cuaGrants : [];
          applyTaskSnapshot(nextTasks, nextGrants, { checkTransitions: true, targetAgentId: agentId });
        }
      } catch (e) {
        onError((e as Error).message);
      } finally {
        busyGrantRef.current = null;
        setBusyGrantTargetId(null);
      }
    },
    [activeContextRef, agentId, applyTaskSnapshot, onError],
  );

  const hasRunningTasks = tasks.some((t) => t.status === "queued" || t.status === "running");
  const hasActiveGrants = cuaGrants.length > 0;

  const pollOnce = useCallback(
    async (signal?: AbortSignal) => {
      if (!agentId) return;
      const pollAgentId = agentId;
      const startEpoch = snapshotEpochRef.current;
      const { tasks: next, cuaGrants: nextGrants } = await liteApi<{
        tasks: BackgroundTask[];
        cuaGrants?: CuaGrant[];
      }>("GET", `/agents/${pollAgentId}/tasks`, undefined, signal ? { signal } : undefined);
      if (
        signal?.aborted ||
        !mountedRef.current ||
        activeContextRef.current.agentId !== pollAgentId ||
        snapshotEpochRef.current !== startEpoch
      ) {
        return;
      }
      applyTaskSnapshot(next, nextGrants, { checkTransitions: true, targetAgentId: pollAgentId });
    },
    [activeContextRef, agentId, applyTaskSnapshot, mountedRef],
  );

  usePolling(
    async (signal) => {
      await pollOnce(signal);
    },
    {
      intervalMs: hasRunningTasks ? 1500 : 15000,
      enabled: Boolean(agentId && (hasRunningTasks || hasActiveGrants)),
      immediate: false,
      pauseWhenHidden: true,
    },
  );

  useWindowEvent(
    "focus",
    () => {
      if (agentId && (hasRunningTasks || hasActiveGrants)) {
        void pollOnce().catch(() => {});
      }
    },
    Boolean(agentId && (hasRunningTasks || hasActiveGrants)),
  );

  return {
    tasks,
    cuaGrants,
    busyTaskId,
    busyGrantTargetId,
    resetTasks,
    applyTaskSnapshot,
    fetchTasksForAgent,
    actOnTask,
    revokeCuaGrant,
  };
}
