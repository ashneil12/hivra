import type { CheckOutcome, ScheduleChannel } from "./types";
import styles from "./LiteAgentApp.module.css";

export const CHANNEL_LABELS: Record<ScheduleChannel, string> = {
  web: "Web chat",
  push: "App & browser alert",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  webhook: "Webhook",
};

export const OUTCOME_LABELS: Record<CheckOutcome, string> = {
  unchanged: "Quiet · no change",
  silent: "Quiet · nothing actionable",
  pinged: "Pinged",
  stopped_mid_check: "Stopped mid-check",
  baseline: "Baseline saved",
  error: "Check failed",
};

export const WATCH_INTERVAL_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 60, label: "Every hour" },
  { value: 360, label: "Every 6 hours" },
  { value: 720, label: "Twice a day" },
  { value: 1440, label: "Once a day" },
  { value: 10080, label: "Once a week" },
];

export function toSafeIso(timestampMs: number): string | undefined {
  if (!Number.isFinite(timestampMs)) return undefined;
  try {
    return new Date(timestampMs).toISOString();
  } catch {
    return undefined;
  }
}

export function formatRelativeTime(timestampMs: number): string {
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

export function formatCadence(intervalMinutes: number): string {
  if (intervalMinutes >= 10_080) return "Weekly";
  if (intervalMinutes >= 1440) return "Daily";
  if (intervalMinutes >= 60) return `Every ${Math.round(intervalMinutes / 60)}h`;
  return `Every ${intervalMinutes}m`;
}

export function outcomeToneClass(outcome: CheckOutcome | null | undefined): string {
  if (outcome === "pinged") return styles.tagOk;
  if (outcome === "error" || outcome === "stopped_mid_check") return styles.tagWarn;
  return styles.tagMuted;
}
