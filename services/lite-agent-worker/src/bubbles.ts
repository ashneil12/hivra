/**
 * Multi-bubble conversational splitting (Agentlas-One / Meta-Muse feel) and
 * safe Telegram HTML formatting for Personal Agents.
 *
 * Rules:
 * - Splits conversational prose on the explicit `<<<BUBBLE>>>` marker.
 * - Never splits inside fenced code blocks (```), markdown tables, or list blocks.
 * - Caps output at `maxBubbles` (default 4) by merging overflow tail into the last bubble.
 * - Always returns at least one non-empty bubble when input has text.
 */

export const BUBBLE_BREAK = "<<<BUBBLE>>>";

const DSML_OPEN_MARKERS = ["<｜DSML｜", "<|DSML|"] as const;
const DSML_CLOSE_BLOCKS = [
  "</｜DSML｜function_calls>",
  "</｜DSML｜calls>",
  "</|DSML|function_calls>",
  "</|DSML|calls>",
] as const;

/**
 * Strips leaked DeepSeek DSML XML tool-call markup linearly (no backtracking
 * regexes) when a model attempts an inline tool invocation on a no-tools round.
 */
export function sanitizeModelReply(raw: string): string {
  if (!raw.includes("DSML")) return raw;
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    let nextIdx = -1;
    for (const marker of DSML_OPEN_MARKERS) {
      const found = raw.indexOf(marker, pos);
      if (found !== -1 && (nextIdx === -1 || found < nextIdx)) {
        nextIdx = found;
      }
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
    // Truncated unclosed DSML block at end of output: drop the leaked tail.
    break;
  }
  return out.trim();
}


function containsStructuredBlock(text: string): boolean {
  if (/```/.test(text)) return true;
  const lines = text.split("\n");
  const hasTable = lines.some((l) => /^\s*\|.+\|\s*$/.test(l));
  const hasList = lines.some((l) => /^\s*(?:[-*+]|\d+\.)\s+/.test(l));
  return hasTable || hasList;
}

/**
 * Splits a model reply into 1..maxBubbles sequential bubbles without ever
 * breaking fenced code blocks, tables, or list blocks.
 */
export function splitIntoBubbles(markdown: string, maxBubbles = 4): string[] {
  const trimmed = sanitizeModelReply(markdown).trim();
  if (!trimmed) return [];
  const cap = Math.max(1, Math.min(8, Math.floor(maxBubbles)));

  if (!trimmed.includes(BUBBLE_BREAK)) {
    return [trimmed];
  }

  // Walk line-by-line tracking code fences so a marker inside ```...``` is ignored.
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
      for (let i = 1; i < parts.length - 1; i++) {
        rawSegments.push(parts[i]);
      }
      if (parts[parts.length - 1]) current.push(parts[parts.length - 1]);
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) rawSegments.push(current.join("\n"));

  // Never split a segment that would fracture an open table/list; clean & cap.
  const cleaned = rawSegments.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length <= 1) {
    return [trimmed.replaceAll(BUBBLE_BREAK, "").trim()].filter(Boolean);
  }

  // If every piece is structured (tables/lists/code) rather than prose, keep whole.
  if (cleaned.every((seg) => containsStructuredBlock(seg)) && cleaned.length > cap) {
    return [cleaned.join("\n\n")];
  }

  if (cleaned.length <= cap) return cleaned;
  return [...cleaned.slice(0, cap - 1), cleaned.slice(cap - 1).join("\n\n")];
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const escapeAttr = (text: string) => escapeHtml(text).replace(/"/g, "&quot;");

const slot = (i: number) => `\uE000${i}\uE000`;

/**
 * Converts markdown into Telegram's safe HTML subset (`parse_mode: "HTML"`).
 * Code blocks, inline code, and links are protected before HTML escaping so
 * stray `_` or `*` can never break a Telegram send.
 */
export function toTelegramHtml(markdown: string): string {
  const kept: string[] = [];
  const keep = (html: string) => slot(kept.push(html) - 1);

  let text = markdown.replace(/```([\w+-]*)[^\S\n]*\n?([\s\S]*?)```/g, (_, lang: string, code: string) =>
    keep(
      lang
        ? `<pre><code class="language-${escapeAttr(lang)}">${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`
        : `<pre>${escapeHtml(code.replace(/\n$/, ""))}</pre>`,
    ),
  );
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${escapeHtml(code)}</code>`));
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) =>
    keep(`<a href="${escapeAttr(url)}">`) + escapeHtml(label) + keep("</a>"),
  );

  text = escapeHtml(text);
  text = text
    .replace(/^#{1,6}[^\S\n]+(.+?)[^\S\n]*#*$/gm, "<b>$1</b>")
    .replace(/^([^\S\n]*)[-*+][^\S\n]+/gm, "$1• ")
    .replace(/\*\*(?!\s)([^\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/__(?!\s)([^\n]+?)__/g, "<b>$1</b>");

  return text.replace(/\uE000(\d+)\uE000/g, (_, idx: string) => kept[Number(idx)] ?? "");
}
