import {
  ProgramStatusStore,
  TerminalOscScanner,
  areTabProgramSummariesEqual,
  isPotentiallyExecutableFile,
  type TabProgramStatusSummary,
} from "@/lib/program-status";

export type TouchKey = { label: string; aria: string; data: string };

export const TOUCH_LEAD_KEYS: ReadonlyArray<TouchKey> = [
  { label: "Esc", aria: "Escape", data: "\x1b" },
];

export const TOUCH_KEYS: ReadonlyArray<TouchKey> = [
  { label: "←", aria: "Left arrow", data: "\x1b[D" },
  { label: "↑", aria: "Up arrow", data: "\x1b[A" },
  { label: "↓", aria: "Down arrow", data: "\x1b[B" },
  { label: "→", aria: "Right arrow", data: "\x1b[C" },
  { label: "Tab", aria: "Tab", data: "\t" },
  { label: "|", aria: "Pipe", data: "|" },
  { label: "~", aria: "Tilde", data: "~" },
  { label: "/", aria: "Slash", data: "/" },
  { label: "-", aria: "Dash", data: "-" },
];

const CTRL_CHORDS: Readonly<Record<string, string>> = {
  " ": "\x00",
  "2": "\x00",
  "3": "\x1b",
  "4": "\x1c",
  "5": "\x1d",
  "6": "\x1e",
  "7": "\x1f",
  "8": "\x7f",
  "/": "\x1f",
  "-": "\x1f",
  "?": "\x7f",
};

export function applyCtrlModifier(data: string): string {
  if (data.length !== 1) return data;
  const chord = CTRL_CHORDS[data];
  if (chord !== undefined) return chord;
  const code = data.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code - 0x60);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code & 0x1f);
  return data;
}

export function withIncludeScrollback(rawUrl: string, includeScrollback: boolean): string | null {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set("includeScrollback", includeScrollback ? "1" : "0");
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isPrintableTerminalRttChar(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

export function chunkTerminalInput(data: string, maxChunkBytes: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i += maxChunkBytes) {
    chunks.push(data.slice(i, i + maxChunkBytes));
  }
  return chunks;
}

export function processTerminalOscChunk(
  scanner: TerminalOscScanner,
  store: ProgramStatusStore,
  data: string,
  onStatusChange?: (summary: TabProgramStatusSummary | null) => void
): void {
  const oscEvents = scanner.feed(data);
  if (oscEvents.length === 0) return;
  const prevSummary = store.effectiveSummary();
  let statusChanged = false;
  for (const ev of oscEvents) {
    if (ev.type === "osc7501") {
      statusChanged = store.apply(ev.parsed) || statusChanged;
    } else if (ev.type === "prompt") {
      statusChanged = store.clearTransient() || statusChanged;
    } else if (ev.type === "reset") {
      statusChanged = store.fullReset() || statusChanged;
    }
  }
  if (statusChanged) {
    const nextSummary = store.effectiveSummary();
    if (!areTabProgramSummariesEqual(prevSummary, nextSummary)) {
      onStatusChange?.(nextSummary);
    }
  }
}

export function createTerminalLinkHandler(
  getRemoteFileLinkHandler: () => ((uri: string, potentiallyExecutable: boolean) => void) | undefined
): { activate: (_event: MouseEvent, uri: string) => void } {
  return {
    activate: (_event: MouseEvent, uri: string) => {
      const trimmed = uri.trim();
      if (/^file:\/\//i.test(trimmed)) {
        const execRisk = isPotentiallyExecutableFile(trimmed);
        const handler = getRemoteFileLinkHandler();
        if (handler) {
          handler(trimmed, execRisk);
        } else if (!execRisk || window.confirm(`Open potentially executable remote file?\n${trimmed}`)) {
          window.open(trimmed, "_blank", "noopener,noreferrer");
        }
        return;
      }
      if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
        window.open(trimmed, "_blank", "noopener,noreferrer");
      }
    },
  };
}
