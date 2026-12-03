"use client";

import { useRef, useState } from "react";
import { Bell, Check, Play, Plus, Sparkles, Trash2 } from "lucide-react";

import type { useWebPushNotifications } from "@/lib/pwa/web-push-client";
import {
  CHECKIN_PRESETS,
  liteApi,
  type Agent,
  type ProactiveMode,
  type ScheduleChannel,
  type ScheduleItem,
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

export function LiteAgentCheckinsPanel({
  agent,
  schedules,
  scheduleUsage,
  busy,
  push,
  highlightedScheduleId,
  onRegisterScheduleRef,
  onHighlightSchedule,
  onPatch,
  onRun,
  onCreateSchedule,
  onSchedulesChanged,
  onRefreshAgent,
  onFeedback,
}: {
  agent: Agent;
  schedules: ScheduleItem[];
  scheduleUsage: { usedToday: number; dailyLimit: number };
  busy: boolean;
  push: ReturnType<typeof useWebPushNotifications>;
  highlightedScheduleId: string | null;
  onRegisterScheduleRef: (id: string, el: HTMLLIElement | null) => void;
  onHighlightSchedule: (id: string) => void;
  onPatch: (body: Record<string, unknown>, done: string) => Promise<boolean>;
  onRun: (work: () => Promise<string | void>, fallbackDone: string) => Promise<boolean>;
  onCreateSchedule: (title: string, prompt: string, intervalMinutes: number, channel: ScheduleChannel) => Promise<boolean>;
  onSchedulesChanged: () => Promise<void>;
  onRefreshAgent?: () => Promise<void>;
  onFeedback: (msg: { text: string; isError: boolean }) => void;
}) {
  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedInterval, setSchedInterval] = useState(1440);
  const [schedChannel, setSchedChannel] = useState<ScheduleChannel>("web");
  const [confirmDeleteScheduleId, setConfirmDeleteScheduleId] = useState<string | null>(null);
  const proactiveRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);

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
                  ? `${agent.name} will check in proactively when something is genuinely useful.`
                  : nextMode === "quiet"
                    ? "Quiet mode on — only your explicit check-ins will run."
                    : "Proactive nudges turned off.",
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
                disabled={busy}
                onKeyDown={(e) => {
                  let delta = 0;
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") delta = 1;
                  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") delta = -1;
                  else return;
                  e.preventDefault();
                  const nextIdx = (idx + delta + all.length) % all.length;
                  proactiveRadioRefs.current[nextIdx]?.focus();
                  selectMode(all[nextIdx][0]);
                }}
                onClick={() => selectMode(mode)}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p className={styles.detailHint}>
          When on, {agent.name} can wake up occasionally to follow up on your goals or surface something timely — backs off if you&apos;re busy and stops immediately if you say &ldquo;leave me alone.&rdquo;
        </p>
      </section>

      <section className={styles.detailSection}>
        <div className={styles.pushBanner}>
          <div className={styles.pushBannerCopy}>
            <strong>
              <Bell size={13} aria-hidden="true" /> Phone &amp; desktop alerts
            </strong>
            <span className={styles.detailHint}>
              {push.status === "subscribed"
                ? "Lock-screen alerts are active on this device for check-ins set to App & browser alert."
                : push.status === "needs-ios-install"
                  ? "On iPhone/iPad: tap Share → Add to Home Screen, open Hivra from your Home Screen, then turn on alerts."
                  : push.status === "denied"
                    ? "Notifications are blocked in your browser settings. Re-enable them for Hivra and refresh."
                    : "Get a push notification on your phone or browser whenever a reminder or check-in runs."}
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
          {agent.name} can reach out on a schedule so you don&apos;t have to remember to ask. ({scheduleUsage.usedToday} of {scheduleUsage.dailyLimit} used today)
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
                        disabled={busy}
                        onClick={() =>
                          void onRun(async () => {
                            await liteApi("POST", `/agents/${agent.id}/schedules/${s.id}/run`, {});
                            await onSchedulesChanged();
                            if (onRefreshAgent) await onRefreshAgent().catch(() => {});
                          }, `Ran ${s.title}.`)
                        }
                      >
                        <Play size={11} /> Run now
                      </button>
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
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
                        <Trash2 size={13} />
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
        <input
          className={styles.input}
          value={schedTitle}
          onChange={(e) => setSchedTitle(e.target.value)}
          placeholder="Title (e.g. Friday review)"
          maxLength={80}
        />
        <textarea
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
