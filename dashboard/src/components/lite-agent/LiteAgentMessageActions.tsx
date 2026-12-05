"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import { Check, Eye, FileText, Send, X } from "lucide-react";

import { useManagedTimeout } from "@/hooks/primitives";
import {
  parseStreamingBubbles,
  selectStreamingDisplayBubbles,
  splitIntoBubbles,
} from "@/lib/lite-agents/bubbles";
import { formatByokProviderLabel, isNamedByokProvider } from "@/lib/lite-agents/byok-presets";
import { formatBytes } from "./attachments";
import { LiteBubbleMarkdown } from "./LiteBubbleMarkdown";
import { isStructuredBubble } from "./bubble-theme";
import { formatFriendlyModelLabel } from "./LiteAgentModelCard";
import {
  formatUsdFromMicro,
  type Allowance,
  type EntitlementSummary,
  type Message,
  type MessageAction,
  type MessageAttachment,
  type ScheduleChannel,
  type WatchItem,
  type WatchLimits,
} from "./types";
import styles from "./LiteAgentApp.module.css";

export { ActiveTasksBanner, type TaskActionKind } from "./LiteAgentActiveTasksBanner";

export function numericMessageId(id: number | string): number | null {
  if (typeof id === "number" && Number.isFinite(id)) return id;
  if (typeof id === "string" && /^\d+$/.test(id)) return Number(id);
  return null;
}

export function mergePolledMessages(prev: Message[], serverList: Message[]): Message[] {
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

export function TypingBubble({ agentName }: { agentName: string }) {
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
    <Image
      src={`https://logos.composio.dev/api/${encodeURIComponent(slug)}`}
      alt=""
      width={22}
      height={22}
      unoptimized
      className={styles.inlineActionLogoImg}
      onError={() => setFailed(true)}
    />
  );
}

export function MessageActionsBlock({
  actions,
  isLatestAssistant,
  sending,
  composioHasKey,
  connectedAppSlugs,
  launchingAppSlug,
  connectedChannels,
  activeWatches,
  watchLimits,
  defaultWatchChannel,
  creatingWatchKey,
  watchActionError,
  dismissedWatchKeys,
  onQuickReply,
  onConnectApp,
  onConnectChannel,
  onAcceptWatch,
  onDismissWatch,
  onManageWatches,
}: {
  actions: MessageAction[];
  isLatestAssistant?: boolean;
  sending?: boolean;
  composioHasKey?: boolean;
  connectedAppSlugs?: ReadonlySet<string>;
  launchingAppSlug?: string | null;
  connectedChannels?: { telegram: boolean; whatsapp: boolean; discord: boolean };
  activeWatches?: WatchItem[];
  watchLimits?: WatchLimits;
  defaultWatchChannel?: ScheduleChannel;
  creatingWatchKey?: string | null;
  watchActionError?: { key: string; message: string } | null;
  dismissedWatchKeys?: ReadonlySet<string>;
  onQuickReply?: (text: string) => void;
  onConnectApp?: (slug: string, label: string) => void;
  onConnectChannel?: (channel: "telegram" | "whatsapp" | "discord" | "push") => void;
  onAcceptWatch?: (action: Extract<MessageAction, { type: "suggest_watch" }>, key: string) => void;
  onDismissWatch?: (key: string) => void;
  onManageWatches?: () => void;
}) {
  return (
    <div className={styles.inlineActionsWrap}>
      {actions.map((action, actionIdx) => {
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
          const normalizedSlug = action.slug.toLowerCase();
          const isConnected =
            connectedAppSlugs?.has(normalizedSlug) ||
            (composioHasKey && action.status === "connected");
          const isLaunching = launchingAppSlug?.toLowerCase() === normalizedSlug;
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
        if (action.type === "suggest_watch") {
          const watchKey = `${action.sourceUrl}|${action.title.toLowerCase()}`;
          if (dismissedWatchKeys?.has(watchKey)) return null;
          const matchingWatch = activeWatches?.find((w) => {
            const sameSource = w.sourceUrl.toLowerCase() === action.sourceUrl.toLowerCase();
            if (!sameSource) return false;
            if (!action.compareUrl) return true;
            return (w.compareUrl ?? "").toLowerCase() === action.compareUrl.toLowerCase();
          });
          const isSaving = creatingWatchKey === watchKey;
          const minInterval = watchLimits?.minIntervalMinutes ?? 1440;
          const effectiveInterval = Math.max(minInterval, action.intervalMinutes ?? 1440);
          const cadenceLabel =
            effectiveInterval >= 1440
              ? "Checks daily · only pings on change"
              : `Checks every ${Math.round(effectiveInterval / 60)}h · only pings on change`;
          const channelLabel =
            defaultWatchChannel === "telegram"
              ? "Telegram"
              : defaultWatchChannel === "whatsapp"
                ? "WhatsApp"
                : defaultWatchChannel === "discord"
                  ? "Discord"
                  : "this chat";
          const sourceSummary = [action.sourceLabel ?? action.sourceUrl, action.compareLabel]
            .filter(Boolean)
            .join(" vs ");
          const cardError = watchActionError?.key === watchKey ? watchActionError.message : null;
          return (
            <div key={`watch-${actionIdx}-${action.title}`} className={styles.inlineActionCard}>
              <div className={styles.inlineActionHead}>
                <span className={styles.inlineActionLogo} aria-hidden="true">
                  <Eye size={15} />
                </span>
                <div className={styles.inlineActionMeta}>
                  <strong>{action.title}</strong>
                  <span
                    className={
                      matchingWatch?.enabled ? styles.inlineActionConnected : styles.inlineActionSub
                    }
                  >
                    {matchingWatch
                      ? matchingWatch.enabled
                        ? "Watching quietly"
                        : "Paused"
                      : cadenceLabel}
                  </span>
                </div>
              </div>
              <p className={styles.inlineActionReason}>{action.reason ?? action.what}</p>
              <p className={styles.inlineActionMetaLine}>
                {sourceSummary} · Pings {channelLabel}
              </p>
              {cardError && (
                <p className={styles.inlineWatchError} role="alert">
                  {cardError}
                </p>
              )}
              <div className={styles.inlineWatchBtnRow}>
                {matchingWatch ? (
                  <button
                    type="button"
                    className={styles.inlineActionBtnDone}
                    onClick={() => onManageWatches?.()}
                  >
                    <Check size={13} aria-hidden="true" />{" "}
                    {matchingWatch.enabled ? "Watching · Manage" : "Paused · Manage"}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.inlineActionBtn}
                      disabled={isSaving}
                      onClick={() => onAcceptWatch?.(action, watchKey)}
                    >
                      {isSaving ? "Setting up…" : "Start watching"}
                    </button>
                    <button
                      type="button"
                      className={styles.inlineActionGhostBtn}
                      disabled={isSaving}
                      onClick={() => onDismissWatch?.(watchKey)}
                    >
                      Not now
                    </button>
                  </>
                )}
              </div>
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
  );
}

export function FirstWinCard({
  agentName,
  connectedChannels,
  composioHasKey,
  connectedAppsCount,
  onDismiss,
  onOpenChannels,
  onOpenApps,
}: {
  agentName: string;
  connectedChannels: string[];
  composioHasKey: boolean;
  connectedAppsCount: number;
  onDismiss: () => void;
  onOpenChannels: () => void;
  onOpenApps: () => void;
}) {
  return (
    <div className={styles.firstWinCard}>
      <div className={styles.firstWinHead}>
        <span>Unlock {agentName} in 2 quick steps</span>
        <button
          type="button"
          className={styles.firstWinDismiss}
          aria-label="Dismiss setup steps"
          onClick={onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.firstWinGrid}>
        <button
          type="button"
          className={styles.firstWinStep}
          data-done={connectedChannels.length > 0 ? "true" : "false"}
          onClick={onOpenChannels}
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
          data-done={composioHasKey ? "true" : "false"}
          onClick={onOpenApps}
        >
          <span className={styles.firstWinStepNum}>
            {composioHasKey ? <Check size={11} aria-hidden="true" /> : "2"}
          </span>
          <span className={styles.firstWinStepCopy}>
            <strong>{composioHasKey ? "Apps connected" : "Connect your apps"}</strong>
            <span>
              {composioHasKey
                ? connectedAppsCount > 0
                  ? `${connectedAppsCount} active via Composio`
                  : "Add Gmail, Calendar, PostHog…"
                : "Bring your own Composio (1,400+ apps)"}
            </span>
          </span>
        </button>
      </div>
    </div>
  );
}

export function AllowanceLine({
  allowance,
  ownKey,
  ownKeyProvider,
  ownKeyModel,
  modelProvider,
  preferredModel,
  entitlement,
}: {
  allowance: Allowance | null;
  ownKey: boolean;
  ownKeyProvider?: string | null;
  ownKeyModel?: string | null;
  modelProvider?: "managed" | "codex";
  preferredModel?: string | null;
  entitlement?: EntitlementSummary;
}) {
  if (ownKey) {
    const modelLabel = formatFriendlyModelLabel(ownKeyModel, { allowAutoDefault: false });
    if (isNamedByokProvider(ownKeyProvider)) {
      const providerLabel = formatByokProviderLabel(ownKeyProvider);
      return (
        <span>
          {modelLabel ? `${providerLabel} · ${modelLabel} (own key)` : `Using your ${providerLabel} key`}
        </span>
      );
    }
    return <span>{modelLabel ? `Own key · ${modelLabel}` : "Using your own API key"}</span>;
  }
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

export function PendingAttachmentsStrip({
  attachments,
  onRemove,
}: {
  attachments: MessageAttachment[];
  onRemove: (index: number) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className={styles.pendingStrip} aria-label="Attached files">
      {attachments.map((att, idx) => (
        <div key={`${att.name}-${idx}`} className={styles.pendingChip}>
          {att.kind === "image" ? (
            <Image
              src={att.dataUrl}
              alt={att.name}
              width={26}
              height={26}
              unoptimized
              className={styles.pendingThumb}
            />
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
            onClick={() => onRemove(idx)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

export function BubbleGroup({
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
  activeWatches,
  watchLimits,
  defaultWatchChannel,
  creatingWatchKey,
  watchActionError,
  dismissedWatchKeys,
  onQuickReply,
  onConnectApp,
  onConnectChannel,
  onAcceptWatch,
  onDismissWatch,
  onManageWatches,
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
  activeWatches?: WatchItem[];
  watchLimits?: WatchLimits;
  defaultWatchChannel?: ScheduleChannel;
  creatingWatchKey?: string | null;
  watchActionError?: { key: string; message: string } | null;
  dismissedWatchKeys?: ReadonlySet<string>;
  onQuickReply?: (text: string) => void;
  onConnectApp?: (slug: string, label: string) => void;
  onConnectChannel?: (channel: "telegram" | "whatsapp" | "discord" | "push") => void;
  onAcceptWatch?: (action: Extract<MessageAction, { type: "suggest_watch" }>, key: string) => void;
  onDismissWatch?: (key: string) => void;
  onManageWatches?: () => void;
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

  const preShownCount =
    typeof message.initialVisibleCount === "number" && message.initialVisibleCount > 0
      ? Math.min(allBubbles.length, message.initialVisibleCount)
      : 0;
  const initialRevealed = preShownCount > 0 ? preShownCount : 1;

  const shouldStagger = Boolean(
    !instantReplies &&
      message.animate &&
      message.role === "assistant" &&
      allBubbles.length > initialRevealed &&
      !allBubbles.some((b) => isStructuredBubble(b)),
  );

  const [visibleCount, setVisibleCount] = useState(shouldStagger ? initialRevealed : allBubbles.length);

  const nextBubbleDelay =
    shouldStagger && visibleCount < allBubbles.length
      ? Math.min(520, Math.max(240, (allBubbles[visibleCount] ?? "").length * 5))
      : null;

  useManagedTimeout(
    () => {
      setVisibleCount((c) => Math.min(allBubbles.length, c + 1));
      onBubbleRevealed?.();
    },
    nextBubbleDelay,
    `${message.id}:${visibleCount}`,
  );

  const effectiveCount = shouldStagger ? Math.min(visibleCount, allBubbles.length) : allBubbles.length;
  const shown = allBubbles.slice(0, effectiveCount);
  const stillTyping = effectiveCount < allBubbles.length;
  const attachments = (message.attachments ?? []).filter((att) => {
    if (att.kind === "image") {
      return /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(att.dataUrl);
    }
    return message.role === "user";
  });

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
            data-enter={message.animate && idx >= preShownCount ? "true" : "false"}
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
                        <Image
                          src={att.dataUrl}
                          alt={att.name}
                          width={180}
                          height={180}
                          unoptimized
                          className={styles.bubbleImgThumb}
                        />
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
        <MessageActionsBlock
          actions={message.actions}
          isLatestAssistant={isLatestAssistant}
          sending={sending}
          composioHasKey={composioHasKey}
          connectedAppSlugs={connectedAppSlugs}
          launchingAppSlug={launchingAppSlug}
          connectedChannels={connectedChannels}
          activeWatches={activeWatches}
          watchLimits={watchLimits}
          defaultWatchChannel={defaultWatchChannel}
          creatingWatchKey={creatingWatchKey}
          watchActionError={watchActionError}
          dismissedWatchKeys={dismissedWatchKeys}
          onQuickReply={onQuickReply}
          onConnectApp={onConnectApp}
          onConnectChannel={onConnectChannel}
          onAcceptWatch={onAcceptWatch}
          onDismissWatch={onDismissWatch}
          onManageWatches={onManageWatches}
        />
      )}
    </div>
  );
}

export function LiveStreamingSection({
  sending,
  streamingRaw,
  instantReplies,
  agentName,
  lastWasAssistant,
}: {
  sending: boolean;
  streamingRaw: string;
  instantReplies: boolean;
  agentName: string;
  lastWasAssistant: boolean;
}) {
  const liveDisplay =
    sending && streamingRaw
      ? selectStreamingDisplayBubbles(parseStreamingBubbles(streamingRaw), { instantReplies })
      : null;

  return (
    <>
      {liveDisplay && liveDisplay.visibleBubbles.length > 0 && (
        <div
          className={styles.turn}
          data-role="assistant"
          data-tight={lastWasAssistant ? "true" : "false"}
          aria-live="off"
          aria-busy="true"
        >
          {!lastWasAssistant && <small className={styles.sender}>{agentName}</small>}
          {liveDisplay.visibleBubbles.map((bubble, idx) => {
            const isLast = idx === liveDisplay.visibleBubbles.length - 1;
            const isActiveStream = isLast && liveDisplay.streamingActiveBubble;
            const wide = isStructuredBubble(bubble);
            const animatePop = !instantReplies && !isActiveStream && !wide;
            return (
              <article
                key={`streaming-${idx}`}
                className={styles.bubble}
                data-role="assistant"
                data-tail={isLast && !liveDisplay.showTypingBelow ? "true" : "false"}
                data-wide={wide ? "true" : "false"}
                data-streaming={isActiveStream ? "true" : "false"}
                data-enter={animatePop ? "true" : "false"}
              >
                <div className={styles.bubbleContent}>
                  <LiteBubbleMarkdown text={bubble} />
                </div>
              </article>
            );
          })}
        </div>
      )}
      {sending && (!liveDisplay || liveDisplay.showTypingBelow) && (
        <TypingBubble agentName={agentName} />
      )}
    </>
  );
}
