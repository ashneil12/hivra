"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { pollWhenVisible } from "@/lib/poll-when-visible";
import {
  ArrowUp,
  Bell,
  Brain,
  ChevronDown,
  Clock,
  Cpu,
  ImagePlus,
  KeyRound,
  Layers,
  Mic,
  MicOff,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Paperclip,
  Phone,
  Plus,
  Send,
  SlidersHorizontal,
} from "lucide-react";

import { usePolling } from "@/hooks/primitives";
import { useWindowEvent } from "@/hooks/primitives/useDomEvent";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import {
  useComposioConnect,
  useComposioConnectedApps,
  useComposioKey,
} from "@/lib/composio/use-composio-connect";
import {
  attachmentPayloadSize,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TOTAL_ATTACHMENTS_CHARS,
  prepareChatAttachment,
} from "./attachments";
import {
  AgentLimitModal,
  ComputeSetupModal,
  DeleteAgentModal,
  ImageLightboxModal,
} from "./LiteAgentModals";
import { LiteAgentOnboarding } from "./LiteAgentOnboarding";
import {
  ActiveTasksBanner,
  AllowanceLine,
  BubbleGroup,
  FirstWinCard,
  mergePolledMessages,
  PendingAttachmentsStrip,
  TypingBubble,
} from "./LiteAgentMessageActions";
import { LiteAgentRail } from "./LiteAgentRail";
import dynamic from "next/dynamic";
const LiteAgentSettingsDrawer = dynamic(() => import("./LiteAgentSettingsDrawer").then((m) => m.LiteAgentSettingsDrawer), { ssr: false });
import { LiteAgentVoiceCallModal, useVoiceCallController } from "./LiteAgentVoiceCallModal";
import {
  useHideMobileBottomNavWhileOpen,
  useMobileRailAutoCollapse,
  useSwipeGesture,
  useTranscriptAutoScroll,
} from "./useLiteAgentMobile";
import {
  isSpeechRecognitionSupported,
  startSpeechRecognition,
  type SpeechSession,
} from "./voice";
import {
  avatarInitial,
  computeMessageRunMeta,
  loadAgentVisualPrefs,
  loadRailPreference,
  resolveBubbleAccent,
  saveAgentVisualPrefs,
  saveRailPreference,
  type LiteAgentVisualPrefs,
} from "./bubble-theme";
import {
  STARTER_PROMPTS,
  defaultWatchLimitsForTier,
  liteApi,
  type Agent,
  type Allowance,
  type BackgroundTask,
  type DrawerTab,
  type EnsureSandboxResponse,
  type Me,
  type Message,
  type MessageAction,
  type MessageAttachment,
  type ScheduleChannel,
  type ScheduleItem,
  type WatchItem,
  type WatchLimits,
} from "./types";
import styles from "./LiteAgentApp.module.css";

export function LiteAgentApp({ explicitInference = false }: { explicitInference?: boolean }) {
  const [me, setMe] = useState<Me | null>(null);
  const [agent, setAgent] = useState<Agent | null>(null);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [scheduleUsage, setScheduleUsage] = useState({ usedToday: 0, dailyLimit: 3 });
  const [watches, setWatches] = useState<WatchItem[]>([]);
  const [watchLimits, setWatchLimits] = useState<WatchLimits>({ maxActive: 1, minIntervalMinutes: 1440 });
  const [creatingWatchKey, setCreatingWatchKey] = useState<string | null>(null);
  const [watchActionError, setWatchActionError] = useState<{ key: string; message: string } | null>(null);
  const [dismissedWatchKeys, setDismissedWatchKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionFetchTick, setSessionFetchTick] = useState(0);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<MessageAttachment[]>([]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [sending, setSending] = useState(false);
  const [inference, setInference] = useState<"" | "byok" | "managed">("");
  const [chatError, setChatError] = useState<string | null>(null);

  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    if (window.innerWidth <= 900) return true;
    const saved = loadRailPreference();
    return saved === "closed";
  });
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<LiteAgentVisualPrefs>({ accent: "blue", instantReplies: false });

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deletingAgent, setDeletingAgent] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [computeModalOpen, setComputeModalOpen] = useState(false);
  const [spinningSandbox, setSpinningSandbox] = useState(false);
  const [startingComputerIds, setStartingComputerIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sandboxStatus, setSandboxStatus] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);
  const [limitModalOpen, setLimitModalOpen] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ name: string; dataUrl: string } | null>(null);
  const [highlightAppSlug, setHighlightAppSlug] = useState<string | null>(null);
  const [firstWinDismissed, setFirstWinDismissed] = useState(false);

  const composioKey = useComposioKey();
  const composioConnect = useComposioConnect();
  const composioConnectedApps = useComposioConnectedApps();

  const managedAttempt = useRef<{ id: string; sessionId: string; content: string } | null>(null);
  const localNewSessionsRef = useRef<Set<string>>(new Set());
  const selectSeqRef = useRef(0);
  const schedulesSeqRef = useRef(0);
  const watchesSeqRef = useRef(0);
  const acceptingWatchRef = useRef(false);
  const entitlementTierRef = useRef<Me["entitlement"] | undefined>(undefined);
  const mountedRef = useRef(true);
  const activeContextRef = useRef<{ agentId: string | null; sessionId: string | null }>({ agentId: null, sessionId: null });
  const composerEpochRef = useRef(0);
  const draftRef = useRef("");
  const pendingAttachmentsRef = useRef<MessageAttachment[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const {
    setTranscriptNode,
    setThreadNode,
    showJumpToBottom,
    handleTranscriptScroll,
    handleUserScrollIntent,
    scrollToEnd,
  } = useTranscriptAutoScroll(textareaRef);
  const isRailOverlayMode = useMobileRailAutoCollapse(() => setRailCollapsed(true));
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const headerMenuRef = useRef<HTMLElement>(null);
  const headerMenuBtnRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const voiceEndCallRef = useRef<() => void>(() => {});
  const voiceOpenRef = useRef(false);

  const agentId = agent?.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dictationSessionRef.current?.abort();
      dictationSessionRef.current = null;
      voiceEndCallRef.current();
    };
  }, []);

  useEffect(() => {
    activeContextRef.current = { agentId, sessionId };
  }, [agentId, sessionId]);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);

  const scrollToEndIfPinned = useCallback(() => {
    scrollToEnd();
  }, [scrollToEnd]);

  const syncAgentSummary = useCallback((updated: Agent) => {
    if (!activeContextRef.current.agentId || updated.id === activeContextRef.current.agentId) {
      setAgent(updated);
    }
    setMe((prev) =>
      prev
        ? {
            ...prev,
            agents: prev.agents.map((a) =>
              a.id === updated.id
                ? { ...a, name: updated.name, avatarUrl: updated.avatarUrl ?? null }
                : a,
            ),
          }
        : prev,
    );
  }, []);

  const loadSchedules = useCallback(async (id: string) => {
    const seq = ++schedulesSeqRef.current;
    try {
      const data = await liteApi<{ schedules: ScheduleItem[]; usedToday: number; dailyLimit: number }>("GET", `/agents/${id}/schedules`);
      if (!mountedRef.current || seq !== schedulesSeqRef.current || activeContextRef.current.agentId !== id) return;
      setSchedules(data.schedules);
      setScheduleUsage({ usedToday: data.usedToday, dailyLimit: data.dailyLimit });
    } catch {
      if (!mountedRef.current || seq !== schedulesSeqRef.current || activeContextRef.current.agentId !== id) return;
      setSchedules([]);
    }
  }, []);

  const loadWatches = useCallback(async (id: string) => {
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
  }, []);

  const selectAgent = useCallback(
    async (id: string) => {
      const seq = ++selectSeqRef.current;
      setChatError(null);
      setSandboxStatus(null);
      try {
        const { agent: full } = await liteApi<{ agent: Agent }>("GET", `/agents/${id}`);
        if (seq !== selectSeqRef.current) return;
        const switchedAgent = activeContextRef.current.agentId !== full.id;
        if (switchedAgent) {
          dictationSessionRef.current?.abort();
          dictationSessionRef.current = null;
          setDictating(false);
          voiceEndCallRef.current();
          localNewSessionsRef.current.clear();
          composerEpochRef.current += 1;
          schedulesSeqRef.current += 1;
          watchesSeqRef.current += 1;
          acceptingWatchRef.current = false;
          setMessages([]);
          setDraft("");
          setPendingAttachments([]);
          setInference("");
          setSchedules([]);
          setWatches([]);
          setCreatingWatchKey(null);
          setWatchActionError(null);
          setDismissedWatchKeys(new Set());
        }
        const nextSessionId = full.sessions[0]?.id ?? null;
        activeContextRef.current = { agentId: full.id, sessionId: nextSessionId };
        setAgent(full);
        setSessionId(nextSessionId);
        setSessionFetchTick((t) => t + 1);
        setPrefs(loadAgentVisualPrefs(full.id));
        setCreating(false);
        const [taskResult] = await Promise.all([
          liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${id}/tasks`).catch(() => ({ tasks: [] as BackgroundTask[] })),
          loadSchedules(id),
          loadWatches(id),
        ]);
        if (seq !== selectSeqRef.current) return;
        setTasks(taskResult.tasks);
      } catch (e) {
        if (seq !== selectSeqRef.current) return;
        setChatError((e as Error).message);
      }
    },
    [loadSchedules, loadWatches],
  );

  const load = useCallback(
    async (preferredAgentId?: string) => {
      setLoadError(null);
      try {
        const data = await liteApi<Me>("GET", "/me");
        entitlementTierRef.current = data.entitlement;
        setMe(data);
        setAllowance(data.allowance);
        setWatchLimits(defaultWatchLimitsForTier(data.entitlement?.tier));
        const target = (preferredAgentId && data.agents.find((a) => a.id === preferredAgentId)) || data.agents[0];
        if (target) {
          await selectAgent(target.id);
        } else {
          setAgent(null);
          setSessionId(null);
          setMessages([]);
          setTasks([]);
          setSchedules([]);
          setWatches([]);
        }
      } catch (e) {
        setLoadError((e as Error).message);
      }
    },
    [selectAgent],
  );

  useEffect(() => {
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    if (!agentId || !sessionId) {
      setMessages([]);
      setLoadingMessages(false);
      return;
    }
    if (localNewSessionsRef.current.has(sessionId)) {
      setLoadingMessages(false);
      return;
    }
    let cancelled = false;
    setLoadingMessages(true);
    liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${sessionId}`)
      .then(({ messages: list }) => {
        if (!cancelled) {
          setMessages(list);
          scrollToEnd({ force: true, instant: true });
        }
      })
      .catch((e) => {
        if (!cancelled) setChatError((e as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoadingMessages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, sessionId, sessionFetchTick, scrollToEnd]);

  useEffect(() => {
    scrollToEnd();
  }, [messages, sending, scrollToEnd]);

  useEffect(() => {
    scrollToEnd({ force: true, instant: true });
  }, [sessionId, scrollToEnd]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  useEffect(() => {
    if (!headerMenuOpen && !plusMenuOpen && !drawerTab && railCollapsed) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (headerMenuOpen && !headerMenuRef.current?.contains(target) && !headerMenuBtnRef.current?.contains(target)) {
        setHeaderMenuOpen(false);
      }
      if (plusMenuOpen && !plusMenuRef.current?.contains(target) && !plusBtnRef.current?.contains(target)) {
        setPlusMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (deleteModalOpen || computeModalOpen || limitModalOpen || lightboxImage || voiceOpenRef.current) return;
      if (headerMenuOpen) {
        setHeaderMenuOpen(false);
        headerMenuBtnRef.current?.focus();
        return;
      }
      if (plusMenuOpen) {
        setPlusMenuOpen(false);
        plusBtnRef.current?.focus();
        return;
      }
      if (drawerTab) {
        setDrawerTab(null);
        return;
      }
      if (!railCollapsed && typeof window !== "undefined" && window.innerWidth <= 900) {
        setRailCollapsed(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMenuOpen, plusMenuOpen, drawerTab, railCollapsed, deleteModalOpen, computeModalOpen, limitModalOpen, lightboxImage]);

  const refreshAgent = useCallback(async () => {
    if (!agentId) return;
    const { agent: next } = await liteApi<{ agent: Agent }>("GET", `/agents/${agentId}`);
    syncAgentSummary(next);
  }, [agentId, syncAgentSummary]);

  const handleBilling = useCallback(
    (billing: {
      starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
      managedVeniceAvailableMicroUsd?: number;
    }) => {
      setMe((prev) => {
        if (!prev?.entitlement) return prev;
        return {
          ...prev,
          entitlement: {
            ...prev.entitlement,
            ...(billing.starterAllowance ? { starterAllowance: billing.starterAllowance } : {}),
            ...(typeof billing.managedVeniceAvailableMicroUsd === "number"
              ? { managedVeniceAvailableMicroUsd: billing.managedVeniceAvailableMicroUsd }
              : {}),
          },
        };
      });
    },
    [],
  );

  const actOnTask = useCallback(
    async (taskId: string, action: "approve" | "deny" | "cancel") => {
      if (!agentId || busyTaskId) return;
      setBusyTaskId(taskId);
      setChatError(null);
      try {
        if (action === "cancel") {
          await liteApi("POST", `/agents/${agentId}/tasks/${taskId}/cancel`, {});
        } else {
          await liteApi("POST", `/agents/${agentId}/tasks/${taskId}/approve`, { approved: action === "approve" });
        }
        const { tasks: list } = await liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${agentId}/tasks`);
        if (activeContextRef.current.agentId === agentId) {
          setTasks(list);
          const updated = list.find((t) => t.id === taskId);
          const currentSession = activeContextRef.current.sessionId;
          if (
            updated &&
            updated.sessionId === currentSession &&
            (updated.status === "completed" || updated.status === "failed") &&
            currentSession
          ) {
            localNewSessionsRef.current.delete(currentSession);
            void liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${currentSession}`)
              .then(({ messages: msgs }) => {
                if (
                  mountedRef.current &&
                  activeContextRef.current.agentId === agentId &&
                  activeContextRef.current.sessionId === currentSession
                ) {
                  setMessages((prev) => mergePolledMessages(prev, msgs));
                }
              })
              .catch(() => {});
          }
        }
      } catch (e) {
        setChatError((e as Error).message);
      } finally {
        setBusyTaskId(null);
      }
    },
    [agentId, busyTaskId],
  );

  const handleSpinSandbox = useCallback(async (): Promise<EnsureSandboxResponse | null> => {
    if (!agent || spinningSandbox) return null;
    setSpinningSandbox(true);
    setSandboxStatus({ tone: "info", text: "Checking and preparing your Linux cloud sandbox..." });
    try {
      const res = await fetch("/api/lite-agents/ensure-sandbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentName: agent.name }),
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as EnsureSandboxResponse;
      if (!res.ok || !data.ok) {
        const msg = data.error || "Could not start a cloud sandbox right now.";
        setSandboxStatus({ tone: "error", text: msg });
        return { ...data, ok: false, error: msg };
      }
      const msg =
        data.message ||
        (data.created
          ? `Cloud sandbox "${data.target?.name || "Sandbox"}" is running and ready.`
          : `Your cloud sandbox "${data.target?.name || "Sandbox"}" is already online.`);
      setSandboxStatus({ tone: "ok", text: msg });
      await refreshAgent().catch(() => {});
      return data;
    } catch (e) {
      const msg = (e as Error).message || "Could not reach Hivra to start a sandbox.";
      setSandboxStatus({ tone: "error", text: msg });
      return { ok: false, error: msg };
    } finally {
      setSpinningSandbox(false);
    }
  }, [agent, spinningSandbox, refreshAgent]);

  const startingComputersRef = useRef<Set<string>>(new Set());

  const handleStartCloudComputer = useCallback(
    async (computerId: string, computerName: string): Promise<{ ok: boolean; message: string }> => {
      if (startingComputersRef.current.has(computerId)) {
        return { ok: true, message: `${computerName} is already starting…` };
      }
      const startAgentId = activeContextRef.current.agentId;
      startingComputersRef.current.add(computerId);
      setStartingComputerIds(new Set(startingComputersRef.current));
      setSandboxStatus({ tone: "info", text: `Starting ${computerName}…` });
      try {
        const res = await fetch(`/api/hivra/agents/${encodeURIComponent(computerId)}/action`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start" }),
          cache: "no-store",
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        const stillSameAgent = activeContextRef.current.agentId === startAgentId;
        if (!res.ok) {
          const message = data.error || data.message || `Could not start ${computerName}.`;
          if (stillSameAgent) setSandboxStatus({ tone: "error", text: message });
          return { ok: false, message };
        }
        const message = `${computerName} is starting up — it usually takes 20–40 seconds to come online.`;
        if (stillSameAgent) setSandboxStatus({ tone: "ok", text: message });
        await refreshAgent().catch(() => {});
        return { ok: true, message };
      } catch (e) {
        const message = (e as Error).message || `Could not reach Hivra to start ${computerName}.`;
        if (activeContextRef.current.agentId === startAgentId) {
          setSandboxStatus({ tone: "error", text: message });
        }
        return { ok: false, message };
      } finally {
        startingComputersRef.current.delete(computerId);
        if (mountedRef.current) {
          setStartingComputerIds(new Set(startingComputersRef.current));
        }
      }
    },
    [refreshAgent],
  );

  const confirmDeleteAgent = useCallback(async () => {
    if (!agent || deletingAgent) return;
    setDeletingAgent(true);
    setDeleteError(null);
    try {
      await liteApi("DELETE", `/agents/${agent.id}`);
      setDeleteModalOpen(false);
      setDrawerTab(null);
      await load();
    } catch (e) {
      setDeleteError((e as Error).message);
    } finally {
      setDeletingAgent(false);
    }
  }, [agent, deletingAgent, load]);

  const updatePrefs = useCallback(
    (next: LiteAgentVisualPrefs) => {
      setPrefs(next);
      if (agentId) saveAgentVisualPrefs(agentId, next);
    },
    [agentId],
  );

  const toggleRail = useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      if (typeof window !== "undefined" && window.innerWidth > 900) {
        saveRailPreference(next ? "closed" : "open");
      }
      return next;
    });
  }, []);

  const collapseMobileRail = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 900) {
      setRailCollapsed(true);
    }
  }, []);

  const runningTaskKey = tasks
    .filter((t) => t.status === "queued" || t.status === "running")
    .map((t) => t.id)
    .sort()
    .join(",");

  useEffect(() => {
    if (!agentId || !runningTaskKey) return;
    let pollStopped = false;
    const runningIds = new Set(runningTaskKey.split(","));
    const timer = window.setInterval(pollWhenVisible(() =>
      liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${agentId}/tasks`)
        .then(({ tasks: next }) => {
          if (pollStopped || !mountedRef.current || activeContextRef.current.agentId !== agentId) return;
          setTasks(next);
          const currentSession = activeContextRef.current.sessionId;
          const finishedOnSession = Boolean(
            currentSession &&
              next.some(
                (t) =>
                  runningIds.has(t.id) &&
                  t.sessionId === currentSession &&
                  (t.status === "completed" || t.status === "failed"),
              ),
          );
          if (finishedOnSession && currentSession) {
            localNewSessionsRef.current.delete(currentSession);
            void liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${currentSession}`)
              .then(({ messages: list }) => {
                if (
                  !mountedRef.current ||
                  activeContextRef.current.agentId !== agentId ||
                  activeContextRef.current.sessionId !== currentSession
                ) {
                  return;
                }
                setMessages((prev) => mergePolledMessages(prev, list));
              })
              .catch(() => {});
          }
        })
        .catch(() => {}),
    ), 1500);
    return () => { pollStopped = true; window.clearInterval(timer); };
  }, [agentId, runningTaskKey]);

  const addFilesToComposer = useCallback(async (files: FileList | File[]) => {
    if (explicitInference) return;
    const arr = Array.from(files);
    if (arr.length === 0) return;
    const startEpoch = composerEpochRef.current;
    const startAgentId = activeContextRef.current.agentId;
    setChatError(null);

    const existing = pendingAttachmentsRef.current;
    const availableSlots = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - existing.length);
    if (availableSlots === 0) {
      setChatError(`You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`);
      return;
    }
    if (arr.length > availableSlots) {
      setChatError(`Only the first ${availableSlots} ${availableSlots === 1 ? "file was" : "files were"} added (max ${MAX_ATTACHMENTS_PER_MESSAGE} per message).`);
    }

    const batch = arr.slice(0, availableSlots);
    const prepared: MessageAttachment[] = [];
    for (const file of batch) {
      try {
        prepared.push(await prepareChatAttachment(file));
      } catch (e) {
        setChatError((e as Error).message);
      }
    }
    if (
      prepared.length === 0 ||
      composerEpochRef.current !== startEpoch ||
      activeContextRef.current.agentId !== startAgentId
    ) {
      return;
    }

    let overflowed = false;
    setPendingAttachments((prev) => {
      const next = [...prev];
      let usedChars = next.reduce((sum, item) => sum + attachmentPayloadSize(item), 0);
      for (const att of prepared) {
        if (next.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          overflowed = true;
          break;
        }
        const size = attachmentPayloadSize(att);
        if (usedChars + size > MAX_TOTAL_ATTACHMENTS_CHARS) {
          overflowed = true;
          continue;
        }
        next.push(att);
        usedChars += size;
      }
      return next;
    });
    if (overflowed) {
      setChatError("Total attachment size is too large for one message. Send fewer or smaller images.");
    }
    textareaRef.current?.focus();
  }, [explicitInference]);

  const currentHasUserMessage = messages.some((m) => m.role === "user");

  const newChat = async () => {
    if (!agentId || creatingSession || loadingMessages) return;
    if (dictationSessionRef.current) stopDictation(true);
    setChatError(null);
    setPlusMenuOpen(false);
    collapseMobileRail();
    if (sessionId && !currentHasUserMessage) {
      textareaRef.current?.focus();
      return;
    }
    setCreatingSession(true);
    try {
      const { session } = await liteApi<{ session: { id: string; reused?: boolean } }>(
        "POST",
        `/agents/${agentId}/sessions`,
        { reuseEmpty: true },
      );
      if (!session.reused) {
        localNewSessionsRef.current.add(session.id);
        setMessages([]);
      }
      setSessionId(session.id);
      setSessionFetchTick((t) => t + 1);
      await refreshAgent();
      textareaRef.current?.focus();
    } catch (e) {
      setChatError((e as Error).message);
    } finally {
      setCreatingSession(false);
    }
  };

  const deleteChatSession = async (targetSessionId: string) => {
    if (!agentId || sending || deletingSessionId) return;
    setDeletingSessionId(targetSessionId);
    setChatError(null);
    try {
      await liteApi("DELETE", `/agents/${agentId}/sessions/${targetSessionId}`);
      localNewSessionsRef.current.delete(targetSessionId);
      const { agent: next } = await liteApi<{ agent: Agent }>("GET", `/agents/${agentId}`);
      syncAgentSummary(next);
      if (targetSessionId === sessionId) {
        setMessages([]);
        setSessionId(next.sessions[0]?.id ?? null);
        setSessionFetchTick((t) => t + 1);
      }
    } catch (e) {
      setChatError((e as Error).message);
    } finally {
      setDeletingSessionId(null);
    }
  };

  const managed = explicitInference && inference === "managed";
  const canAttach = !explicitInference;
  const canSend = Boolean(
    agent && (!explicitInference || (managed ? draft.trim().length <= 1000 : inference === "byok" && agent.usesOwnKey)),
  );
  const composerReady = Boolean(
    (draft.trim() || (canAttach && pendingAttachments.length > 0)) && canSend && !sending,
  );

  const [dictating, setDictating] = useState(false);
  const dictationSessionRef = useRef<SpeechSession | null>(null);
  const dictationPrefixRef = useRef("");

  const stopDictation = useCallback((abort = false) => {
    const active = dictationSessionRef.current;
    dictationSessionRef.current = null;
    if (active) {
      if (abort) active.abort();
      else active.stop();
    }
    setDictating(false);
  }, []);

  const toggleDictation = useCallback(() => {
    if (dictating) {
      stopDictation(false);
      return;
    }
    if (!isSpeechRecognitionSupported()) {
      setChatError("Voice dictation needs Chrome, Safari, or Edge.");
      return;
    }
    setChatError(null);
    dictationPrefixRef.current = draftRef.current.trim();
    const session = startSpeechRecognition({
      continuous: true,
      onStart: () => setDictating(true),
      onInterim: (spoken) => {
        const prefix = dictationPrefixRef.current;
        setDraft(prefix ? `${prefix} ${spoken}` : spoken);
      },
      onFinal: (spoken) => {
        const prefix = dictationPrefixRef.current;
        setDraft(prefix ? `${prefix} ${spoken}` : spoken);
      },
      onError: (_code, message) => {
        if (message) setChatError(message);
        dictationSessionRef.current = null;
        setDictating(false);
      },
      onEnd: () => {
        dictationSessionRef.current = null;
        setDictating(false);
      },
    });
    if (!session) {
      setChatError("Voice dictation needs Chrome, Safari, or Edge.");
      return;
    }
    dictationSessionRef.current = session;
    setDictating(true);
  }, [dictating, stopDictation]);

  useWindowEvent(
    "pagehide",
    () => {
      if (dictationSessionRef.current) stopDictation(true);
    },
    dictating,
  );

  const sendText = async (
    rawContent: string,
    overrideAttachments?: MessageAttachment[],
  ): Promise<Message | null> => {
    if (!agent) return null;
    if (dictationSessionRef.current) stopDictation(true);
    const content = rawContent.trim();
    const attachmentsToSend = canAttach ? (overrideAttachments ?? pendingAttachments) : [];
    if ((!content && attachmentsToSend.length === 0) || sending || !canSend) return null;
    const startAgentId = agent.id;
    setChatError(null);
    setSending(true);
    let target = sessionId;
    const pendingId = `pending-${Date.now()}`;
    try {
      if (!target) {
        const { session } = await liteApi<{ session: { id: string } }>("POST", `/agents/${startAgentId}/sessions`, {
          reuseEmpty: true,
        });
        target = session.id;
        localNewSessionsRef.current.add(target);
        activeContextRef.current = { agentId: startAgentId, sessionId: target };
        setSessionId(target);
      }
      const nowIso = new Date().toISOString();
      setMessages((list) => [
        ...list,
        {
          id: pendingId,
          role: "user",
          content,
          ...(attachmentsToSend.length > 0 ? { attachments: attachmentsToSend } : {}),
          createdAt: nowIso,
        },
      ]);
      scrollToEnd({ force: true });
      setDraft("");
      if (!overrideAttachments) setPendingAttachments([]);
      const path = managed ? "managed-messages" : explicitInference ? "own-key-messages" : "messages";
      if (managed && (managedAttempt.current?.sessionId !== target || managedAttempt.current?.content !== content)) {
        managedAttempt.current = { id: crypto.randomUUID(), sessionId: target, content };
      }
      const payload = managed
        ? { content, requestId: managedAttempt.current?.id }
        : {
            content,
            ...(attachmentsToSend.length > 0 ? { attachments: attachmentsToSend } : {}),
          };
      const result = await liteApi<{
        reply: Message;
        allowance: Allowance | null;
        billing?: {
          starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
          managedVeniceAvailableMicroUsd?: number;
        };
      }>("POST", `/agents/${startAgentId}/sessions/${target}/${path}`, payload);
      if (managed) managedAttempt.current = null;
      if (result.allowance) setAllowance(result.allowance);
      if (result.billing) handleBilling(result.billing);
      const stillOnSession =
        activeContextRef.current.agentId === startAgentId && activeContextRef.current.sessionId === target;
      if (stillOnSession) {
        localNewSessionsRef.current.delete(target);
        setMessages((list) => {
          const updated = list.map((m) => (m.id === pendingId ? { ...m, id: `sent-${Date.now()}` } : m));
          if (updated.some((m) => String(m.id) === String(result.reply.id))) {
            return updated;
          }
          return [...updated, { ...result.reply, animate: true }];
        });
      }
      if (activeContextRef.current.agentId === startAgentId) {
        await refreshAgent();
        const [nextTasksRes] = await Promise.all([
          liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${startAgentId}/tasks`).catch(() => null),
          loadWatches(startAgentId),
          loadSchedules(startAgentId),
        ]);
        if (nextTasksRes && activeContextRef.current.agentId === startAgentId) {
          setTasks(nextTasksRes.tasks);
        }
      }
      return result.reply;
    } catch (e) {
      const err = e as Error & {
        code?: string;
        data?: {
          allowance?: Allowance;
          starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
        };
      };
      const stillOnSession =
        activeContextRef.current.agentId === startAgentId && activeContextRef.current.sessionId === target;
      if (err.code === "managed_credits_required" || err.code === "managed_request_already_used") {
        managedAttempt.current = null;
      }
      if (err.code === "managed_request_already_used" && target && stillOnSession) {
        const history = await liteApi<{ messages: Message[] }>("GET", `/agents/${startAgentId}/sessions/${target}`).catch(() => null);
        if (history && activeContextRef.current.sessionId === target) setMessages(history.messages);
      } else if (stillOnSession) {
        setMessages((list) => list.filter((m) => m.id !== pendingId));
        if (!draftRef.current) setDraft(content);
        if (!overrideAttachments && attachmentsToSend.length > 0 && pendingAttachmentsRef.current.length === 0) {
          setPendingAttachments(attachmentsToSend);
        }
      }
      if (err.data?.allowance) setAllowance(err.data.allowance);
      if (err.data?.starterAllowance) handleBilling({ starterAllowance: err.data.starterAllowance });
      if (stillOnSession) setChatError(err.message);
      return null;
    } finally {
      setSending(false);
    }
  };

  const voiceCall = useVoiceCallController({
    canSend,
    onSendVoiceMessage: (spoken) => sendText(spoken, []),
    onOpenChange: (isOpen) => {
      voiceOpenRef.current = isOpen;
    },
  });

  const hasStartingCloudComputer = Boolean(
    agent?.compute?.targets?.some(
      (t) =>
        t.kind === "cloud_computer" &&
        !t.online &&
        (t.status === "provisioning" || t.status === "starting"),
    ),
  );
  usePolling(
    async () => {
      await refreshAgent().catch(() => {});
    },
    {
      intervalMs: 4000,
      enabled: Boolean(agentId && hasStartingCloudComputer),
      immediate: false,
      pauseWhenHidden: true,
    },
  );

  const anyModalOrDrawerOpen =
    deleteModalOpen ||
    computeModalOpen ||
    limitModalOpen ||
    Boolean(lightboxImage) ||
    voiceCall.open ||
    drawerTab !== null;
  useHideMobileBottomNavWhileOpen(anyModalOrDrawerOpen);

  const edgeOpenRailSwipe = useSwipeGesture({
    enabled: isRailOverlayMode && railCollapsed && !anyModalOrDrawerOpen,
    direction: "right",
    edgeMaxX: 44,
    minDistance: 52,
    onTrigger: () => setRailCollapsed(false),
  });
  const closeRailSwipe = useSwipeGesture({
    enabled: isRailOverlayMode && !railCollapsed,
    direction: "left",
    minDistance: 52,
    onTrigger: () => setRailCollapsed(true),
  });

  const runMeta = useMemo(() => computeMessageRunMeta(messages, sending), [messages, sending]);

  const visibleSessions = useMemo(() => {
    if (!agent) return [];
    const keptBlankId =
      agent.sessions.find((s) => s.title === "New chat" && s.id === sessionId)?.id ??
      agent.sessions.find((s) => s.title === "New chat")?.id;
    return agent.sessions.filter((s) => s.title !== "New chat" || s.id === keptBlankId);
  }, [agent, sessionId]);

  if (loadError) {
    return (
      <div className={styles.root}>
        <div className={styles.centerState}>
          <div className={styles.errorCard}>
            <p>{loadError}</p>
            <button type="button" className={styles.secondaryPill} onClick={() => void load()}>
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!me) {
    return (
      <div className={styles.root}>
        <div className={styles.centerState}>
          <ThinkingOrb state="breathing" size={32} label="Loading personal agent" />
        </div>
      </div>
    );
  }

  if (!agent || creating) {
    return (
      <LiteAgentOnboarding
        canCancel={Boolean(agent)}
        onCancel={() => setCreating(false)}
        onCreated={(created, accent) => {
          saveAgentVisualPrefs(created.id, { accent, instantReplies: false });
          localNewSessionsRef.current.clear();
          composerEpochRef.current += 1;
          const firstSessionId = created.sessions[0]?.id ?? null;
          activeContextRef.current = { agentId: created.id, sessionId: firstSessionId };
          setPrefs({ accent, instantReplies: false });
          setMessages([]);
          setDraft("");
          setPendingAttachments([]);
          setTasks([]);
          setSchedules([]);
          setWatches([]);
          setAgent(created);
          setSessionId(firstSessionId);
          setSessionFetchTick((t) => t + 1);
          setCreating(false);
          void liteApi<Me>("GET", "/me")
            .then((data) => {
              setMe(data);
              setAllowance(data.allowance);
            })
            .catch(() => {});
          void liteApi<{ agent: Agent }>("GET", `/agents/${created.id}`)
            .then(({ agent: enriched }) => syncAgentSummary(enriched))
            .catch(() => {});
          void loadSchedules(created.id);
          void loadWatches(created.id);
        }}
      />
    );
  }

  const accentSpec = resolveBubbleAccent(prefs.accent);
  const activeTasks = tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_approval");
  const activeWatchesCount = watches.filter((w) => w.enabled).length;
  const enabledSchedulesCount = schedules.filter((s) => s.enabled).length + activeWatchesCount;
  const connectedChannels = [
    agent.channels?.telegramConnected && "Telegram",
    agent.channels?.whatsappConnected && "WhatsApp",
    agent.channels?.discordConnected && "Discord",
    agent.channels?.webhookConnected && "Webhook",
  ].filter(Boolean) as string[];
  const allTargets = agent.compute?.targets ?? [];
  const onlineTargets = allTargets.filter((t) => t.online);
  const hasAnyComputer = allTargets.length > 0;
  const atAgentLimit = me.agents.length >= me.limits.maxAgents;

  const defaultWatchChannel: ScheduleChannel = agent.channels?.telegramConnected
    ? "telegram"
    : agent.channels?.whatsappConnected
      ? "whatsapp"
      : agent.channels?.discordConnected
        ? "discord"
        : "web";

  const handleAcceptSuggestedWatch = async (
    action: Extract<MessageAction, { type: "suggest_watch" }>,
    key: string,
  ) => {
    if (!agent || acceptingWatchRef.current) return;
    acceptingWatchRef.current = true;
    const targetAgentId = agent.id;
    const targetSessionId = sessionId;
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
        channel: defaultWatchChannel,
        ...(targetSessionId ? { originSessionId: targetSessionId } : {}),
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
  };

  const openDrawer = (tab: DrawerTab, options?: { keepHighlight?: boolean }) => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    if (!options?.keepHighlight) setHighlightAppSlug(null);
    setDrawerTab(tab);
  };

  const toggleDrawer = (tab: DrawerTab) => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    setHighlightAppSlug(null);
    setDrawerTab((cur) => (cur === tab ? null : tab));
  };

  const openComputeModal = () => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    setSandboxStatus(null);
    setComputeModalOpen(true);
  };

  const startCreating = () => {
    if (dictationSessionRef.current) stopDictation(true);
    voiceCall.endCall();
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    setDrawerTab(null);
    setHighlightAppSlug(null);
    collapseMobileRail();
    if (atAgentLimit) {
      setLimitModalOpen(true);
      return;
    }
    setCreating(true);
  };

  const agentInitial = avatarInitial(agent.name, "A");

  return (
    <div
      className={styles.root}
      style={
        {
          "--lite-bubble-bg": accentSpec.bg,
          "--lite-bubble-ink": accentSpec.ink,
        } as CSSProperties
      }
    >
      {!railCollapsed && (
        <button
          type="button"
          className={styles.railScrim}
          aria-label="Close sidebar"
          onClick={toggleRail}
          onTouchStart={closeRailSwipe.onTouchStart}
          onTouchMove={closeRailSwipe.onTouchMove}
          onTouchEnd={closeRailSwipe.onTouchEnd}
          onTouchCancel={closeRailSwipe.onTouchCancel}
        />
      )}

      <LiteAgentRail
        me={me}
        agent={agent}
        agentInitial={agentInitial}
        railCollapsed={railCollapsed}
        sending={sending}
        sessionId={sessionId}
        visibleSessions={visibleSessions}
        deletingSessionId={deletingSessionId}
        enabledSchedulesCount={enabledSchedulesCount}
        composioHasKey={composioKey.hasKey}
        composioAppsCount={composioConnectedApps.apps.size}
        connectedChannels={connectedChannels}
        onlineTargetsCount={onlineTargets.length}
        hasAnyComputer={hasAnyComputer}
        onSelectAgent={(id) => void selectAgent(id)}
        onStartCreating={startCreating}
        onNewChat={() => void newChat()}
        onSelectSession={(nextId) => {
          if (nextId !== sessionId) {
            if (dictationSessionRef.current) stopDictation(true);
            if (sessionId) localNewSessionsRef.current.delete(sessionId);
            setMessages([]);
            setChatError(null);
            setSessionId(nextId);
          }
          collapseMobileRail();
        }}
        onDeleteSession={(id) => void deleteChatSession(id)}
        onOpenDrawer={openDrawer}
        onToggleDrawer={toggleDrawer}
        onOpenComputeModal={openComputeModal}
        onTouchStart={closeRailSwipe.onTouchStart}
        onTouchMove={closeRailSwipe.onTouchMove}
        onTouchEnd={closeRailSwipe.onTouchEnd}
        onTouchCancel={closeRailSwipe.onTouchCancel}
      />

      <section
        className={styles.conversation}
        onTouchStart={edgeOpenRailSwipe.onTouchStart}
        onTouchMove={edgeOpenRailSwipe.onTouchMove}
        onTouchEnd={edgeOpenRailSwipe.onTouchEnd}
        onTouchCancel={edgeOpenRailSwipe.onTouchCancel}
      >
        <header className={styles.header}>
          <div className={styles.headerSide}>
            <button
              type="button"
              className={styles.glassCircleBtn}
              aria-label={railCollapsed ? "Open sidebar" : "Collapse sidebar"}
              aria-expanded={!railCollapsed}
              aria-controls="lite-agent-rail"
              onClick={toggleRail}
            >
              <PanelLeft size={17} />
            </button>
          </div>

          <div className={styles.headerIdentity}>
            <button
              type="button"
              className={styles.headerAvatarButton}
              aria-label={`Customize ${agent.name}`}
              onClick={() => openDrawer("agent")}
            >
              <span className={styles.headerAvatar} aria-hidden="true">
                {agent.avatarUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={agent.avatarUrl} alt="" className={styles.avatarImg} />
                ) : (
                  agentInitial
                )}
                <span className={styles.onlineDot} />
              </span>
            </button>
            <h1 className={styles.headerNamePill}>
              <button
                type="button"
                className={styles.headerNameTrigger}
                onClick={() => openDrawer("agent")}
              >
                {agent.name}
              </button>
            </h1>
          </div>

          <div className={`${styles.headerSide} ${styles.headerSideEnd}`}>
            <button
              type="button"
              className={styles.glassCircleBtn}
              aria-label="Start voice call"
              data-active={voiceCall.open ? "true" : "false"}
              onClick={() => {
                if (dictationSessionRef.current) stopDictation(true);
                setHeaderMenuOpen(false);
                setPlusMenuOpen(false);
                voiceEndCallRef.current = voiceCall.endCall;
                voiceCall.startCall();
              }}
            >
              <Phone size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.glassCircleBtn}
              aria-label="Settings"
              aria-expanded={drawerTab !== null}
              data-active={drawerTab !== null ? "true" : "false"}
              onClick={() => toggleDrawer("agent")}
            >
              <SlidersHorizontal size={16} />
              {activeTasks.length > 0 && <span className={styles.badgeDot} aria-hidden="true" />}
            </button>
            <button
              ref={headerMenuBtnRef}
              type="button"
              className={styles.glassCircleBtn}
              aria-label="More options"
              aria-expanded={headerMenuOpen}
              aria-controls="lite-agent-header-menu"
              onClick={() => {
                setPlusMenuOpen(false);
                setHeaderMenuOpen((open) => !open);
              }}
            >
              <MoreHorizontal size={18} />
            </button>
          </div>
        </header>

        {headerMenuOpen && (
          <nav
            ref={headerMenuRef}
            id="lite-agent-header-menu"
            className={styles.headerMenu}
            aria-label="Personal agent options"
          >
            <button type="button" className={styles.menuItem} onClick={() => openDrawer("checkins")}>
              <span className={styles.menuItemLeft}>
                <Bell size={15} />
                <span>Daily check-ins</span>
              </span>
              <span className={styles.menuItemMeta}>{enabledSchedulesCount}</span>
            </button>
            <button type="button" className={styles.menuItem} onClick={() => openDrawer("apps")}>
              <span className={styles.menuItemLeft}>
                <Layers size={15} />
                <span>Apps (Composio)</span>
              </span>
              {composioKey.hasKey && (
                <span className={styles.menuItemMeta}>
                  {composioConnectedApps.apps.size > 0 ? composioConnectedApps.apps.size : "Linked"}
                </span>
              )}
            </button>
            <button type="button" className={styles.menuItem} onClick={() => openDrawer("channels")}>
              <span className={styles.menuItemLeft}>
                <Send size={15} />
                <span>Channels &amp; computers</span>
              </span>
              {connectedChannels.length > 0 && (
                <span className={styles.menuItemMeta}>{connectedChannels.length}</span>
              )}
            </button>
            <button type="button" className={styles.menuItem} onClick={() => openDrawer("agent")}>
              <span className={styles.menuItemLeft}>
                <Brain size={15} />
                <span>Memory &amp; bubbles</span>
              </span>
            </button>
            <button type="button" className={styles.menuItem} onClick={() => openDrawer("credits")}>
              <span className={styles.menuItemLeft}>
                <KeyRound size={15} />
                <span>Credits &amp; own key</span>
              </span>
            </button>
            <div className={styles.menuDivider} />
            <button type="button" className={styles.menuItem} onClick={openComputeModal}>
              <span className={styles.menuItemLeft}>
                <Cpu size={15} />
                <span>{hasAnyComputer ? "Computers & sandboxes" : "Give it a computer"}</span>
              </span>
            </button>
            <button type="button" className={styles.menuItem} onClick={startCreating}>
              <span className={styles.menuItemLeft}>
                <Plus size={15} />
                <span>New personal agent</span>
              </span>
              <span className={styles.menuItemMeta}>
                {me.agents.length}/{me.limits.maxAgents}
              </span>
            </button>
          </nav>
        )}

        <div className={styles.transcriptStage}>
          <div
            ref={setTranscriptNode}
            className={styles.transcript}
            aria-live="polite"
            onScroll={handleTranscriptScroll}
            onWheel={handleUserScrollIntent}
            onTouchStart={handleUserScrollIntent}
          >
            <div ref={setThreadNode} className={styles.thread}>
            {messages.length === 0 && !sending && (
              <div className={styles.emptyThread}>
                <div className={styles.emptyAvatar} aria-hidden="true">
                  {agent.avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={agent.avatarUrl} alt="" className={styles.avatarImg} />
                  ) : (
                    agentInitial
                  )}
                </div>
                <h2 className={styles.emptyHeading}>Hey, I&apos;m {agent.name}</h2>
                <p className={styles.emptyCopy}>
                  Tell me what you do and what&apos;s eating your time right now. I&apos;ll help you knock out a quick win or set up a daily check-in.
                </p>
                {!explicitInference && (
                  <div className={styles.starterRow}>
                    {STARTER_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className={styles.starterPill}
                        onClick={() => void sendText(prompt, [])}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                )}
                {!explicitInference &&
                  !firstWinDismissed &&
                  (connectedChannels.length === 0 || !composioKey.hasKey) && (
                    <FirstWinCard
                      agentName={agent.name}
                      connectedChannels={connectedChannels}
                      composioHasKey={composioKey.hasKey}
                      connectedAppsCount={composioConnectedApps.apps.size}
                      onDismiss={() => setFirstWinDismissed(true)}
                      onOpenChannels={() => openDrawer("channels")}
                      onOpenApps={() => {
                        setHighlightAppSlug(null);
                        openDrawer("apps");
                      }}
                    />
                  )}
              </div>
            )}

            {messages.map((msg, idx) => {
              const meta = runMeta[idx];
              return (
                <Fragment key={msg.id}>
                  {meta?.stamp && (
                    <div className={styles.stamp}>
                      <time dateTime={msg.createdAt}>
                        <b>{meta.stamp.day}</b> {meta.stamp.time}
                      </time>
                    </div>
                  )}
                  <BubbleGroup
                    message={msg}
                    agentName={agent.name}
                    followsSameRole={meta?.followsSameRole ?? false}
                    followedBySameRole={meta?.followedBySameRole ?? false}
                    showSender={meta?.showSender ?? false}
                    instantReplies={prefs.instantReplies}
                    isLatestAssistant={idx === messages.length - 1 && msg.role === "assistant"}
                    sending={sending}
                    composioHasKey={composioKey.hasKey}
                    connectedAppSlugs={composioConnectedApps.apps}
                    launchingAppSlug={composioConnect.launching}
                    connectedChannels={{
                      telegram: Boolean(agent.channels?.telegramConnected),
                      whatsapp: Boolean(agent.channels?.whatsappConnected),
                      discord: Boolean(agent.channels?.discordConnected),
                    }}
                    onQuickReply={(text) => void sendText(text, [])}
                    onConnectApp={(slug, label) => {
                      if (!composioKey.hasKey) {
                        setHighlightAppSlug(label || slug);
                        openDrawer("apps", { keepHighlight: true });
                        return;
                      }
                      void composioConnect.launch(slug).then((res) => {
                        if (!res.ok) {
                          setChatError(res.message || `Couldn't start ${label} connection.`);
                        }
                      });
                    }}
                    onConnectChannel={(ch) => {
                      openDrawer(ch === "push" ? "checkins" : "channels");
                    }}
                    activeWatches={watches}
                    watchLimits={watchLimits}
                    defaultWatchChannel={defaultWatchChannel}
                    creatingWatchKey={creatingWatchKey}
                    watchActionError={watchActionError}
                    dismissedWatchKeys={dismissedWatchKeys}
                    onAcceptWatch={(action, key) => void handleAcceptSuggestedWatch(action, key)}
                    onDismissWatch={(key) => {
                      setDismissedWatchKeys((prev) => {
                        const next = new Set(prev);
                        next.add(key);
                        return next;
                      });
                    }}
                    onManageWatches={() => openDrawer("checkins")}
                    onBubbleRevealed={scrollToEndIfPinned}
                    onOpenImage={setLightboxImage}
                  />
                </Fragment>
              );
            })}

              {sending && <TypingBubble agentName={agent.name} />}
            </div>
          </div>

          {showJumpToBottom && (
            <button
              type="button"
              className={styles.jumpBottomBtn}
              aria-label="Jump to latest messages"
              onClick={() => scrollToEnd({ force: true })}
            >
              <ChevronDown size={18} aria-hidden="true" />
            </button>
          )}
        </div>

        <div
          className={`${styles.composerDock} ${draggingFiles ? styles.composerDockDrag : ""}`}
          onDragOver={(e) => {
            if (canAttach && Array.from(e.dataTransfer.types).includes("Files")) {
              e.preventDefault();
              if (!draggingFiles) setDraggingFiles(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDraggingFiles(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDraggingFiles(false);
            if (canAttach && e.dataTransfer.files?.length) {
              void addFilesToComposer(e.dataTransfer.files);
            }
          }}
        >
          {!explicitInference && !me.modelsConfigured && !agent.usesOwnKey && agent.modelProvider !== "codex" && (
            <div className={styles.noticeBanner}>
              Cloud replies aren&apos;t switched on here yet. Add your own model key in Settings to start chatting.
            </div>
          )}

          <ActiveTasksBanner
            tasks={activeTasks}
            busyTaskId={busyTaskId}
            onActOnTask={(taskId, action) => void actOnTask(taskId, action)}
          />

          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            className={styles.hiddenFileInput}
            onChange={(e) => {
              if (e.target.files) void addFilesToComposer(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.md,.markdown,.json,.csv,.tsv,.xml,.yaml,.yml,.sql,.sh,.js,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.html,.css,.log"
            multiple
            className={styles.hiddenFileInput}
            onChange={(e) => {
              if (e.target.files) void addFilesToComposer(e.target.files);
              e.target.value = "";
            }}
          />

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendText(draft);
            }}
            style={{ display: "grid", gap: 6 }}
          >
            {chatError && <p className={styles.composerError} role="alert">{chatError}</p>}

            <PendingAttachmentsStrip
              attachments={pendingAttachments}
              onRemove={(idx) => setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))}
            />

            {explicitInference && (
              <label className={styles.explicitModeRow}>
                Inference for this chat
                <select
                  className={styles.select}
                  value={inference}
                  disabled={sending}
                  onChange={(e) => {
                    setInference(e.target.value === "managed" ? "managed" : e.target.value === "byok" ? "byok" : "");
                  }}
                >
                  <option value="">Choose an inference mode</option>
                  <option value="byok" disabled={!agent.usesOwnKey}>My own model key</option>
                  <option value="managed">Hivra credits (Preview)</option>
                </select>
              </label>
            )}

            <div className={styles.composerRow}>
              <div className={styles.plusWrap}>
                <button
                  ref={plusBtnRef}
                  type="button"
                  className={styles.plusBtn}
                  aria-label="Attach or quick actions"
                  aria-haspopup="menu"
                  aria-expanded={plusMenuOpen}
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    setPlusMenuOpen((open) => !open);
                  }}
                >
                  <Plus size={18} />
                </button>
                {plusMenuOpen && (
                  <div ref={plusMenuRef} className={styles.plusMenu} role="menu" aria-label="Attach and quick actions">
                    {canAttach && (
                      <>
                        <div className={styles.menuSection}>Attach</div>
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.menuItem}
                          onClick={() => {
                            setPlusMenuOpen(false);
                            imageInputRef.current?.click();
                          }}
                        >
                          <span className={styles.menuItemLeft}>
                            <ImagePlus size={15} />
                            <span>Add photos or images</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.menuItem}
                          onClick={() => {
                            setPlusMenuOpen(false);
                            fileInputRef.current?.click();
                          }}
                        >
                          <span className={styles.menuItemLeft}>
                            <Paperclip size={15} />
                            <span>Attach files</span>
                          </span>
                        </button>
                        <div className={styles.menuDivider} />
                      </>
                    )}
                    <div className={styles.menuSection}>Shortcuts</div>
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("checkins")}>
                      <span className={styles.menuItemLeft}>
                        <Clock size={15} />
                        <span>Daily check-ins</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      onClick={() => {
                        setHighlightAppSlug(null);
                        openDrawer("apps");
                      }}
                    >
                      <span className={styles.menuItemLeft}>
                        <Layers size={15} />
                        <span>Apps (Composio)</span>
                      </span>
                    </button>
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("channels")}>
                      <span className={styles.menuItemLeft}>
                        <Send size={15} />
                        <span>Channels &amp; computers</span>
                      </span>
                    </button>
                    {!hasAnyComputer && (
                      <button type="button" role="menuitem" className={styles.menuItem} onClick={openComputeModal}>
                        <span className={styles.menuItemLeft}>
                          <Cpu size={15} />
                          <span>Give it a computer</span>
                        </span>
                      </button>
                    )}
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("agent")}>
                      <span className={styles.menuItemLeft}>
                        <Palette size={15} />
                        <span>Name and bubbles</span>
                      </span>
                    </button>
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("credits")}>
                      <span className={styles.menuItemLeft}>
                        <KeyRound size={15} />
                        <span>Credits &amp; model key</span>
                      </span>
                    </button>
                  </div>
                )}
              </div>

              <div className={styles.composerPill}>
                <textarea
                  ref={textareaRef}
                  aria-label={`Message ${agent.name}`}
                  className={styles.composerInput}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onPaste={(e) => {
                    if (!canAttach) return;
                    let files = Array.from(e.clipboardData?.files ?? []);
                    if (files.length === 0 && e.clipboardData?.items) {
                      files = Array.from(e.clipboardData.items)
                        .filter((item) => item.kind === "file")
                        .map((item) => item.getAsFile())
                        .filter((f): f is File => f !== null);
                    }
                    if (files.length > 0) {
                      e.preventDefault();
                      void addFilesToComposer(files);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      void sendText(draft);
                    }
                  }}
                  maxLength={managed ? 1000 : 8000}
                  rows={1}
                  enterKeyHint="send"
                  placeholder={`Message ${agent.name}...`}
                />
                <button
                  type="button"
                  aria-label={dictating ? "Stop voice dictation" : "Dictate message"}
                  aria-pressed={dictating}
                  className={styles.micBtn}
                  data-recording={dictating ? "true" : "false"}
                  onClick={toggleDictation}
                >
                  {dictating ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
                </button>
                <button
                  type="submit"
                  aria-label="Send"
                  className={styles.sendBtn}
                  data-ready={composerReady ? "true" : "false"}
                  disabled={!composerReady}
                >
                  <ArrowUp size={17} />
                </button>
              </div>
            </div>

            <div className={styles.composerFoot}>
              {explicitInference ? (
                <span>
                  {inference === "managed" ? "One reply on Hivra credits. No tools or memory." : ""}
                </span>
              ) : (
                <button type="button" className={styles.footTrigger} onClick={() => openDrawer("credits")}>
                  <AllowanceLine allowance={allowance} ownKey={agent.usesOwnKey} modelProvider={agent.modelProvider} preferredModel={agent.preferredModel} entitlement={me.entitlement} />
                </button>
              )}

              {(onlineTargets.length > 0 || connectedChannels.length > 0) && (
                <div className={styles.footRight}>
                  <button
                    type="button"
                    className={styles.footTrigger}
                    onClick={() => (onlineTargets.length > 0 ? openComputeModal() : openDrawer("channels"))}
                  >
                    <span className={styles.statusDot} aria-hidden="true" />
                    <span>
                      {onlineTargets.length > 0
                        ? `${onlineTargets.length} ${onlineTargets.length === 1 ? "computer" : "computers"} ready`
                        : connectedChannels.join(", ")}
                    </span>
                  </button>
                </div>
              )}
            </div>
          </form>
        </div>
      </section>

      {drawerTab && (
        <button
          type="button"
          className={styles.detailsScrim}
          aria-label="Close settings"
          onClick={() => setDrawerTab(null)}
        />
      )}

      {drawerTab && (
        <LiteAgentSettingsDrawer
          key={`drawer-${agent.id}`}
          agent={agent}
          entitlement={me.entitlement}
          schedules={schedules}
          scheduleUsage={scheduleUsage}
          watches={watches}
          watchLimits={watchLimits}
          currentSessionId={sessionId}
          tab={drawerTab}
          onTabChange={setDrawerTab}
          prefs={prefs}
          onPrefsChange={updatePrefs}
          onChange={syncAgentSummary}
          onRefreshAgent={refreshAgent}
          onSchedulesChanged={() => loadSchedules(agent.id)}
          onWatchesChanged={async (reloadThread?: boolean) => {
            const currentAgentId = agent.id;
            const currentSess = activeContextRef.current.sessionId;
            await loadWatches(currentAgentId);
            if (reloadThread && currentSess) {
              localNewSessionsRef.current.delete(currentSess);
              const refreshed = await liteApi<{ messages: Message[] }>(
                "GET",
                `/agents/${currentAgentId}/sessions/${currentSess}`,
              ).catch(() => null);
              if (
                refreshed &&
                mountedRef.current &&
                activeContextRef.current.agentId === currentAgentId &&
                activeContextRef.current.sessionId === currentSess
              ) {
                setMessages((prev) => mergePolledMessages(prev, refreshed.messages));
              }
            }
          }}
          onOpenComputeModal={openComputeModal}
          highlightAppSlug={highlightAppSlug}
          onAppsChanged={() => {
            composioKey.refresh();
            composioConnectedApps.refresh();
          }}
          onSpinSandbox={handleSpinSandbox}
          spinningSandbox={spinningSandbox}
          onStartCloudComputer={handleStartCloudComputer}
          startingComputerIds={startingComputerIds}
          onRequestDelete={() => {
            setDeleteError(null);
            setDeleteModalOpen(true);
          }}
          onClose={() => {
            setHighlightAppSlug(null);
            setDrawerTab(null);
          }}
        />
      )}

      {deleteModalOpen && (
        <DeleteAgentModal
          key={`delete-${agent.id}`}
          open={deleteModalOpen}
          agentName={agent.name}
          busy={deletingAgent}
          error={deleteError}
          onCancel={() => setDeleteModalOpen(false)}
          onConfirm={confirmDeleteAgent}
        />
      )}

      {computeModalOpen && (
        <ComputeSetupModal
          open={computeModalOpen}
          agent={agent}
          spinningSandbox={spinningSandbox}
          sandboxStatus={sandboxStatus}
          onSpinSandbox={handleSpinSandbox}
          onStartCloudComputer={handleStartCloudComputer}
          onClose={() => setComputeModalOpen(false)}
        />
      )}

      {limitModalOpen && (
        <AgentLimitModal
          open={limitModalOpen}
          currentCount={me.agents.length}
          maxAgents={me.limits.maxAgents}
          tier={me.entitlement?.tier}
          onClose={() => setLimitModalOpen(false)}
        />
      )}

      {lightboxImage && <ImageLightboxModal image={lightboxImage} onClose={() => setLightboxImage(null)} />}

      <LiteAgentVoiceCallModal
        controller={voiceCall}
        agentName={agent.name}
        agentAvatarUrl={agent.avatarUrl}
      />
    </div>
  );
}
