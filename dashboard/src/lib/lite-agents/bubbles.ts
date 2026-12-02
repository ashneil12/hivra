/**
 * Browser-safe multi-bubble parser shared by the Personal Agent chat UI
 * (`LiteAgentApp.tsx`). Mirrors `services/lite-agent-worker/src/bubbles.ts`.
 */

export const BUBBLE_BREAK = "<<<BUBBLE>>>";

export function splitIntoBubbles(markdown: string, maxBubbles = 4): string[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const cap = Math.max(1, Math.min(8, Math.floor(maxBubbles)));
  if (!trimmed.includes(BUBBLE_BREAK)) return [trimmed];

  const rawSegments: string[] = [];
  let current: string[] = [];
  let inFence = false;

  for (const line of trimmed.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && line.includes(BUBBLE_BREAK)) {
      const parts = line.split(BUBBLE_BREAK);
      if (parts[0]) current.push(parts[0]);
      rawSegments.push(current.join("\n"));
      current = [];
      for (let i = 1; i < parts.length - 1; i++) rawSegments.push(parts[i]);
      if (parts[parts.length - 1]) current.push(parts[parts.length - 1]);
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

/** Proportional typing cadence delay in ms for revealing sequential bubbles. */
export function bubbleDelayMs(bubbleText: string): number {
  const base = 320;
  const extra = Math.min(380, Math.round(bubbleText.length * 2.5));
  return base + extra;
}
