export type BubbleAccentKey = "blue" | "green" | "purple" | "rose" | "amber" | "mono";

export interface BubbleAccentSpec {
  key: BubbleAccentKey;
  label: string;
  bg: string;
  ink: string;
  swatch: string;
}

export const BUBBLE_ACCENTS: readonly BubbleAccentSpec[] = [
  { key: "blue", label: "Blue", bg: "#0a84ff", ink: "#ffffff", swatch: "#0a84ff" },
  { key: "green", label: "Green", bg: "#248a3d", ink: "#ffffff", swatch: "#248a3d" },
  { key: "purple", label: "Purple", bg: "#7c5cff", ink: "#ffffff", swatch: "#7c5cff" },
  { key: "rose", label: "Rose", bg: "#e5486d", ink: "#ffffff", swatch: "#e5486d" },
  { key: "amber", label: "Amber", bg: "#c87000", ink: "#ffffff", swatch: "#c87000" },
  { key: "mono", label: "Monochrome", bg: "var(--hg-accent)", ink: "var(--hg-on-accent)", swatch: "var(--hg-fg)" },
] as const;

export interface LiteAgentVisualPrefs {
  accent: BubbleAccentKey;
  instantReplies: boolean;
}

const DEFAULT_PREFS: LiteAgentVisualPrefs = {
  accent: "blue",
  instantReplies: false,
};

const PREFS_PREFIX = "hivra.liteAgent.prefs.";
const RAIL_STORAGE_KEY = "hivra.liteAgent.rail";

export function resolveBubbleAccent(key: BubbleAccentKey | undefined): BubbleAccentSpec {
  return BUBBLE_ACCENTS.find((item) => item.key === key) ?? BUBBLE_ACCENTS[0];
}

export function loadAgentVisualPrefs(agentId: string): LiteAgentVisualPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(`${PREFS_PREFIX}${agentId}`);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<LiteAgentVisualPrefs>;
    const accent = BUBBLE_ACCENTS.some((item) => item.key === parsed.accent)
      ? (parsed.accent as BubbleAccentKey)
      : DEFAULT_PREFS.accent;
    return {
      accent,
      instantReplies: parsed.instantReplies === true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveAgentVisualPrefs(agentId: string, prefs: LiteAgentVisualPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${PREFS_PREFIX}${agentId}`, JSON.stringify(prefs));
  } catch {}
}

export function loadRailPreference(): "open" | "closed" | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(RAIL_STORAGE_KEY);
    return value === "open" || value === "closed" ? value : null;
  } catch {
    return null;
  }
}

export function saveRailPreference(value: "open" | "closed"): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RAIL_STORAGE_KEY, value);
  } catch {}
}

const STRUCTURED_BUBBLE_PATTERN = /(?:\`\`\`|~~~|(?:^|\n)#{1,6}\s|(?:^|\n)\s*[-*+]\s|(?:^|\n)\s*\d+\.\s|(?:^|\n)>\s|\n\|[^\n]+\|)/;

export function isStructuredBubble(text: string): boolean {
  return STRUCTURED_BUBBLE_PATTERN.test(text);
}

export function avatarInitial(name: string, fallback = "P"): string {
  const first = Array.from(name.trim())[0];
  return (first ?? fallback).toUpperCase();
}

export interface TimelineStamp {
  day: string;
  time: string;
}

const STAMP_GAP_MS = 30 * 60_000;

function sameCalendarDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

export function formatTimelineStamp(timestampMs: number, nowMs = Date.now()): TimelineStamp {
  const when = new Date(timestampMs);
  const now = new Date(nowMs);
  const time = when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfWhen = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();
  const dayDiff = Math.round((startOfNow - startOfWhen) / 86_400_000);
  if (dayDiff === 0) return { day: "Today", time };
  if (dayDiff === 1) return { day: "Yesterday", time };
  const day = when.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(when.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
  return { day, time };
}

export interface MessageRunMeta {
  stamp: TimelineStamp | null;
  followsSameRole: boolean;
  followedBySameRole: boolean;
  showSender: boolean;
}

export function computeMessageRunMeta(
  messages: ReadonlyArray<{ role: "user" | "assistant"; createdAt?: string }>,
  sending: boolean,
  nowMs = Date.now(),
): MessageRunMeta[] {
  let prevAt: number | null = null;
  const stamps: Array<TimelineStamp | null> = [];

  for (const msg of messages) {
    const parsedAt = msg.createdAt ? Date.parse(msg.createdAt) : Number.NaN;
    if (Number.isFinite(parsedAt) && (prevAt === null || !sameCalendarDay(prevAt, parsedAt) || parsedAt - prevAt >= STAMP_GAP_MS)) {
      stamps.push(formatTimelineStamp(parsedAt, nowMs));
      prevAt = parsedAt;
    } else {
      stamps.push(null);
      if (Number.isFinite(parsedAt)) prevAt = parsedAt;
    }
  }

  return messages.map((msg, idx) => {
    const prev = idx > 0 ? messages[idx - 1] : null;
    const next = idx < messages.length - 1 ? messages[idx + 1] : null;
    const stamp = stamps[idx];
    const nextHasStamp = idx < messages.length - 1 ? stamps[idx + 1] !== null : false;
    const followsSameRole = Boolean(prev && prev.role === msg.role && stamp === null);
    const followedBySameRole = Boolean(
      (next && next.role === msg.role && !nextHasStamp) ||
      (idx === messages.length - 1 && msg.role === "assistant" && sending),
    );
    const showSender = msg.role === "assistant" && !followsSameRole && (stamp !== null || idx === 0);
    return {
      stamp,
      followsSameRole,
      followedBySameRole,
      showSender,
    };
  });
}
