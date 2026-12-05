import { normalizeWatchSource } from "./watches";

export type ProactiveMode = "on" | "quiet" | "off";

export type MessageAction =
  | { type: "quick_replies"; options: string[] }
  | {
      type: "connect_app";
      slug: string;
      label: string;
      status: "not_connected" | "connected" | "needs_composio_key";
      reason?: string;
    }
  | {
      type: "connect_channel";
      channel: "telegram" | "whatsapp" | "discord" | "push";
      label: string;
      reason?: string;
    }
  | {
      type: "suggest_watch";
      title: string;
      what: string;
      sourceUrl: string;
      sourceLabel?: string;
      compareUrl?: string;
      compareLabel?: string;
      pingCriteria: string;
      intervalMinutes?: number;
      reason?: string;
    };

const TOOLKIT_SLUG_PATTERN = /^[a-z0-9_]{1,64}$/;
const ISO_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_ACTIONS_PER_MESSAGE = 4;
const MAX_QUICK_REPLY_OPTIONS = 4;
const MAX_QUICK_REPLY_CHARS = 80;
const MIN_PROACTIVE_IDLE_MS = 12 * 60 * 60 * 1000;
const BASE_PROACTIVE_GAP_MS = 24 * 60 * 60 * 1000;
const MAX_IGNORED_PROACTIVE_NUDGES = 3;

export function isValidProactiveMode(raw: unknown): raw is ProactiveMode {
  return raw === "on" || raw === "quiet" || raw === "off";
}

export function normalizeProactiveMode(raw: unknown): ProactiveMode {
  return isValidProactiveMode(raw) ? raw : "on";
}

export function humanizeToolkitSlug(slug: string): string {
  const known: Record<string, string> = {
    posthog: "PostHog",
    gmail: "Gmail",
    googlecalendar: "Google Calendar",
    googledrive: "Google Drive",
    googlesheets: "Google Sheets",
    googledocs: "Google Docs",
    github: "GitHub",
    slack: "Slack",
    notion: "Notion",
    linear: "Linear",
    stripe: "Stripe",
    hubspot: "HubSpot",
    salesforce: "Salesforce",
    airtable: "Airtable",
    calendly: "Calendly",
    youtube: "YouTube",
    linkedin: "LinkedIn",
    twitter: "X (Twitter)",
    discord: "Discord",
    shopify: "Shopify",
    zendesk: "Zendesk",
  };
  const lower = slug.trim().toLowerCase();
  if (known[lower]) return known[lower];
  return lower
    .split("_")
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

export function sanitizeMessageActions(raw: unknown): MessageAction[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageAction[] = [];
  for (const item of raw) {
    if (out.length >= MAX_ACTIONS_PER_MESSAGE) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "quick_replies" && Array.isArray(rec.options)) {
      const seen = new Set<string>();
      const options: string[] = [];
      for (const opt of rec.options) {
        if (typeof opt !== "string") continue;
        const clean = opt.replace(/\s+/g, " ").trim().slice(0, MAX_QUICK_REPLY_CHARS);
        if (!clean || seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        options.push(clean);
        if (options.length >= MAX_QUICK_REPLY_OPTIONS) break;
      }
      if (options.length > 0) out.push({ type: "quick_replies", options });
      continue;
    }
    if (rec.type === "connect_app" && typeof rec.slug === "string") {
      const slug = rec.slug.trim().toLowerCase();
      if (!TOOLKIT_SLUG_PATTERN.test(slug)) continue;
      const label =
        typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim().slice(0, 60)
          : humanizeToolkitSlug(slug);
      const status =
        rec.status === "connected" || rec.status === "needs_composio_key"
          ? rec.status
          : "not_connected";
      const reason =
        typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason.replace(/\s+/g, " ").trim().slice(0, 140)
          : undefined;
      out.push({ type: "connect_app", slug, label, status, ...(reason ? { reason } : {}) });
      continue;
    }
    if (rec.type === "connect_channel") {
      const ch = rec.channel;
      if (ch !== "telegram" && ch !== "whatsapp" && ch !== "discord" && ch !== "push") continue;
      const defaultLabels: Record<typeof ch, string> = {
        telegram: "Telegram",
        whatsapp: "WhatsApp",
        discord: "Discord",
        push: "Browser alerts",
      };
      const label =
        typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim().slice(0, 60)
          : defaultLabels[ch];
      const reason =
        typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason.replace(/\s+/g, " ").trim().slice(0, 140)
          : undefined;
      out.push({ type: "connect_channel", channel: ch, label, ...(reason ? { reason } : {}) });
      continue;
    }
    if (
      rec.type === "suggest_watch" &&
      typeof rec.title === "string" &&
      typeof rec.what === "string" &&
      typeof rec.sourceUrl === "string" &&
      typeof rec.pingCriteria === "string"
    ) {
      const normalizedSource = normalizeWatchSource(
        rec.sourceUrl,
        typeof rec.sourceLabel === "string" ? rec.sourceLabel : undefined,
      );
      if (!normalizedSource) continue;
      const normalizedCompare =
        typeof rec.compareUrl === "string" && rec.compareUrl.trim()
          ? normalizeWatchSource(
              rec.compareUrl,
              typeof rec.compareLabel === "string" ? rec.compareLabel : undefined,
            )
          : null;
      if (typeof rec.compareUrl === "string" && rec.compareUrl.trim() && !normalizedCompare) continue;
      const title = rec.title.replace(/\s+/g, " ").trim().slice(0, 80);
      const what = rec.what.replace(/\s+/g, " ").trim().slice(0, 240);
      const pingCriteria = rec.pingCriteria.replace(/\s+/g, " ").trim().slice(0, 240);
      if (!title || !what || !pingCriteria) continue;
      const intervalMinutes =
        typeof rec.intervalMinutes === "number" &&
        Number.isInteger(rec.intervalMinutes) &&
        rec.intervalMinutes >= 60 &&
        rec.intervalMinutes <= 10_080
          ? rec.intervalMinutes
          : 1440;
      const reason =
        typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason.replace(/\s+/g, " ").trim().slice(0, 140)
          : undefined;
      out.push({
        type: "suggest_watch",
        title,
        what,
        sourceUrl: normalizedSource.htmlUrl,
        sourceLabel: normalizedSource.label,
        ...(normalizedCompare
          ? { compareUrl: normalizedCompare.htmlUrl, compareLabel: normalizedCompare.label }
          : {}),
        pingCriteria,
        intervalMinutes,
        ...(reason ? { reason } : {}),
      });
    }
  }
  return out;
}

export function parseStoredActions(raw: string | null): MessageAction[] | undefined {
  if (!raw) return undefined;
  try {
    const cleaned = sanitizeMessageActions(JSON.parse(raw));
    return cleaned.length > 0 ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

export function parseStrictFutureIsoMs(raw: unknown, nowMs = Date.now()): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const minFuture = nowMs + 60_000;
  const maxFuture = nowMs + 30 * 24 * 60 * 60 * 1000;
  if (ms < minFuture || ms > maxFuture) return null;
  return ms;
}

export function computeNextProactiveWakeMs(input: {
  mode: ProactiveMode;
  lastOwnerMessageAtMs: number | null;
  lastProactiveCheckAtMs: number | null;
  consecutiveIgnoredNudges: number;
  nowMs?: number;
}): number | null {
  if (input.mode !== "on") return null;
  if (input.lastOwnerMessageAtMs === null || !Number.isFinite(input.lastOwnerMessageAtMs)) {
    return null;
  }
  if (input.consecutiveIgnoredNudges >= MAX_IGNORED_PROACTIVE_NUDGES) {
    return null;
  }
  const backoffMultiplier = Math.pow(2, Math.max(0, Math.min(2, input.consecutiveIgnoredNudges)));
  const idleTarget = input.lastOwnerMessageAtMs + MIN_PROACTIVE_IDLE_MS * backoffMultiplier;
  const checkTarget =
    input.lastProactiveCheckAtMs !== null && Number.isFinite(input.lastProactiveCheckAtMs)
      ? input.lastProactiveCheckAtMs + BASE_PROACTIVE_GAP_MS * backoffMultiplier
      : 0;
  const next = Math.max(idleTarget, checkTarget);
  return Number.isFinite(next) ? next : null;
}
