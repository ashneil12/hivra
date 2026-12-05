"use client";

import { useId, useState } from "react";
import { ExternalLink, Eye, Pause, Play, Plus, RefreshCw, Trash2 } from "lucide-react";

import {
  CHANNEL_LABELS,
  OUTCOME_LABELS,
  WATCH_INTERVAL_OPTIONS,
  formatCadence,
  formatRelativeTime,
  outcomeToneClass,
  toSafeIso,
} from "./checkins-format";
import {
  liteApi,
  safeExternalHref,
  type Agent,
  type CheckOutcome,
  type ScheduleChannel,
  type WatchItem,
  type WatchLimits,
} from "./types";
import styles from "./LiteAgentApp.module.css";

export interface WatchControls {
  watches: WatchItem[];
  limits: WatchLimits;
  currentSessionId?: string | null;
  onChanged: (reloadThread?: boolean) => Promise<void>;
}

export function LiteAgentWatchesSection({
  agent,
  controls,
  busy,
  onRun,
  onRefreshAgent,
}: {
  agent: Agent;
  controls: WatchControls;
  busy: boolean;
  onRun: (work: () => Promise<string | void>, fallbackDone: string) => Promise<boolean>;
  onRefreshAgent?: () => Promise<void>;
}) {
  const formId = useId();
  const { watches, limits: watchLimits, currentSessionId, onChanged: onWatchesChanged } = controls;
  const [watchTitle, setWatchTitle] = useState("");
  const [watchWhat, setWatchWhat] = useState("");
  const [watchSourceUrl, setWatchSourceUrl] = useState("");
  const [watchCompareUrl, setWatchCompareUrl] = useState("");
  const [watchCriteria, setWatchCriteria] = useState("");
  const [watchInterval, setWatchInterval] = useState(() => Math.max(1440, watchLimits.minIntervalMinutes));
  const [watchChannel, setWatchChannel] = useState<ScheduleChannel>("web");
  const [addWatchOpen, setAddWatchOpen] = useState(false);
  const [confirmDeleteWatchId, setConfirmDeleteWatchId] = useState<string | null>(null);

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

  return (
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
                const title = watchTitle.trim();
                const ok = await onRun(async () => {
                  await liteApi<{ watch?: WatchItem }>("POST", `/agents/${agent.id}/watches`, {
                    title,
                    what: watchWhat.trim(),
                    sourceUrl: watchSourceUrl.trim(),
                    ...(watchCompareUrl.trim() ? { compareUrl: watchCompareUrl.trim() } : {}),
                    pingCriteria: watchCriteria.trim(),
                    intervalMinutes: effectiveWatchInterval,
                    channel: watchChannel,
                    ...(currentSessionId ? { originSessionId: currentSessionId } : {}),
                  });
                  await onWatchesChanged();
                }, `Watching "${title}".`);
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
              <Plus size={12} aria-hidden="true" /> Start watching
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
