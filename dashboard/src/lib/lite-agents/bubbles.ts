/**
 * Browser-safe multi-bubble parser shared by the Personal Agent chat UI
 * (`LiteAgentApp.tsx`). Mirrors `services/lite-agent-worker/src/bubbles.ts`.
 */

export const BUBBLE_BREAK = "<<<BUBBLE>>>";

const DSML_OPEN_MARKERS = ["<｜DSML｜", "<|DSML|"] as const;
const DSML_CLOSE_BLOCKS = [
  "</｜DSML｜function_calls>",
  "</｜DSML｜calls>",
  "</|DSML|function_calls>",
  "</|DSML|calls>",
] as const;

const STREAM_PARTIAL_MARKERS = [BUBBLE_BREAK, ...DSML_OPEN_MARKERS] as const;
const DEFAULT_LONG_TEXTING_BUBBLE_CHARS = 160;
const STRUCTURED_STREAM_PATTERN = /(?:```|~~~|(?:^|\n)#{1,6}\s|(?:^|\n)\s*[-*+]\s|(?:^|\n)\s*\d+\.\s|(?:^|\n)>\s|(?:^|\n)\s*\|[^\n]+\|)/;

function stripCompleteAndTrailingDsml(raw: string): string {
  if (!raw.includes("DSML")) return raw;
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    let nextIdx = -1;
    for (const marker of DSML_OPEN_MARKERS) {
      const found = raw.indexOf(marker, pos);
      if (found !== -1 && (nextIdx === -1 || found < nextIdx)) nextIdx = found;
    }
    if (nextIdx === -1) {
      out += raw.slice(pos);
      break;
    }
    out += raw.slice(pos, nextIdx);
    let closeEnd = -1;
    for (const closer of DSML_CLOSE_BLOCKS) {
      const idx = raw.indexOf(closer, nextIdx);
      if (idx !== -1) {
        const end = idx + closer.length;
        if (closeEnd === -1 || end < closeEnd) closeEnd = end;
      }
    }
    if (closeEnd !== -1) {
      pos = closeEnd;
      continue;
    }
    break;
  }
  return out;
}

function trimTrailingPartialMarker(text: string): string {
  let trimLen = 0;
  for (const marker of STREAM_PARTIAL_MARKERS) {
    const maxCheck = Math.min(marker.length - 1, text.length);
    for (let len = maxCheck; len >= 1; len--) {
      if (text.endsWith(marker.slice(0, len))) {
        if (len > trimLen) trimLen = len;
        break;
      }
    }
  }
  return trimLen > 0 ? text.slice(0, -trimLen) : text;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

function updateFenceState(line: string, current: FenceState | null): { next: FenceState | null; isFenceLine: boolean } {
  const trimmed = line.trimStart();
  if (current) {
    const closeMatch = trimmed.match(/^(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === current.char && closeMatch[1].length >= current.len) {
      return { next: null, isFenceLine: true };
    }
    return { next: current, isFenceLine: false };
  }
  const openMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
  if (!openMatch) return { next: null, isFenceLine: false };
  const marker = openMatch[1];
  const rest = openMatch[2];
  if (marker[0] === "`" && rest.includes("`")) {
    return { next: null, isFenceLine: false };
  }
  return { next: { char: marker[0] as "`" | "~", len: marker.length }, isFenceLine: true };
}

function isStructuredStreamText(text: string): boolean {
  return STRUCTURED_STREAM_PATTERN.test(text);
}

export function splitIntoBubbles(markdown: string, maxBubbles = 4): string[] {
  const trimmed = stripCompleteAndTrailingDsml(markdown).trim();
  if (!trimmed) return [];
  const cap = Math.max(1, Math.min(8, Math.floor(maxBubbles)));
  if (!trimmed.includes(BUBBLE_BREAK)) return [trimmed];

  const rawSegments: string[] = [];
  let current: string[] = [];
  let fence: FenceState | null = null;

  for (const line of trimmed.split("\n")) {
    const updated = updateFenceState(line, fence);
    if (updated.isFenceLine) {
      fence = updated.next;
      current.push(line);
      continue;
    }
    if (!fence && line.includes(BUBBLE_BREAK)) {
      const parts = line.split(BUBBLE_BREAK);
      if (parts[0]) current.push(parts[0]);
      rawSegments.push(current.join("\n"));
      current = [];
      for (let i = 1; i < parts.length - 1; i++) rawSegments.push(parts[i]);
      const tailPart = parts[parts.length - 1];
      if (tailPart) {
        fence = updateFenceState(tailPart, fence).next;
        current.push(tailPart);
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) rawSegments.push(current.join("\n"));

  const cleaned = rawSegments.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length <= 1) {
    return [trimmed.replaceAll(BUBBLE_BREAK, "").trim()].filter(Boolean);
  }
  if (cleaned.length <= cap) return cleaned;
  return [...cleaned.slice(0, cap - 1), cleaned.slice(cap - 1).join("\n\n")];
}

export interface StreamingBubbleState {
  completedBubbles: string[];
  activeBubble: string;
  activeIsStructured: boolean;
}

export function parseStreamingBubbles(raw: string, maxBubbles = 4): StreamingBubbleState {
  const cleaned = stripCompleteAndTrailingDsml(raw);
  if (!cleaned) {
    return { completedBubbles: [], activeBubble: "", activeIsStructured: false };
  }
  const cap = Math.max(1, Math.min(8, Math.floor(maxBubbles)));
  const rawSegments: string[] = [];
  let current: string[] = [];
  let fence: FenceState | null = null;

  for (const line of cleaned.split("\n")) {
    const updated = updateFenceState(line, fence);
    if (updated.isFenceLine) {
      fence = updated.next;
      current.push(line);
      continue;
    }
    if (!fence && line.includes(BUBBLE_BREAK)) {
      const parts = line.split(BUBBLE_BREAK);
      if (parts[0]) current.push(parts[0]);
      rawSegments.push(current.join("\n"));
      current = [];
      for (let i = 1; i < parts.length - 1; i++) rawSegments.push(parts[i]);
      const tailPart = parts[parts.length - 1];
      if (tailPart) {
        fence = updateFenceState(tailPart, fence).next;
        current.push(tailPart);
      }
      continue;
    }
    current.push(line);
  }

  const trailingRaw = current.join("\n");
  const trailingSafe = fence ? trailingRaw : trimTrailingPartialMarker(trailingRaw);
  const completedRaw = rawSegments.map((s) => s.trim()).filter(Boolean);

  if (completedRaw.length >= cap) {
    const kept = completedRaw.slice(0, cap - 1);
    const tailPrefix = completedRaw.slice(cap - 1).join("\n\n");
    const active = trailingSafe.trimStart()
      ? `${tailPrefix}\n\n${trailingSafe.trimStart()}`
      : tailPrefix;
    return {
      completedBubbles: kept,
      activeBubble: active,
      activeIsStructured: isStructuredStreamText(active),
    };
  }

  const active = trailingSafe.trimStart();
  return {
    completedBubbles: completedRaw,
    activeBubble: active,
    activeIsStructured: isStructuredStreamText(active),
  };
}

export interface StreamingDisplayPlan {
  visibleBubbles: string[];
  showTypingBelow: boolean;
  streamingActiveBubble: boolean;
}

export function selectStreamingDisplayBubbles(
  state: StreamingBubbleState,
  options: { instantReplies: boolean; longTextThreshold?: number },
): StreamingDisplayPlan {
  const threshold = options.longTextThreshold ?? DEFAULT_LONG_TEXTING_BUBBLE_CHARS;
  const hasActive = state.activeBubble.trim().length > 0;

  if (options.instantReplies) {
    const visibleBubbles = hasActive
      ? [...state.completedBubbles, state.activeBubble]
      : [...state.completedBubbles];
    return {
      visibleBubbles,
      showTypingBelow: visibleBubbles.length === 0,
      streamingActiveBubble: hasActive,
    };
  }

  const shouldStreamActive =
    hasActive && (state.activeIsStructured || state.activeBubble.trim().length >= threshold);

  if (shouldStreamActive) {
    return {
      visibleBubbles: [...state.completedBubbles, state.activeBubble],
      showTypingBelow: false,
      streamingActiveBubble: true,
    };
  }

  return {
    visibleBubbles: [...state.completedBubbles],
    showTypingBelow: true,
    streamingActiveBubble: false,
  };
}

export function computeStreamCommitProps(
  liveRaw: string,
  finalBubbleCount: number,
  instantReplies: boolean,
): { animate: boolean; initialVisibleCount?: number } {
  if (!liveRaw) return { animate: true };
  const plan = selectStreamingDisplayBubbles(parseStreamingBubbles(liveRaw), { instantReplies });
  const shown = Math.min(finalBubbleCount, plan.visibleBubbles.length);
  if (shown <= 0) return { animate: true };
  const allAlreadyShown = shown >= finalBubbleCount;
  return {
    animate: !allAlreadyShown,
    initialVisibleCount: shown,
  };
}

export function bubbleDelayMs(bubbleText: string): number {
  const base = 320;
  const extra = Math.min(380, Math.round(bubbleText.length * 2.5));
  return base + extra;
}
