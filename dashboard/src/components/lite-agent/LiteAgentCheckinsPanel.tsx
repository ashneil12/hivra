"use client";

import { useId, useRef, useState } from "react";
import { Bell, Check, ExternalLink, Eye, Pause, Play, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";

import type { useWebPushNotifications } from "@/lib/pwa/web-push-client";
import {
  CHECKIN_PRESETS,
  liteApi,
  safeExternalHref,
  type Agent,
  type CheckOutcome,
  type ProactiveMode,
  type ScheduleChannel,
  type ScheduleItem,
  type WatchItem,
  type WatchLimits,
} from "./types";
import styles from "./LiteAgentApp.module.css";

const CHANNEL_LABELS: Record<ScheduleChannel, string> = {
  web: "Web chat",
  push: "App & browser alert",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  webhook: "Webhook",
};

const OUTCOME_LABELS: Record<CheckOutcome, string> = {
  unchanged: "Quiet · no change",
  silent: "Quiet · nothing actionable",
  pinged: "Pinged",
  stopped_mid_check: "Stopped mid-check",
  baseline: "Baseline saved",
  error: "Check failed",
};

const WATCH_INTERVAL_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 60, label: "Every hour" },
  { value: 360, label: "Every 6 hours" },
  { value: 720, label: "Twice a day" },
  { value: 1440, label: "Once a day" },
  { value: 10080, label: "Once a week" },
];

function toSafeIso(timestampMs: number): string | undefined {
  if (!Number.isFinite(timestampMs)) return undefined;
  try {
    return new Date(timestampMs).toISOString();
  } catch {
    return undefined;
  }
}

function formatRelativeTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) return "recently";
  const diffSec = Math.round((timestampMs - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  if (absSec < 45) return "just now";
  const rtf =
    typeof Intl !== "undefined" && typeof Intl.RelativeTimeFormat === "function"
      ? new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" })
      : null;
  if (absSec < 3600) {
    const mins = Math.round(diffSec / 60);
    return rtf ? rtf.format(mins, "minute") : `${Math.abs(mins)}m ago`;
  }
  if (absSec < 86_400) {
    const hrs = Math.round(diffSec / 3600);
    return rtf ? rtf.format(hrs, "hour") : `${Math.abs(hrs)}h ago`;
  }
  const days = Math.round(diffSec / 86_400);
  return rtf ? rtf.format(days, "day") : `${Math.abs(days)}d ago`;
}

function formatCadence(intervalMinutes: number): string {
  if (intervalMinutes >= 10_080) return "Weekly";
  if (intervalMinutes >= 1440) return "Daily";
  if (intervalMinutes >= 60) return `Every ${Math.round(intervalMinutes / 60)}h`;
  return `Every ${intervalMinutes}m`;
}

function outcomeToneClass(outcome: CheckOutcome | null | undefined): string {
  if (outcome === "pinged") return styles.tagOk;
  if (outcome === "error" || outcome === "stopped_mid_check") return styles.tagWarn;
  return styles.tagMuted;
}

export function LiteAgentCheckinsPanel({
  agent,
  schedules,
  scheduleUsage,
  watches,
  watchLimits,
  busy,
  push,
  highlightedScheduleId,
  onRegisterScheduleRef,
  onHighlightSchedule,
  onPatch,
  onRun,
  onCreateSchedule,
  onCreateWatch,
  onSchedulesChanged,
  onWatchesChanged,
  onRefreshAgent,
  onFeedback,
}: {
  agent: Agent;
  schedules: ScheduleItem[];
  scheduleUsage: { usedToday: number; dailyLimit: number };
  watches: WatchItem[];
  watchLimits: WatchLimits;
  busy: boolean;
  push: ReturnType<typeof useWebPushNotifications>;
  highlightedScheduleId: string | null;
  onRegisterScheduleRef: (id: string, el: HTMLLIElement | null) => void;
  onHighlightSchedule: (id: string) => void;
  onPatch: (body: Record<string, unknown>, done: string) => Promise<boolean>;
  onRun: (work: () => Promise<string | void>, fallbackDone: string) => Promise<boolean>;
  onCreateSchedule: (title: string, prompt: string, intervalMinutes: number, channel: ScheduleChannel) => Promise<boolean>;
  onCreateWatch: (input: {
    title: string;
    what: string;
    sourceUrl: string;
    sourceLabel?: string;
    compareUrl?: string;
    compareLabel?: string;
    pingCriteria: string;
    intervalMinutes: number;
    channel: ScheduleChannel;
  }) => Promise<boolean>;
  onSchedulesChanged: () => Promise<void>;
  onWatchesChanged: (reloadThread?: boolean) => Promise<void>;
  onRefreshAgent?: () => Promise<void>;
  onFeedback: (msg: { text: string; isError: boolean }) => void;
}) {
  const formId = useId();
  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedInterval, setSchedInterval] = useState(1440);
  const [schedChannel, setSchedChannel] = useState<ScheduleChannel>("web");
  const [confirmDeleteScheduleId, setConfirmDeleteScheduleId] = useState<string | null>(null);

  const [watchTitle, setWatchTitle] = useState("");
  const [watchWhat, setWatchWhat] = useState("");
  const [watchSourceUrl, setWatchSourceUrl] = useState("");
  const [watchCompareUrl, setWatchCompareUrl] = useState("");
  const [watchCriteria, setWatchCriteria] = useState("");
  const [watchInterval, setWatchInterval] = useState(() => Math.max(1440, watchLimits.minIntervalMinutes));
  const [watchChannel, setWatchChannel] = useState<ScheduleChannel>("web");
  const [addWatchOpen, setAddWatchOpen] = useState(false);
  const [confirmDeleteWatchId, setConfirmDeleteWatchId] = useState<string | null>(null);

  const proactiveRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeWatchCount = watches.filter((w) => w.enabled).length;
  const atActiveWatchLimit = activeWatchCount >= watchLimits.maxActive;
  const allowedWatchIntervals = WATCH_INTERVAL_OPTIONS.filter(
    (opt) => opt.value >= watchLimits.minIntervalMinutes,
  );
  const watchIntervalChoices =
    allowedWatchIntervals.length > 0
      ? allowedWatchIntervals
      : WATCH_INTERVAL_OPTIONS.filter((opt) => opt.value >= 1440);
  const effectiveWatchInterval = watchIntervalChoices.some((opt) => opt.value === watchInterval)
    ? watchInterval
    : watchIntervalChoices[0].value;
  const proactiveStatus = agent.proactiveStatus;

  const findExistingScheduleByTitle = (title: string) => {
    const normalized = title.trim().toLowerCase();
    return schedules.find((s) => s.title.trim().toLowerCase() === normalized) ?? null;
  };

  return (
    <>
      <section className={styles.detailSection}>
        <div className={styles.detailSectionHead}>
          <strong className={styles.detailSectionTitle}>
            <Sparkles size={14} aria-hidden="true" /> Proactive nudges
          </strong>
          <span className={(agent.proactiveMode ?? "on") === "on" ? styles.tagOk : styles.tagMuted}>
            {(agent.proactiveMode ?? "on") === "on"
              ? "On"
              : agent.proactiveMode === "quiet"
                ? "Quiet"
                : "Off"}
          </span>
        </div>
        <div className={styles.modelSourceTabs} role="radiogroup" aria-label="Proactive nudges">
          {(
            [
              ["on", "On"],
              ["quiet", "Quiet"],
              ["off", "Off"],
            ] as const
          ).map(([mode, label], idx, all) => {
            const active = (agent.proactiveMode ?? "on") === mode;
            const selectMode = (nextMode: ProactiveMode) =>
              void onPatch(
                { proactiveMode: nextMode },
                nextMode === "on"
                  ? `${agent.name} will check quietly and only speak when it can save you work.`
                  : nextMode === "quiet"
                    ? "Quiet mode on — only your explicit watches and check-ins will run."
                    : "Proactive nudges turned off — in-flight checks will not deliver.",
              );
            return (
              <button
                key={mode}
                ref={(el) => {
                  proactiveRadioRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                data-selected={active ? "true" : "false"}
                className={styles.modelSourceTab}
                aria-disabled={busy || undefined}
                onKeyDown={(e) => {
                  let nextIdx: number | null = null;
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                    nextIdx = (idx + 1) % all.length;
                  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                    nextIdx = (idx - 1 + all.length) % all.length;
                  } else if (e.key === "Home") {
                    nextIdx = 0;
                  } else if (e.key === "End") {
                    nextIdx = all.length - 1;
                  } else {
                    return;
                  }
                  e.preventDefault();
                  proactiveRadioRefs.current[nextIdx]?.focus();
                  if (!busy) selectMode(all[nextIdx][0]);
                }}
                onClick={() => {
                  if (!busy) selectMode(mode);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p className={styles.detailHint}>
          Checks quietly when you&apos;re away and stays silent unless it can save you work. Switching Off stops delivery even mid-check.
        </p>
        {proactiveStatus?.lastCheckedAt && Number.isFinite(proactiveStatus.lastCheckedAt) && (
          <div className={styles.watchAuditBox}>
            <div className={styles.watchAuditTop}>
              <span className={styles.watchAuditMeta}>
                Last checked{" "}
                <time dateTime={toSafeIso(proactiveStatus.lastCheckedAt)}>
                  {formatRelativeTime(proactiveStatus.lastCheckedAt)}
                </time>
              </span>
              {proactiveStatus.lastOutcome && (
                <span className={outcomeToneClass(proactiveStatus.lastOutcome)}>
                  {OUTCOME_LABELS[proactiveStatus.lastOutcome]}
                </span>
              )}
            </div>
            {proactiveStatus.lastOutcomeReason && (
              <p className={styles.watchAuditReason}>{proactiveStatus.lastOutcomeReason}</p>
            )}
            {proactiveStatus.lastPingedAt && Number.isFinite(proactiveStatus.lastPingedAt) && proactiveStatus.lastPingReason && proactiveStatus.lastOutcome !== "pinged" && (
              <p className={styles.watchPingReasonLine}>
                <strong>Why I last pinged</strong>{" "}
                (<time dateTime={toSafeIso(proactiveStatus.lastPingedAt)}>
                  {formatRelativeTime(proactiveStatus.lastPingedAt)}
                </time>): {proactiveStatus.lastPingReason}
              </p>
            )}
          </div>
        )}
      </section>

      <section className={styles.detailSection}>
        <div className={styles.detailSectionHead}>
          <strong className={styles.detailSectionTitle}>
            <Eye size={14} aria-hidden="true" /> Watches
          </strong>
          <span className={activeWatchCount > 0 ? styles.tagOk : styles.tagMuted}>
            {activeWatchCount} / {watchLimits.maxActive} {watchLimits.minIntervalMinutes >= 1440 ? "daily" : "active"}
          </span>
        </div>
        <p className={styles.detailHint}>
          Say &ldquo;Watch X and tell me if Y&rdquo; in chat, or add one below. {agent.name} probes GitHub or web URLs cheaply, skips the model when nothing changed, and drops one bubble in the original chat only when it matters.
        </p>

        {watches.length > 0 && (
          <ul className={styles.notesList}>
            {watches.map((w) => {
              const confirming = confirmDeleteWatchId === w.id;
              const safeSourceHref = safeExternalHref(w.sourceUrl);
              const safeCompareHref = safeExternalHref(w.compareUrl);
              const showOutcomeReason = Boolean(
                w.lastOutcomeReason && !(w.lastOutcome === "pinged" && w.lastPingReason),
              );
              return (
                <li key={w.id} className={styles.scheduleCard}>
                  <div className={styles.scheduleCardTop}>
                    <div className={styles.watchCardTitleRow}>
                      <strong>{w.title}</strong>
                      <span className={w.enabled ? styles.tagOk : styles.tagMuted}>
                        {w.enabled ? "Watching" : "Paused"}
                      </span>
                    </div>
                    <span className={styles.detailHint}>
                      {formatCadence(w.intervalMinutes)} · {CHANNEL_LABELS[w.channel] ?? w.channel}
                    </span>
                  </div>

                  <p className={styles.watchWhatText}>{w.what}</p>

                  <div className={styles.watchLinksRow}>
                    {safeSourceHref ? (
                      <a
                        href={safeSourceHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.watchSourceLink}
                      >
                        {w.sourceLabel} <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    ) : (
                      <span className={styles.watchAuditMeta}>{w.sourceLabel}</span>
                    )}
                    {w.compareUrl && (
                      <>
                        <span className={styles.watchLinkDot} aria-hidden="true">·</span>
                        {safeCompareHref ? (
                          <a
                            href={safeCompareHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={styles.watchSourceLink}
                          >
                            {w.compareLabel ?? "Compare"} <ExternalLink size={11} aria-hidden="true" />
                          </a>
                        ) : (
                          <span className={styles.watchAuditMeta}>{w.compareLabel ?? "Compare"}</span>
                        )}
                      </>
                    )}
                  </div>

                  <div className={styles.watchAuditBox}>
                    <div className={styles.watchAuditTop}>
                      <span className={styles.watchAuditMeta}>
                        {w.lastCheckedAt && Number.isFinite(w.lastCheckedAt) ? (
                          <>
                            Last checked{" "}
                            <time dateTime={toSafeIso(w.lastCheckedAt)}>
                              {formatRelativeTime(w.lastCheckedAt)}
                            </time>
                          </>
                        ) : (
                          "Not checked yet"
                        )}
                        {w.enabled && Number.isFinite(w.nextRunAt) ? (
                          <>
                            {" · Next "}
                            <time dateTime={toSafeIso(w.nextRunAt)}>
                              {formatRelativeTime(w.nextRunAt)}
                            </time>
                          </>
                        ) : (
                          " · Paused"
                        )}
                      </span>
                      {w.lastOutcome && (
                        <span className={outcomeToneClass(w.lastOutcome)}>
                          {OUTCOME_LABELS[w.lastOutcome]}
                        </span>
                      )}
                    </div>
                    {showOutcomeReason && (
                      <p className={styles.watchAuditReason}>{w.lastOutcomeReason}</p>
                    )}
                    {w.lastPingedAt && Number.isFinite(w.lastPingedAt) && w.lastPingReason && (
                      <div className={styles.watchPingCallout}>
                        <span className={styles.watchPingHead}>
                          Why I pinged ·{" "}
                          <time dateTime={toSafeIso(w.lastPingedAt)}>
                            {formatRelativeTime(w.lastPingedAt)}
                          </time>
                        </span>
                        <p className={styles.watchPingBody}>{w.lastPingReason}</p>
                        {w.lastPingLinks.length > 0 && (
                          <div className={styles.watchLinksRow}>
                            {w.lastPingLinks.map((lnk, idx) => {
                              const safeLnkHref = safeExternalHref(lnk.url);
                              return (
                                <span key={`${lnk.url}-${idx}`} className={styles.watchLinkItem}>
                                  {idx > 0 && <span className={styles.watchLinkDot} aria-hidden="true">·</span>}
                                  {safeLnkHref ? (
                                    <a
                                      href={safeLnkHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className={styles.watchSourceLink}
                                    >
                                      {lnk.label} <ExternalLink size={11} aria-hidden="true" />
                                    </a>
                                  ) : (
                                    <span className={styles.watchAuditMeta}>{lnk.label}</span>
                                  )}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {confirming ? (
                    <div className={styles.confirmInlineRow}>
                      <span className={styles.detailHint}>Remove watch &ldquo;{w.title}&rdquo;?</span>
                      <div className={styles.scheduleCardActions}>
                        <button
                          type="button"
                          className={styles.taskNeutralBtn}
                          disabled={busy}
                          onClick={() => setConfirmDeleteWatchId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className={styles.dangerInlineBtn}
                          disabled={busy}
                          onClick={() =>
                            void onRun(async () => {
                              await liteApi("DELETE", `/agents/${agent.id}/watches/${w.id}`);
                              setConfirmDeleteWatchId(null);
                              await onWatchesChanged();
                            }, "Watch removed.")
                          }
                        >
                          Confirm delete
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={styles.scheduleCardActions}>
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        aria-label={`Check now: ${w.title}`}
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            const res = await liteApi<{
                              outcome: CheckOutcome;
                              pinged: boolean;
                              reason: string | null;
                            }>("POST", `/agents/${agent.id}/watches/${w.id}/check`, {});
                            await onWatchesChanged(res.pinged);
                            if (res.pinged && onRefreshAgent) await onRefreshAgent().catch(() => {});
                            if (res.outcome === "error") {
                              throw new Error(res.reason || `Couldn't check "${w.title}" right now.`);
                            }
                            if (res.pinged) {
                              return `Sent update for "${w.title}" via ${CHANNEL_LABELS[w.channel] ?? w.channel}.`;
                            }
                            return res.reason
                              ? `${w.title}: ${res.reason}`
                              : `Checked "${w.title}" — quiet, no change.`;
                          }, `Checked "${w.title}".`)
                        }
                      >
                        <RefreshCw size={11} aria-hidden="true" /> Check now
                      </button>
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        aria-label={`${w.enabled ? "Pause" : "Resume"} ${w.title}`}
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            await liteApi("PATCH", `/agents/${agent.id}/watches/${w.id}`, { enabled: !w.enabled });
                            await onWatchesChanged();
                          }, w.enabled ? `Paused "${w.title}".` : `Resumed "${w.title}".`)
                        }
                      >
                        {w.enabled ? (
                          <>
                            <Pause size={11} aria-hidden="true" /> Pause
                          </>
                        ) : (
                          <>
                            <Play size={11} aria-hidden="true" /> Resume
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete watch ${w.title}`}
                        className={styles.iconGhostBtn}
                        disabled={busy}
                        onClick={() => setConfirmDeleteWatchId(w.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  {w.recentChecks.length > 0 && (
                    <details className={styles.watchHistoryDetails}>
                      <summary className={styles.watchHistorySummary}>
                        Check history ({w.recentChecks.length})
                      </summary>
                      <ul className={styles.watchHistoryList}>
                        {w.recentChecks.map((entry, idx) => (
                          <li key={`${entry.checkedAt}-${idx}`} className={styles.watchHistoryItem}>
                            <span className={styles.watchHistoryRow}>
                              <time dateTime={toSafeIso(entry.checkedAt)}>
                                {formatRelativeTime(entry.checkedAt)}
                              </time>
                              <span className={outcomeToneClass(entry.outcome)}>
                                {OUTCOME_LABELS[entry.outcome]}
                              </span>
                            </span>
                            {entry.reason && <span className={styles.watchHistoryReason}>{entry.reason}</span>}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <div className={styles.watchCreateDetails}>
          <button
            type="button"
            className={styles.watchCreateSummary}
            aria-expanded={addWatchOpen}
            onClick={() => setAddWatchOpen((open) => !open)}
          >
            <Plus size={12} aria-hidden="true" /> {addWatchOpen ? "Hide watch form" : "Add a watch"}
          </button>
          {addWatchOpen && (
          <div className={styles.watchCreateBody}>
            {atActiveWatchLimit && (
              <p className={styles.detailHint}>
                Active watch limit reached ({activeWatchCount} / {watchLimits.maxActive}). Pause an existing watch or upgrade to add another.
              </p>
            )}
            <label htmlFor={`${formId}-w-title`} className={styles.fieldLabel}>
              Name
            </label>
            <input
              id={`${formId}-w-title`}
              className={styles.input}
              value={watchTitle}
              onChange={(e) => setWatchTitle(e.target.value)}
              placeholder="e.g. Upstream releases vs our pin"
              maxLength={80}
            />
            <label htmlFor={`${formId}-w-source`} className={styles.fieldLabel}>
              Source to watch (GitHub owner/repo or https:// URL)
            </label>
            <input
              id={`${formId}-w-source`}
              className={styles.input}
              value={watchSourceUrl}
              onChange={(e) => setWatchSourceUrl(e.target.value)}
              placeholder="e.g. owner/repo or https://github.com/owner/repo/releases"
              maxLength={500}
            />
            <label htmlFor={`${formId}-w-compare`} className={styles.fieldLabel}>
              Compare against (optional GitHub file or URL)
            </label>
            <input
              id={`${formId}-w-compare`}
              className={styles.input}
              value={watchCompareUrl}
              onChange={(e) => setWatchCompareUrl(e.target.value)}
              placeholder="Optional: https://github.com/you/repo/blob/main/version.json"
              maxLength={500}
            />
            <label htmlFor={`${formId}-w-what`} className={styles.fieldLabel}>
              What to watch
            </label>
            <input
              id={`${formId}-w-what`}
              className={styles.input}
              value={watchWhat}
              onChange={(e) => setWatchWhat(e.target.value)}
              placeholder="e.g. Track new releases and check whether our pin needs updating"
              maxLength={240}
            />
            <label htmlFor={`${formId}-w-criteria`} className={styles.fieldLabel}>
              What&apos;s worth a ping
            </label>
            <textarea
              id={`${formId}-w-criteria`}
              className={styles.textarea}
              style={{ minHeight: 60 }}
              value={watchCriteria}
              onChange={(e) => setWatchCriteria(e.target.value)}
              placeholder="Only ping if a new release ships a fix we haven't pinned yet"
              maxLength={240}
            />
            <div className={styles.twoCol}>
              <select
                aria-label="Watch frequency"
                className={styles.select}
                value={effectiveWatchInterval}
                onChange={(e) => setWatchInterval(Number(e.target.value))}
              >
                {watchIntervalChoices.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Watch delivery channel"
                className={styles.select}
                value={watchChannel}
                onChange={(e) => setWatchChannel(e.target.value as ScheduleChannel)}
              >
                <option value="web">Web chat</option>
                <option value="push">App &amp; browser alert</option>
                <option value="telegram">Telegram</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="discord">Discord</option>
                <option value="webhook">Webhook</option>
              </select>
            </div>
            <button
              type="button"
              className={styles.primaryPillSmall}
              disabled={
                busy ||
                atActiveWatchLimit ||
                !watchTitle.trim() ||
                !watchSourceUrl.trim() ||
                !watchWhat.trim() ||
                !watchCriteria.trim()
              }
              onClick={async () => {
                const ok = await onCreateWatch({
                  title: watchTitle.trim(),
                  what: watchWhat.trim(),
                  sourceUrl: watchSourceUrl.trim(),
                  ...(watchCompareUrl.trim() ? { compareUrl: watchCompareUrl.trim() } : {}),
                  pingCriteria: watchCriteria.trim(),
                  intervalMinutes: effectiveWatchInterval,
                  channel: watchChannel,
                });
                if (ok) {
                  setWatchTitle("");
                  setWatchWhat("");
                  setWatchSourceUrl("");
                  setWatchCompareUrl("");
                  setWatchCriteria("");
                  setAddWatchOpen(false);
                }
              }}
            >
              <Eye size={12} aria-hidden="true" /> Start watching
            </button>
          </div>
          )}
        </div>
      </section>

      <section className={styles.detailSection}>
        <div className={styles.pushBanner}>
          <div className={styles.pushBannerCopy}>
            <strong>
              <Bell size={13} aria-hidden="true" /> Phone &amp; desktop alerts
            </strong>
            <span className={styles.detailHint}>
              {push.status === "subscribed"
                ? "Lock-screen alerts are active on this device for watches and check-ins set to App & browser alert."
                : push.status === "needs-ios-install"
                  ? "On iPhone/iPad: tap Share → Add to Home Screen, open Hivra from your Home Screen, then turn on alerts."
                  : push.status === "denied"
                    ? "Notifications are blocked in your browser settings. Re-enable them for Hivra and refresh."
                    : "Get a push notification on your phone or browser whenever a watch or check-in has something worth pinging."}
            </span>
          </div>
          {(push.status === "ready" || push.status === "subscribed") && (
            <div className={styles.actionRow}>
              {push.status === "ready" ? (
                <button
                  type="button"
                  className={styles.primaryPillSmall}
                  disabled={push.busy}
                  onClick={() => void push.subscribe()}
                >
                  <Bell size={12} aria-hidden="true" /> {push.busy ? "Enabling..." : "Enable alerts"}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.taskNeutralBtn}
                  disabled={push.busy}
                  onClick={() => void push.sendTest()}
                >
                  Send test alert
                </button>
              )}
            </div>
          )}
          {push.testFeedback && <span className={styles.detailHint}>{push.testFeedback}</span>}
          {push.error && <span className={styles.composerError} style={{ paddingLeft: 0 }}>{push.error}</span>}
        </div>

        <p className={styles.detailHint}>
          Scheduled check-ins run on a timer and stay silent if there&apos;s nothing useful to report. ({scheduleUsage.usedToday} of {scheduleUsage.dailyLimit} used today)
        </p>

        <div className={styles.actionRow}>
          {CHECKIN_PRESETS.map((preset) => {
            const existing = findExistingScheduleByTitle(preset.title);
            return (
              <button
                key={preset.title}
                type="button"
                className={existing ? styles.presetAddedPill : styles.secondaryPill}
                disabled={busy}
                onClick={() => {
                  if (existing) {
                    onHighlightSchedule(existing.id);
                    onFeedback({ text: `"${preset.title}" is already set up below.`, isError: false });
                    return;
                  }
                  const defaultCh: ScheduleChannel = push.status === "subscribed" ? "push" : "web";
                  void onCreateSchedule(preset.title, preset.prompt, preset.intervalMinutes, defaultCh);
                }}
              >
                {existing ? <Check size={12} aria-hidden="true" /> : <Plus size={12} aria-hidden="true" />}
                {preset.title}
                {existing ? " · Added" : ""}
              </button>
            );
          })}
        </div>

        {schedules.length > 0 && (
          <ul className={styles.notesList}>
            {schedules.map((s) => {
              const confirming = confirmDeleteScheduleId === s.id;
              const highlighted = highlightedScheduleId === s.id;
              return (
                <li
                  key={s.id}
                  ref={(el) => onRegisterScheduleRef(s.id, el)}
                  className={`${styles.scheduleCard} ${highlighted ? styles.scheduleCardHighlight : ""}`}
                >
                  <div className={styles.scheduleCardTop}>
                    <strong>{s.title}</strong>
                    <span className={styles.detailHint}>
                      Every {s.intervalMinutes >= 60 ? `${Math.round(s.intervalMinutes / 60)}h` : `${s.intervalMinutes}m`} · {CHANNEL_LABELS[s.channel] ?? s.channel}
                    </span>
                  </div>
                  {(s.lastRunAt || s.lastOutcome) && (
                    <div className={styles.watchAuditBox}>
                      <div className={styles.watchAuditTop}>
                        <span className={styles.watchAuditMeta}>
                          {s.lastRunAt && Number.isFinite(s.lastRunAt) ? (
                            <>
                              Last checked{" "}
                              <time dateTime={toSafeIso(s.lastRunAt)}>
                                {formatRelativeTime(s.lastRunAt)}
                              </time>
                            </>
                          ) : (
                            "Checked"
                          )}
                        </span>
                        {s.lastOutcome && (
                          <span className={outcomeToneClass(s.lastOutcome)}>
                            {OUTCOME_LABELS[s.lastOutcome]}
                          </span>
                        )}
                      </div>
                      {s.lastOutcomeReason && (
                        <p className={styles.watchAuditReason}>{s.lastOutcomeReason}</p>
                      )}
                    </div>
                  )}
                  {confirming ? (
                    <div className={styles.confirmInlineRow}>
                      <span className={styles.detailHint}>Remove &ldquo;{s.title}&rdquo;?</span>
                      <div className={styles.scheduleCardActions}>
                        <button
                          type="button"
                          className={styles.taskNeutralBtn}
                          disabled={busy}
                          onClick={() => setConfirmDeleteScheduleId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className={styles.dangerInlineBtn}
                          disabled={busy}
                          onClick={() =>
                            void onRun(async () => {
                              await liteApi("DELETE", `/agents/${agent.id}/schedules/${s.id}`);
                              setConfirmDeleteScheduleId(null);
                              await onSchedulesChanged();
                            }, "Removed.")
                          }
                        >
                          Confirm delete
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={styles.scheduleCardActions}>
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        aria-label={`Run now: ${s.title}`}
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            const res = await liteApi<{ silent?: boolean; reason?: string | null }>(
                              "POST",
                              `/agents/${agent.id}/schedules/${s.id}/run`,
                              {},
                            );
                            await onSchedulesChanged();
                            if (!res.silent && onRefreshAgent) await onRefreshAgent().catch(() => {});
                            if (res.silent) {
                              return res.reason
                                ? `${s.title}: quiet (${res.reason})`
                                : `${s.title}: quiet — nothing worth pinging.`;
                            }
                          }, `Ran ${s.title}.`)
                        }
                      >
                        <Play size={11} aria-hidden="true" /> Run now
                      </button>
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.title}`}
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            await liteApi("PATCH", `/agents/${agent.id}/schedules/${s.id}`, { enabled: !s.enabled });
                            await onSchedulesChanged();
                          }, s.enabled ? "Paused." : "Resumed.")
                        }
                      >
                        {s.enabled ? "Pause" : "Resume"}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${s.title}`}
                        className={styles.iconGhostBtn}
                        disabled={busy}
                        onClick={() => setConfirmDeleteScheduleId(s.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={styles.detailSection}>
        <strong className={styles.detailSectionTitle}>Add a custom check-in</strong>
        <label htmlFor={`${formId}-s-title`} className={styles.fieldLabel}>
          Check-in title
        </label>
        <input
          id={`${formId}-s-title`}
          className={styles.input}
          value={schedTitle}
          onChange={(e) => setSchedTitle(e.target.value)}
          placeholder="Title (e.g. Friday review)"
          maxLength={80}
        />
        <label htmlFor={`${formId}-s-prompt`} className={styles.fieldLabel}>
          Check-in instructions
        </label>
        <textarea
          id={`${formId}-s-prompt`}
          className={styles.textarea}
          style={{ minHeight: 72 }}
          value={schedPrompt}
          onChange={(e) => setSchedPrompt(e.target.value)}
          placeholder="What should your agent check or send?"
          maxLength={1000}
        />
        <div className={styles.twoCol}>
          <select
            aria-label="Check-in frequency"
            className={styles.select}
            value={schedInterval}
            onChange={(e) => setSchedInterval(Number(e.target.value))}
          >
            <option value={60}>Every hour</option>
            <option value={360}>Every 6 hours</option>
            <option value={720}>Twice a day</option>
            <option value={1440}>Once a day</option>
            <option value={10080}>Once a week</option>
          </select>
          <select
            aria-label="Check-in delivery channel"
            className={styles.select}
            value={schedChannel}
            onChange={(e) => setSchedChannel(e.target.value as ScheduleChannel)}
          >
            <option value="web">Web chat</option>
            <option value="push">App &amp; browser alert</option>
            <option value="telegram">Telegram</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="discord">Discord</option>
            <option value="webhook">Webhook</option>
          </select>
        </div>
        <button
          type="button"
          className={styles.secondaryPill}
          disabled={busy || !schedTitle.trim() || !schedPrompt.trim()}
          onClick={async () => {
            const ok = await onCreateSchedule(schedTitle.trim(), schedPrompt.trim(), schedInterval, schedChannel);
            if (ok) {
              setSchedTitle("");
              setSchedPrompt("");
            }
          }}
        >
          Add check-in
        </button>
      </section>
    </>
  );
}
