"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowUp,
  Bell,
  Brain,
  Check,
  Clock,
  Cpu,
  FileText,
  ImagePlus,
  KeyRound,
  Layers,
  MessageSquare,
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
  X,
} from "lucide-react";

import { useWindowEvent } from "@/hooks/primitives/useDomEvent";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import {
  useComposioConnect,
  useComposioConnectedApps,
  useComposioKey,
} from "@/lib/composio/use-composio-connect";
import { splitIntoBubbles } from "@/lib/lite-agents/bubbles";
import {
  attachmentPayloadSize,
  formatBytes,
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
import { formatFriendlyModelLabel } from "./LiteAgentModelCard";
import { LiteAgentSettingsDrawer } from "./LiteAgentSettingsDrawer";
import { LiteAgentVoiceCallModal, useVoiceCallController } from "./LiteAgentVoiceCallModal";
import { LiteBubbleMarkdown } from "./LiteBubbleMarkdown";
import {
  isSpeechRecognitionSupported,
  startSpeechRecognition,
  type SpeechSession,
} from "./voice";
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
  type EnsureSandboxResponse,
  type EntitlementSummary,
  type Me,
  type Message,
  type MessageAttachment,
  type ScheduleItem,
} from "./types";
import styles from "./LiteAgentApp.module.css";

function numericMessageId(id: number | string): number | null {
  if (typeof id === "number" && Number.isFinite(id)) return id;
  if (typeof id === "string" && /^\d+$/.test(id)) return Number(id);
  return null;
}

function mergePolledMessages(prev: Message[], serverList: Message[]): Message[] {
  const prevServerIds = new Set<number>();
  let maxPrevServerId = 0;
  for (const m of prev) {
    const nid = numericMessageId(m.id);
    if (nid !== null) {
      prevServerIds.add(nid);
      if (nid > maxPrevServerId) maxPrevServerId = nid;
    }
  }

  let maxIncomingServerId = 0;
  for (const m of serverList) {
    const nid = numericMessageId(m.id);
    if (nid !== null && nid > maxIncomingServerId) maxIncomingServerId = nid;
  }

  if (maxPrevServerId > maxIncomingServerId) {
    return prev;
  }

  const merged = serverList.map((m) => {
    const nid = numericMessageId(m.id);
    const isFreshAssistant =
      m.role === "assistant" && nid !== null && nid > maxPrevServerId && !prevServerIds.has(nid);
    return isFreshAssistant ? { ...m, animate: true } : m;
  });

  const newServerUsers = serverList.filter((m) => {
    const nid = numericMessageId(m.id);
    return m.role === "user" && nid !== null && nid > maxPrevServerId;
  });

  const pendingLocal = prev.filter((m) => {
    if (!String(m.id).startsWith("pending-")) return false;
    const alreadyPersisted = newServerUsers.some(
      (srv) =>
        srv.content.trim() === m.content.trim() &&
        (srv.attachments?.length ?? 0) === (m.attachments?.length ?? 0),
    );
    return !alreadyPersisted;
  });

  return pendingLocal.length > 0 ? [...merged, ...pendingLocal] : merged;
}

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

function InlineAppLogo({ slug, label }: { slug: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className={styles.inlineActionLogoFallback} aria-hidden="true">
        {(label.trim()[0] || slug[0] || "A").toUpperCase()}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`https://logos.composio.dev/api/${encodeURIComponent(slug)}`}
      alt=""
      className={styles.inlineActionLogoImg}
      onError={() => setFailed(true)}
    />
  );
}

function BubbleGroup({
  message,
  agentName,
  followsSameRole,
  followedBySameRole,
  showSender,
  instantReplies,
  isLatestAssistant,
  sending,
  composioHasKey,
  connectedAppSlugs,
  launchingAppSlug,
  connectedChannels,
  onQuickReply,
  onConnectApp,
  onConnectChannel,
  onBubbleRevealed,
  onOpenImage,
}: {
  message: Message;
  agentName: string;
  followsSameRole: boolean;
  followedBySameRole: boolean;
  showSender: boolean;
  instantReplies: boolean;
  isLatestAssistant?: boolean;
  sending?: boolean;
  composioHasKey?: boolean;
  connectedAppSlugs?: ReadonlySet<string>;
  launchingAppSlug?: string | null;
  connectedChannels?: { telegram: boolean; whatsapp: boolean; discord: boolean };
  onQuickReply?: (text: string) => void;
  onConnectApp?: (slug: string, label: string) => void;
  onConnectChannel?: (channel: "telegram" | "whatsapp" | "discord" | "push") => void;
  onBubbleRevealed?: () => void;
  onOpenImage?: (img: { name: string; dataUrl: string }) => void;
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
  const attachments = message.role === "user" ? message.attachments ?? [] : [];

  return (
    <div className={styles.turn} data-role={message.role} data-tight={followsSameRole ? "true" : "false"}>
      {showSender && <small className={styles.sender}>{agentName}</small>}
      {shown.map((bubble, idx) => {
        const isLastShown = idx === shown.length - 1;
        const showTail = isLastShown && !stillTyping && !followedBySameRole;
        const wide = message.role === "assistant" && isStructuredBubble(bubble);
        const showAttachments = idx === 0 && attachments.length > 0;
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
              {showAttachments && (
                <div className={styles.bubbleAttachments}>
                  {attachments.map((att, attIdx) =>
                    att.kind === "image" ? (
                      <button
                        key={`${att.name}-${attIdx}`}
                        type="button"
                        className={styles.bubbleImgBtn}
                        onClick={() => onOpenImage?.({ name: att.name, dataUrl: att.dataUrl })}
                        aria-label={`View ${att.name}`}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={att.dataUrl} alt={att.name} className={styles.bubbleImgThumb} />
                      </button>
                    ) : (
                      <span key={`${att.name}-${attIdx}`} className={styles.bubbleFileChip}>
                        <FileText size={13} aria-hidden="true" />
                        <span className={styles.bubbleFileName}>{att.name}</span>
                        {att.sizeBytes ? (
                          <span className={styles.bubbleFileSize}>{formatBytes(att.sizeBytes)}</span>
                        ) : null}
                      </span>
                    ),
                  )}
                </div>
              )}
              {message.role === "assistant" ? (
                <LiteBubbleMarkdown text={bubble} />
              ) : bubble.trim() ? (
                <span className={styles.bubbleUserText}>{bubble}</span>
              ) : null}
            </div>
          </article>
        );
      })}
      {stillTyping && <TypingBubble agentName={agentName} />}
      {!stillTyping && message.role === "assistant" && message.actions && message.actions.length > 0 && (
        <div className={styles.inlineActionsWrap}>
          {message.actions.map((action, actionIdx) => {
            if (action.type === "quick_replies") {
              return (
                <div
                  key={`qr-${actionIdx}`}
                  className={styles.quickReplyStack}
                  role="group"
                  aria-label="Quick reply options"
                >
                  {action.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className={styles.quickReplyBtn}
                      disabled={Boolean(sending) || !isLatestAssistant}
                      onClick={() => onQuickReply?.(opt)}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              );
            }
            if (action.type === "connect_app") {
              const isConnected =
                connectedAppSlugs?.has(action.slug) ||
                (composioHasKey && action.status === "connected");
              const isLaunching = launchingAppSlug === action.slug;
              const statusLabel = isConnected
                ? "Connected"
                : !composioHasKey
                  ? "Link Composio to connect"
                  : "Not connected";
              return (
                <div key={`app-${action.slug}-${actionIdx}`} className={styles.inlineActionCard}>
                  <div className={styles.inlineActionHead}>
                    <span className={styles.inlineActionLogo}>
                      <InlineAppLogo slug={action.slug} label={action.label} />
                    </span>
                    <div className={styles.inlineActionMeta}>
                      <strong>{action.label}</strong>
                      <span className={isConnected ? styles.inlineActionConnected : styles.inlineActionSub}>
                        {statusLabel}
                      </span>
                    </div>
                  </div>
                  {action.reason && <p className={styles.inlineActionReason}>{action.reason}</p>}
                  <button
                    type="button"
                    className={isConnected ? styles.inlineActionBtnDone : styles.inlineActionBtn}
                    disabled={isLaunching}
                    onClick={() => onConnectApp?.(action.slug, action.label)}
                  >
                    {isConnected ? (
                      <>
                        <Check size={13} aria-hidden="true" /> Connected
                      </>
                    ) : isLaunching ? (
                      "Opening…"
                    ) : (
                      "Connect"
                    )}
                  </button>
                </div>
              );
            }
            const chConnected =
              (action.channel === "telegram" && connectedChannels?.telegram) ||
              (action.channel === "whatsapp" && connectedChannels?.whatsapp) ||
              (action.channel === "discord" && connectedChannels?.discord);
            return (
              <div key={`ch-${action.channel}-${actionIdx}`} className={styles.inlineActionCard}>
                <div className={styles.inlineActionHead}>
                  <span className={styles.inlineActionLogo} aria-hidden="true">
                    <Send size={15} />
                  </span>
                  <div className={styles.inlineActionMeta}>
                    <strong>{action.label}</strong>
                    <span className={chConnected ? styles.inlineActionConnected : styles.inlineActionSub}>
                      {chConnected ? "Connected" : "Not connected"}
                    </span>
                  </div>
                </div>
                {action.reason && <p className={styles.inlineActionReason}>{action.reason}</p>}
                <button
                  type="button"
                  className={chConnected ? styles.inlineActionBtnDone : styles.inlineActionBtn}
                  onClick={() => onConnectChannel?.(action.channel)}
                >
                  {chConnected ? "Manage channel" : `Set up ${action.label}`}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AllowanceLine({
  allowance,
  ownKey,
  modelProvider,
  preferredModel,
  entitlement,
}: {
  allowance: Allowance | null;
  ownKey: boolean;
  modelProvider?: "managed" | "codex";
  preferredModel?: string | null;
  entitlement?: EntitlementSummary;
}) {
  if (ownKey) return <span>Using your own model key</span>;
  if (modelProvider === "codex") {
    return <span>ChatGPT · {formatFriendlyModelLabel(preferredModel || "gpt-6.2-sol")}</span>;
  }
  const explicitFrontier =
    Boolean(preferredModel) &&
    preferredModel !== "auto" &&
    preferredModel !== "deepseek-v4-1-flash";
  if (entitlement) {
    if (explicitFrontier) {
      const modelLabel = formatFriendlyModelLabel(preferredModel);
      if (entitlement.managedVeniceAvailableMicroUsd > 0) {
        return (
          <span>
            {modelLabel} · Hivra credits ready ({formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)})
          </span>
        );
      }
      return <span>{modelLabel} needs Hivra credits. Add credits in Billing or switch to Auto.</span>;
    }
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
  const mountedRef = useRef(true);
  const activeContextRef = useRef<{ agentId: string | null; sessionId: string | null }>({ agentId: null, sessionId: null });
  const composerEpochRef = useRef(0);
  const draftRef = useRef("");
  const pendingAttachmentsRef = useRef<MessageAttachment[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const headerMenuRef = useRef<HTMLElement>(null);
  const headerMenuBtnRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);

  const agentId = agent?.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  const scrollToEnd = useCallback(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, []);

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
      setChatError(null);
      setSandboxStatus(null);
      try {
        const { agent: full } = await liteApi<{ agent: Agent }>("GET", `/agents/${id}`);
        if (seq !== selectSeqRef.current) return;
        const switchedAgent = activeContextRef.current.agentId !== full.id;
        if (switchedAgent) {
          localNewSessionsRef.current.clear();
          composerEpochRef.current += 1;
          setMessages([]);
          setDraft("");
          setPendingAttachments([]);
          setInference("");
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
        if (!cancelled) setMessages(list);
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
  }, [agentId, sessionId, sessionFetchTick]);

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
      if (deleteModalOpen || computeModalOpen || limitModalOpen || lightboxImage) return;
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

  const handleStartCloudComputer = useCallback(
    async (computerId: string, computerName: string) => {
      setSandboxStatus({ tone: "info", text: `Starting ${computerName}…` });
      try {
        const res = await fetch(`/api/hivra/agents/${encodeURIComponent(computerId)}/action`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start" }),
          cache: "no-store",
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        if (!res.ok) {
          setSandboxStatus({
            tone: "error",
            text: data.error || data.message || `Could not start ${computerName}.`,
          });
          return;
        }
        setSandboxStatus({
          tone: "ok",
          text: `${computerName} is starting up — it usually takes 20–40 seconds to come online.`,
        });
        await refreshAgent().catch(() => {});
      } catch (e) {
        setSandboxStatus({
          tone: "error",
          text: (e as Error).message || `Could not reach Hivra to start ${computerName}.`,
        });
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
    const timer = window.setInterval(() => {
      void liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${agentId}/tasks`)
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
        .catch(() => {});
    }, 1500);
    return () => {
      pollStopped = true;
      window.clearInterval(timer);
    };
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
        const nextTasksRes = await liteApi<{ tasks: BackgroundTask[] }>("GET", `/agents/${startAgentId}/tasks`).catch(() => null);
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
        }}
      />
    );
  }

  const accentSpec = resolveBubbleAccent(prefs.accent);
  const activeTasks = tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_approval");
  const enabledSchedulesCount = schedules.filter((s) => s.enabled).length;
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

  const openComputeModal = () => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    collapseMobileRail();
    setSandboxStatus(null);
    setComputeModalOpen(true);
  };

  const startCreating = () => {
    setHeaderMenuOpen(false);
    setPlusMenuOpen(false);
    setDrawerTab(null);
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
            {agent.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={agent.avatarUrl} alt="" className={styles.avatarImg} />
            ) : (
              agentInitial
            )}
          </span>
          <span className={styles.agentEntryMeta}>
            <strong>{agent.name}</strong>
            <small>Personal agent</small>
          </span>
        </button>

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
            <span className={styles.railRowMeta} aria-hidden="true">
              {me.agents.length}/{me.limits.maxAgents}
            </span>
          </button>
        </div>

        <div className={styles.sessionList}>
          <span className={styles.railSectionLabel}>Chats</span>
          <button type="button" className={styles.railRowBtn} disabled={sending} onClick={() => void newChat()}>
            <span className={styles.railRowLeft}>
              <Plus size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>New chat</span>
            </span>
          </button>
          {visibleSessions.map((session) => (
            <div key={session.id} className={styles.sessionItemRow}>
              <button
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
              {visibleSessions.length > 1 && (
                <button
                  type="button"
                  className={styles.sessionDeleteBtn}
                  aria-label={`Delete chat ${session.title}`}
                  title="Delete chat"
                  disabled={sending || deletingSessionId === session.id}
                  onClick={() => void deleteChatSession(session.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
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
          <button type="button" className={styles.railRowBtn} onClick={() => toggleDrawer("apps")}>
            <span className={styles.railRowLeft}>
              <Layers size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Apps</span>
            </span>
            <span className={styles.railRowMeta} aria-hidden="true">
              {composioKey.hasKey
                ? composioConnectedApps.apps.size > 0
                  ? `${composioConnectedApps.apps.size}`
                  : "On"
                : ""}
            </span>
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
          {!hasAnyComputer && (
            <button type="button" className={styles.railRowBtn} onClick={openComputeModal}>
              <span className={styles.railRowLeft}>
                <Cpu size={14} aria-hidden="true" />
                <span className={styles.railRowTitle}>Give it a computer</span>
              </span>
            </button>
          )}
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
                voiceCall.startCall();
              }}
            >
              <Phone size={15} />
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

        <div className={styles.transcript} aria-live="polite">
          <div className={styles.thread}>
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
                    <div className={styles.firstWinCard}>
                      <div className={styles.firstWinHead}>
                        <span>Unlock {agent.name} in 2 quick steps</span>
                        <button
                          type="button"
                          className={styles.firstWinDismiss}
                          aria-label="Dismiss setup steps"
                          onClick={() => setFirstWinDismissed(true)}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </div>
                      <div className={styles.firstWinGrid}>
                        <button
                          type="button"
                          className={styles.firstWinStep}
                          data-done={connectedChannels.length > 0 ? "true" : "false"}
                          onClick={() => openDrawer("channels")}
                        >
                          <span className={styles.firstWinStepNum}>
                            {connectedChannels.length > 0 ? <Check size={11} aria-hidden="true" /> : "1"}
                          </span>
                          <span className={styles.firstWinStepCopy}>
                            <strong>{connectedChannels.length > 0 ? "Messaging connected" : "Link Telegram"}</strong>
                            <span>
                              {connectedChannels.length > 0
                                ? connectedChannels.join(", ")
                                : "Text & get nudges on your phone"}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.firstWinStep}
                          data-done={composioKey.hasKey ? "true" : "false"}
                          onClick={() => {
                            setHighlightAppSlug(null);
                            openDrawer("apps");
                          }}
                        >
                          <span className={styles.firstWinStepNum}>
                            {composioKey.hasKey ? <Check size={11} aria-hidden="true" /> : "2"}
                          </span>
                          <span className={styles.firstWinStepCopy}>
                            <strong>{composioKey.hasKey ? "Apps connected" : "Connect your apps"}</strong>
                            <span>
                              {composioKey.hasKey
                                ? composioConnectedApps.apps.size > 0
                                  ? `${composioConnectedApps.apps.size} active via Composio`
                                  : "Add Gmail, Calendar, PostHog…"
                                : "Bring your own Composio (1,400+ apps)"}
                            </span>
                          </span>
                        </button>
                      </div>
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
                        openDrawer("apps");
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
                    onBubbleRevealed={scrollToEnd}
                    onOpenImage={setLightboxImage}
                  />
                </Fragment>
              );
            })}

            {sending && <TypingBubble agentName={agent.name} />}
            <div ref={endRef} />
          </div>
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
                            ? t.progressText
                              ? `${t.progressText} · keep chatting`
                              : "Worker running in the background · keep chatting"
                            : "Worker starting · keep chatting"}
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

            {pendingAttachments.length > 0 && (
              <div className={styles.pendingStrip} aria-label="Attached files">
                {pendingAttachments.map((att, idx) => (
                  <div key={`${att.name}-${idx}`} className={styles.pendingChip}>
                    {att.kind === "image" ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={att.dataUrl} alt={att.name} className={styles.pendingThumb} />
                    ) : (
                      <FileText size={14} aria-hidden="true" />
                    )}
                    <span className={styles.pendingName}>{att.name}</span>
                    {att.sizeBytes ? (
                      <span className={styles.pendingSize}>{formatBytes(att.sizeBytes)}</span>
                    ) : null}
                    <button
                      type="button"
                      className={styles.pendingRemoveBtn}
                      aria-label={`Remove ${att.name}`}
                      onClick={() => setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}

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
                  {dictating ? <MicOff size={16} /> : <Mic size={16} />}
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
          tab={drawerTab}
          onTabChange={setDrawerTab}
          prefs={prefs}
          onPrefsChange={updatePrefs}
          onChange={syncAgentSummary}
          onRefreshAgent={refreshAgent}
          onSchedulesChanged={() => loadSchedules(agent.id)}
          onOpenComputeModal={openComputeModal}
          highlightAppSlug={highlightAppSlug}
          onAppsChanged={() => {
            composioKey.refresh();
            composioConnectedApps.refresh();
          }}
          onSpinSandbox={handleSpinSandbox}
          spinningSandbox={spinningSandbox}
          onRequestDelete={() => {
            setDeleteError(null);
            setDeleteModalOpen(true);
          }}
          onClose={() => setDrawerTab(null)}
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
