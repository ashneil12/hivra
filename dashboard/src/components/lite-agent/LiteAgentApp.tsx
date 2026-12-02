"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowUp,
  Bell,
  Brain,
  Check,
  Clock,
  Cpu,
  KeyRound,
  MessageSquare,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Plus,
  Send,
  SlidersHorizontal,
} from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { splitIntoBubbles } from "@/lib/lite-agents/bubbles";
import { LiteAgentOnboarding } from "./LiteAgentOnboarding";
import { LiteAgentSettingsDrawer } from "./LiteAgentSettingsDrawer";
import { LiteBubbleMarkdown } from "./LiteBubbleMarkdown";
import {
  avatarInitial,
  computeMessageRunMeta,
  isStructuredBubble,
  loadAgentVisualPrefs,
  loadRailPreference,
  resolveBubbleAccent,
  saveAgentVisualPrefs,
  saveRailPreference,
  type LiteAgentVisualPrefs,
} from "./bubble-theme";
import {
  STARTER_PROMPTS,
  formatUsdFromMicro,
  liteApi,
  type Agent,
  type Allowance,
  type BackgroundTask,
  type DrawerTab,
  type EntitlementSummary,
  type Me,
  type Message,
  type ScheduleItem,
} from "./types";
import styles from "./LiteAgentApp.module.css";

function TypingBubble({ agentName }: { agentName: string }) {
  return (
    <div className={styles.typingWrap}>
      <div className={styles.typing} role="status" aria-label={`${agentName} is typing`}>
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}

function BubbleGroup({
  message,
  agentName,
  followsSameRole,
  followedBySameRole,
  showSender,
  instantReplies,
  onBubbleRevealed,
}: {
  message: Message;
  agentName: string;
  followsSameRole: boolean;
  followedBySameRole: boolean;
  showSender: boolean;
  instantReplies: boolean;
  onBubbleRevealed?: () => void;
}) {
  const allBubbles = useMemo(
    () =>
      message.role === "assistant"
        ? message.bubbles && message.bubbles.length > 0
          ? message.bubbles
          : splitIntoBubbles(message.content)
        : [message.content],
    [message.role, message.bubbles, message.content],
  );

  const shouldStagger = Boolean(
    !instantReplies &&
      message.animate &&
      message.role === "assistant" &&
      allBubbles.length > 1 &&
      !allBubbles.some((b) => isStructuredBubble(b)),
  );

  const [visibleCount, setVisibleCount] = useState(shouldStagger ? 1 : allBubbles.length);

  useEffect(() => {
    if (!shouldStagger || visibleCount >= allBubbles.length) return;
    const nextText = allBubbles[visibleCount] ?? "";
    const delay = Math.min(520, Math.max(240, nextText.length * 5));
    const timer = window.setTimeout(() => {
      setVisibleCount((c) => Math.min(allBubbles.length, c + 1));
      onBubbleRevealed?.();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [shouldStagger, visibleCount, allBubbles, onBubbleRevealed]);

  const effectiveCount = shouldStagger ? Math.min(visibleCount, allBubbles.length) : allBubbles.length;
  const shown = allBubbles.slice(0, effectiveCount);
  const stillTyping = effectiveCount < allBubbles.length;

  return (
    <div className={styles.turn} data-role={message.role} data-tight={followsSameRole ? "true" : "false"}>
      {showSender && <small className={styles.sender}>{agentName}</small>}
      {shown.map((bubble, idx) => {
        const isLastShown = idx === shown.length - 1;
        const showTail = isLastShown && !stillTyping && !followedBySameRole;
        const wide = message.role === "assistant" && isStructuredBubble(bubble);
        return (
          <article
            key={`${message.id}-${idx}`}
            className={styles.bubble}
            data-role={message.role}
            data-tail={showTail ? "true" : "false"}
            data-wide={wide ? "true" : "false"}
            data-enter={message.animate ? "true" : "false"}
          >
            <div className={styles.bubbleContent}>
              {message.role === "assistant" ? (
                <LiteBubbleMarkdown text={bubble} />
              ) : (
                <span className={styles.bubbleUserText}>{bubble}</span>
              )}
            </div>
          </article>
        );
      })}
      {stillTyping && <TypingBubble agentName={agentName} />}
    </div>
  );
}

function AllowanceLine({
  allowance,
  ownKey,
  entitlement,
}: {
  allowance: Allowance | null;
  ownKey: boolean;
  entitlement?: EntitlementSummary;
}) {
  if (ownKey) return <span>Using your own model key</span>;
  if (entitlement) {
    const starter = entitlement.starterAllowance;
    const starterDailyReady =
      starter.remainingDailyMicroUsd === undefined || starter.remainingDailyMicroUsd > 0;
    if (starter.remainingMicroUsd > 0 && starterDailyReady) {
      if (starter.claimed && starter.remainingMicroUsd < 1_000_000) {
        return <span>Starter credits included ({formatUsdFromMicro(starter.remainingMicroUsd)} left)</span>;
      }
      return <span>Starter credits included</span>;
    }
    if (entitlement.managedVeniceAvailableMicroUsd > 0) {
      return <span>Hivra credits ready ({formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)})</span>;
    }
    if (starter.claimed && starter.remainingMicroUsd > 0 && starter.remainingDailyMicroUsd === 0) {
      return <span>Starter pace limit reached for today. Resets tomorrow, or add credits in Billing.</span>;
    }
    return <span>No Hivra credits left. Add credits in Billing or use your own key.</span>;
  }
  if (!allowance) return null;
  const left = Math.max(allowance.limit - allowance.used, 0);
  return <span>{left} starter replies left today</span>;
}

export function LiteAgentApp({ explicitInference = false }: { explicitInference?: boolean }) {
  const [me, setMe] = useState<Me | null>(null);
  const [agent, setAgent] = useState<Agent | null>(null);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [scheduleUsage, setScheduleUsage] = useState({ usedToday: 0, dailyLimit: 3 });
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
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

  const managedAttempt = useRef<{ id: string; sessionId: string; content: string } | null>(null);
  const localNewSessionsRef = useRef<Set<string>>(new Set());
  const selectSeqRef = useRef(0);
  const activeContextRef = useRef<{ agentId: string | null; sessionId: string | null }>({ agentId: null, sessionId: null });
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const headerMenuRef = useRef<HTMLElement>(null);
  const headerMenuBtnRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);

  const agentId = agent?.id ?? null;

  useEffect(() => {
    activeContextRef.current = { agentId, sessionId };
  }, [agentId, sessionId]);

  const scrollToEnd = useCallback(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, []);

  const loadSchedules = useCallback(async (id: string) => {
    try {
      const data = await liteApi<{ schedules: ScheduleItem[]; usedToday: number; dailyLimit: number }>("GET", `/agents/${id}/schedules`);
      setSchedules(data.schedules);
      setScheduleUsage({ usedToday: data.usedToday, dailyLimit: data.dailyLimit });
    } catch {
      setSchedules([]);
    }
  }, []);

  const selectAgent = useCallback(
    async (id: string) => {
      const seq = ++selectSeqRef.current;
      localNewSessionsRef.current.clear();
      setMessages([]);
      setDraft("");
      setInference("");
      setChatError(null);
      try {
        const { agent: full } = await liteApi<{ agent: Agent }>("GET", `/agents/${id}`);
        if (seq !== selectSeqRef.current) return;
        setAgent(full);
        setSessionId(full.sessions[0]?.id ?? null);
        setPrefs(loadAgentVisualPrefs(full.id));
        setCreating(false);
        const [taskResult] = await Promise.all([
          liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${id}/tasks`).catch(() => ({ tasks: [] as BackgroundTask[] })),
          loadSchedules(id),
        ]);
        if (seq !== selectSeqRef.current) return;
        setTasks(taskResult.tasks);
      } catch (e) {
        if (seq !== selectSeqRef.current) return;
        setChatError((e as Error).message);
      }
    },
    [loadSchedules],
  );

  const load = useCallback(
    async (preferredAgentId?: string) => {
      setLoadError(null);
      try {
        const data = await liteApi<Me>("GET", "/me");
        setMe(data);
        setAllowance(data.allowance);
        const target = (preferredAgentId && data.agents.find((a) => a.id === preferredAgentId)) || data.agents[0];
        if (target) {
          await selectAgent(target.id);
        } else {
          setAgent(null);
          setSessionId(null);
          setMessages([]);
          setTasks([]);
          setSchedules([]);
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
      return;
    }
    if (localNewSessionsRef.current.has(sessionId)) {
      return;
    }
    let cancelled = false;
    liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${sessionId}`)
      .then(({ messages: list }) => !cancelled && setMessages(list))
      .catch((e) => !cancelled && setChatError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [agentId, sessionId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, sending]);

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
      if (headerMenuOpen || plusMenuOpen) {
        setHeaderMenuOpen(false);
        setPlusMenuOpen(false);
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
  }, [headerMenuOpen, plusMenuOpen, drawerTab, railCollapsed]);

  const refreshAgent = useCallback(async () => {
    if (!agentId) return;
    const { agent: next } = await liteApi<{ agent: Agent }>("GET", `/agents/${agentId}`);
    setAgent(next);
  }, [agentId]);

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
          if (updated && (updated.status === "completed" || updated.status === "failed") && currentSession) {
            localNewSessionsRef.current.delete(currentSession);
            void liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${currentSession}`)
              .then(({ messages: msgs }) => {
                if (activeContextRef.current.sessionId === currentSession) setMessages(msgs);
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
    let cancelled = false;
    const runningIds = new Set(runningTaskKey.split(","));
    const timer = window.setInterval(() => {
      void liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${agentId}/tasks`)
        .then(({ tasks: next }) => {
          if (cancelled || activeContextRef.current.agentId !== agentId) return;
          setTasks(next);
          const finished = next.some(
            (t) => runningIds.has(t.id) && (t.status === "completed" || t.status === "failed"),
          );
          const currentSession = activeContextRef.current.sessionId;
          if (finished && currentSession) {
            localNewSessionsRef.current.delete(currentSession);
            void liteApi<{ messages: Message[] }>("GET", `/agents/${agentId}/sessions/${currentSession}`)
              .then(({ messages: list }) => {
                if (!cancelled && activeContextRef.current.sessionId === currentSession) setMessages(list);
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [agentId, runningTaskKey]);

  const newChat = async () => {
    if (!agentId) return;
    setChatError(null);
    setPlusMenuOpen(false);
    collapseMobileRail();
    try {
      const { session } = await liteApi<{ session: { id: string } }>("POST", `/agents/${agentId}/sessions`, {});
      localNewSessionsRef.current.add(session.id);
      setSessionId(session.id);
      setMessages([]);
      await refreshAgent();
      textareaRef.current?.focus();
    } catch (e) {
      setChatError((e as Error).message);
    }
  };

  const managed = explicitInference && inference === "managed";
  const canSend = Boolean(
    agent && (!explicitInference || (managed ? draft.trim().length <= 1000 : inference === "byok" && agent.usesOwnKey)),
  );
  const composerReady = Boolean(draft.trim() && canSend && !sending);

  const sendText = async (rawContent: string) => {
    if (!agent) return;
    const content = rawContent.trim();
    if (!content || sending || !canSend) return;
    const startAgentId = agent.id;
    setChatError(null);
    setSending(true);
    let target = sessionId;
    const pendingId = `pending-${Date.now()}`;
    try {
      if (!target) {
        const { session } = await liteApi<{ session: { id: string } }>("POST", `/agents/${startAgentId}/sessions`, {});
        target = session.id;
        localNewSessionsRef.current.add(target);
        activeContextRef.current = { agentId: startAgentId, sessionId: target };
        setSessionId(target);
      }
      const nowIso = new Date().toISOString();
      setMessages((list) => [...list, { id: pendingId, role: "user", content, createdAt: nowIso }]);
      setDraft("");
      const path = managed ? "managed-messages" : explicitInference ? "own-key-messages" : "messages";
      if (managed && (managedAttempt.current?.sessionId !== target || managedAttempt.current?.content !== content)) {
        managedAttempt.current = { id: crypto.randomUUID(), sessionId: target, content };
      }
      const result = await liteApi<{
        reply: Message;
        allowance: Allowance | null;
        billing?: {
          starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
          managedVeniceAvailableMicroUsd?: number;
        };
      }>(
        "POST",
        `/agents/${startAgentId}/sessions/${target}/${path}`,
        managed ? { content, requestId: managedAttempt.current?.id } : { content },
      );
      if (managed) managedAttempt.current = null;
      if (result.allowance) setAllowance(result.allowance);
      if (result.billing) handleBilling(result.billing);
      const stillOnSession =
        activeContextRef.current.agentId === startAgentId && activeContextRef.current.sessionId === target;
      if (stillOnSession) {
        setMessages((list) => [
          ...list.map((m) => (m.id === pendingId ? { ...m, id: `sent-${Date.now()}` } : m)),
          { ...result.reply, animate: true },
        ]);
      }
      if (activeContextRef.current.agentId === startAgentId) {
        await refreshAgent();
        const nextTasksRes = await liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${startAgentId}/tasks`).catch(() => null);
        if (nextTasksRes && activeContextRef.current.agentId === startAgentId) {
          setTasks(nextTasksRes.tasks);
        }
      }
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
        setDraft(content);
      }
      if (err.data?.allowance) setAllowance(err.data.allowance);
      if (err.data?.starterAllowance) handleBilling({ starterAllowance: err.data.starterAllowance });
      if (stillOnSession) setChatError(err.message);
    } finally {
      setSending(false);
    }
  };

  const runMeta = useMemo(() => computeMessageRunMeta(messages, sending), [messages, sending]);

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
          setPrefs({ accent, instantReplies: false });
          setAgent(created);
          setSessionId(created.sessions[0]?.id ?? null);
          setCreating(false);
          void load(created.id);
        }}
      />
    );
  }

  const accentSpec = resolveBubbleAccent(prefs.accent);
  const brainActive = agent.sharedMemoryBackend === "gbrain" || agent.sharedMemoryBackend === "hivra_pg";
  const activeTasks = tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_approval");
  const enabledSchedulesCount = schedules.filter((s) => s.enabled).length;
  const connectedChannels = [
    agent.channels?.telegramConnected && "Telegram",
    agent.channels?.whatsappConnected && "WhatsApp",
    agent.channels?.discordConnected && "Discord",
    agent.channels?.webhookConnected && "Webhook",
  ].filter(Boolean) as string[];
  const onlineTargets = agent.compute?.targets?.filter((t) => t.online) ?? [];
  const launchHref = `/dashboard/launch?fromLite=${encodeURIComponent(agent.id)}`;

  const openDrawer = (tab: DrawerTab) => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    setDrawerTab(tab);
  };

  const toggleDrawer = (tab: DrawerTab) => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    setDrawerTab((cur) => (cur === tab ? null : tab));
  };

  const startCreating = () => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    setDrawerTab(null);
    collapseMobileRail();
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
        />
      )}

      <aside
        id="lite-agent-rail"
        className={styles.rail}
        data-collapsed={railCollapsed ? "true" : "false"}
        aria-hidden={railCollapsed || undefined}
        aria-label="Personal agent navigation"
      >
        <button
          type="button"
          className={styles.agentEntry}
          aria-current="page"
          onClick={() => openDrawer("agent")}
        >
          <span className={styles.agentEntryAvatar} aria-hidden="true">
            {agentInitial}
          </span>
          <span className={styles.agentEntryMeta}>
            <strong>{agent.name}</strong>
            <small>Personal agent</small>
          </span>
        </button>

        {(me.agents.length > 1 || me.agents.length < me.limits.maxAgents) && (
          <div className={styles.agentSwitcherRow}>
            {me.agents.length > 1 && (
              <select
                aria-label="Switch personal agent"
                className={styles.agentSelect}
                value={agent.id}
                disabled={sending}
                onChange={(e) => void selectAgent(e.target.value)}
              >
                {me.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}
            {me.agents.length < me.limits.maxAgents && (
              <button
                type="button"
                className={styles.railRowBtn}
                style={{ width: me.agents.length > 1 ? "auto" : "100%" }}
                onClick={startCreating}
              >
                <span className={styles.railRowLeft}>
                  <Plus size={14} aria-hidden="true" />
                  <span>New agent</span>
                </span>
              </button>
            )}
          </div>
        )}

        <div className={styles.sessionList}>
          <span className={styles.railSectionLabel}>Chats</span>
          <button type="button" className={styles.railRowBtn} disabled={sending} onClick={() => void newChat()}>
            <span className={styles.railRowLeft}>
              <Plus size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>New chat</span>
            </span>
          </button>
          {agent.sessions.map((session) => (
            <button
              key={session.id}
              type="button"
              className={styles.railRowBtn}
              disabled={sending}
              data-active={session.id === sessionId ? "true" : "false"}
              onClick={() => {
                if (session.id !== sessionId) {
                  if (sessionId) localNewSessionsRef.current.delete(sessionId);
                  setMessages([]);
                  setChatError(null);
                  setSessionId(session.id);
                }
                collapseMobileRail();
              }}
            >
              <span className={styles.railRowLeft}>
                <MessageSquare size={13} aria-hidden="true" />
                <span className={styles.railRowTitle}>{session.title}</span>
              </span>
            </button>
          ))}
        </div>

        <div className={styles.railFooter}>
          <button type="button" className={styles.railRowBtn} onClick={() => toggleDrawer("checkins")}>
            <span className={styles.railRowLeft}>
              <Clock size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Check-ins</span>
            </span>
            <span className={styles.railRowMeta} aria-hidden="true">{enabledSchedulesCount}</span>
          </button>
          <button type="button" className={styles.railRowBtn} onClick={() => toggleDrawer("channels")}>
            <span className={styles.railRowLeft}>
              <Send size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Connect</span>
            </span>
            <span className={styles.railRowMeta} aria-hidden="true">
              {connectedChannels.length > 0
                ? connectedChannels[0]
                : onlineTargets.length > 0
                  ? `${onlineTargets.length} ready`
                  : ""}
            </span>
          </button>
          <button type="button" className={styles.railRowBtn} onClick={() => openDrawer("agent")}>
            <span className={styles.railRowLeft}>
              <Palette size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Name and bubbles</span>
            </span>
          </button>
          <Link href={launchHref} className={styles.railRowBtn}>
            <span className={styles.railRowLeft}>
              <Cpu size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Give it a computer</span>
            </span>
          </Link>
        </div>
      </aside>

      <section className={styles.conversation}>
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
                {agentInitial}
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
            <div className={styles.headerSubRow}>
              <span className={styles.headerReadyText}>Always ready</span>
              <span aria-hidden="true" className={styles.headerDot}>·</span>
              <button
                type="button"
                className={styles.headerMemoryTrigger}
                data-active={brainActive ? "true" : "false"}
                onClick={() => toggleDrawer("agent")}
              >
                <Brain size={11} aria-hidden="true" />
                <span>
                  {agent.sharedMemoryBackend === "gbrain"
                    ? "GBrain on"
                    : agent.sharedMemoryBackend === "hivra_pg"
                      ? "Shared memory on"
                      : "Shared memory: Off"}
                </span>
              </button>
            </div>
          </div>

          <div className={`${styles.headerSide} ${styles.headerSideEnd}`}>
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
            <Link href={launchHref} className={styles.menuItem} onClick={() => setHeaderMenuOpen(false)}>
              <span className={styles.menuItemLeft}>
                <Cpu size={15} />
                <span>Give it a computer</span>
              </span>
            </Link>
            {me.agents.length < me.limits.maxAgents && (
              <button
                type="button"
                className={styles.menuItem}
                onClick={startCreating}
              >
                <span className={styles.menuItemLeft}>
                  <Plus size={15} />
                  <span>New personal agent</span>
                </span>
              </button>
            )}
          </nav>
        )}

        <div className={styles.transcript} aria-live="polite">
          <div className={styles.thread}>
            {messages.length === 0 && !sending && (
              <div className={styles.emptyThread}>
                <div className={styles.emptyAvatar} aria-hidden="true">
                  {agentInitial}
                </div>
                <h2 className={styles.emptyHeading}>Hey, I&apos;m {agent.name}</h2>
                <p className={styles.emptyCopy}>
                  Tell me what you&apos;re working on, or tap one below to get moving.
                </p>
                {!explicitInference && (
                  <div className={styles.starterRow}>
                    {STARTER_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className={styles.starterPill}
                        onClick={() => void sendText(prompt)}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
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
                    onBubbleRevealed={scrollToEnd}
                  />
                </Fragment>
              );
            })}

            {sending && <TypingBubble agentName={agent.name} />}
            <div ref={endRef} />
          </div>
        </div>

        <div className={styles.composerDock}>
          {!explicitInference && !me.modelsConfigured && !agent.usesOwnKey && (
            <div className={styles.noticeBanner}>
              Cloud replies aren&apos;t switched on here yet. Add your own model key in Settings to start chatting.
            </div>
          )}

          {activeTasks.length > 0 && (
            <div className={styles.decisionStack}>
              {activeTasks.map((t) => (
                <div key={t.id} className={styles.taskCard}>
                  <div className={styles.taskCardMain}>
                    <span className={styles.taskCardIcon} aria-hidden="true">
                      {t.status === "awaiting_approval" ? (
                        <Cpu size={16} />
                      ) : (
                        <ThinkingOrb state="working" size={18} />
                      )}
                    </span>
                    <div className={styles.taskCardCopy}>
                      <strong>{t.title}</strong>
                      <small>
                        {t.status === "awaiting_approval"
                          ? t.approvalSummary || "Waiting for your approval"
                          : t.status === "running"
                            ? "Running in the background"
                            : "Queued"}
                      </small>
                    </div>
                  </div>
                  <div className={styles.taskCardActions}>
                    {t.status === "awaiting_approval" ? (
                      <>
                        <button type="button" className={styles.taskApproveBtn} disabled={busyTaskId === t.id} onClick={() => void actOnTask(t.id, "approve")}>
                          <Check size={13} /> Approve
                        </button>
                        <button type="button" className={styles.taskNeutralBtn} disabled={busyTaskId === t.id} onClick={() => void actOnTask(t.id, "deny")}>
                          Deny
                        </button>
                      </>
                    ) : (
                      <button type="button" className={styles.taskNeutralBtn} disabled={busyTaskId === t.id} onClick={() => void actOnTask(t.id, "cancel")}>
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendText(draft);
            }}
            style={{ display: "grid", gap: 6 }}
          >
            {chatError && <p className={styles.composerError} role="alert">{chatError}</p>}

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
                  aria-label="Quick actions"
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
                  <div ref={plusMenuRef} className={styles.plusMenu} role="menu" aria-label="Quick actions">
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => void newChat()}>
                      <span className={styles.menuItemLeft}>
                        <MessageSquare size={15} />
                        <span>New chat</span>
                      </span>
                    </button>
                    <div className={styles.menuDivider} />
                    <div className={styles.menuSection}>Connect &amp; automate</div>
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("channels")}>
                      <span className={styles.menuItemLeft}>
                        <Send size={15} />
                        <span>Channels &amp; computers</span>
                      </span>
                    </button>
                    <button type="button" role="menuitem" className={styles.menuItem} onClick={() => openDrawer("checkins")}>
                      <span className={styles.menuItemLeft}>
                        <Clock size={15} />
                        <span>Daily check-ins</span>
                      </span>
                    </button>
                    <Link href={launchHref} role="menuitem" className={styles.menuItem} onClick={() => setPlusMenuOpen(false)}>
                      <span className={styles.menuItemLeft}>
                        <Cpu size={15} />
                        <span>Give it a computer</span>
                      </span>
                    </Link>
                    <div className={styles.menuDivider} />
                    <div className={styles.menuSection}>{agent.name}</div>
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
                  className={styles.composerInput}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      void sendText(draft);
                    }
                  }}
                  maxLength={managed ? 1000 : 8000}
                  rows={1}
                  placeholder={`Message ${agent.name}...`}
                />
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
                  <AllowanceLine allowance={allowance} ownKey={agent.usesOwnKey} entitlement={me.entitlement} />
                </button>
              )}

              {(onlineTargets.length > 0 || connectedChannels.length > 0) && (
                <div className={styles.footRight}>
                  <button type="button" className={styles.footTrigger} onClick={() => openDrawer("channels")}>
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
          key={agent.id}
          agent={agent}
          entitlement={me.entitlement}
          schedules={schedules}
          scheduleUsage={scheduleUsage}
          tab={drawerTab}
          onTabChange={setDrawerTab}
          prefs={prefs}
          onPrefsChange={updatePrefs}
          onChange={setAgent}
          onSchedulesChanged={() => loadSchedules(agent.id)}
          onDeleted={() => {
            setDrawerTab(null);
            void load();
          }}
          onClose={() => setDrawerTab(null)}
        />
      )}
    </div>
  );
}
