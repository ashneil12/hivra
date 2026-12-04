export type WorkerComputerUseTargetKind = "cloud_computer" | "gvisor_sandbox" | "home_computer";

export type WorkerDesktopAction =
  | { type: "click" | "double_click" | "right_click" | "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "open_url"; url: string }
  | { type: "wait"; ms: number };

export interface CapturedScreenFrame {
  targetId: string;
  targetKind: WorkerComputerUseTargetKind;
  imageDataUrl: string;
  screenWidth: number;
  screenHeight: number;
  imageWidth: number;
  imageHeight: number;
  display: string;
  activeWindow?: string;
  bytes: number;
}

export interface ScreenFrameAttachment {
  kind: "image";
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes: number;
}

export const CUA_FRAME_MARKER = "[Live desktop screen frame ";
const INLINE_IMAGE_URL = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_FRAME_DATA_URL_CHARS = 240_000;
const MAX_COORD = 10_000;

const ALLOWED_MODIFIERS = new Set(["ctrl", "control", "alt", "shift", "super", "meta", "cmd", "command"]);
const ALLOWED_NAMED_KEYS = new Set([
  "Return",
  "Enter",
  "Escape",
  "Tab",
  "BackSpace",
  "Delete",
  "space",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "Page_Up",
  "Page_Down",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

const CANONICAL_KEYS: Record<string, string> = {
  return: "Return",
  enter: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  space: "space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
};

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".corp",
  ".svc",
  ".cluster.local",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
  ".vcap.me",
  ".traefik.me",
];

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_HOST = /^(?:0x[0-9a-f]+|\d+)$/i;

export const COMPUTER_USE_TOOLS = [
  {
    type: "function",
    function: {
      name: "see_screen",
      description:
        "Capture a live screenshot of the desktop on a connected Hivra cloud computer (or paired home computer with owner approval) so you can visually inspect windows, browsers, or apps. Always call list_computers first for a valid targetId and targetKind. Use the returned imageWidth and imageHeight pixel coordinates when calling drive_screen. Cloud computers capture directly; paired home computers pause for the owner's Approve click.",
      parameters: {
        type: "object",
        properties: {
          targetId: { type: "string", description: "Computer UUID from list_computers." },
          targetKind: {
            type: "string",
            enum: ["cloud_computer", "gvisor_sandbox", "home_computer"],
            description: "Target type from list_computers.",
          },
          maxWidth: {
            type: "number",
            description: "Optional max screenshot width in pixels (480 to 1440, default 1280).",
          },
          reason: {
            type: "string",
            description: "Short plain-English reason shown on the owner approval card for home computers.",
          },
        },
        required: ["targetId", "targetKind"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_screen",
      description:
        "Drive visual GUI computer use on a connected Hivra cloud computer (or paired home computer with owner approval): click, double_click, right_click, move, drag, type text, press keys, scroll, open a public http/https URL in the desktop browser, or wait. Coordinates (x, y) use the latest see_screen image's pixel space (pass imageWidth and imageHeight from that frame so scaling is exact). On cloud computers, captures a fresh screenshot right after acting by default; on paired home computers, defaults captureAfter=false unless requested (disclosed on the approval card) and always pauses for owner approval.",
      parameters: {
        type: "object",
        properties: {
          targetId: { type: "string", description: "Computer UUID from list_computers." },
          targetKind: {
            type: "string",
            enum: ["cloud_computer", "gvisor_sandbox", "home_computer"],
            description: "Target type from list_computers.",
          },
          action: {
            type: "string",
            enum: [
              "click",
              "double_click",
              "right_click",
              "move",
              "drag",
              "type",
              "key",
              "scroll",
              "open_url",
              "wait",
            ],
            description: "GUI action to perform on the target computer.",
          },
          x: { type: "number", description: "Horizontal pixel coordinate in the latest screenshot." },
          y: { type: "number", description: "Vertical pixel coordinate in the latest screenshot." },
          fromX: { type: "number", description: "Drag start X coordinate." },
          fromY: { type: "number", description: "Drag start Y coordinate." },
          toX: { type: "number", description: "Drag end X coordinate." },
          toY: { type: "number", description: "Drag end Y coordinate." },
          text: { type: "string", description: "Text to type for action='type'." },
          keys: {
            type: "string",
            description: "Key or hotkey for action='key' (e.g. 'Return', 'Escape', 'Tab', 'ctrl+l', 'super+c').",
          },
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right"],
            description: "Scroll direction for action='scroll'.",
          },
          amount: { type: "number", description: "Scroll ticks (1-20, default 3)." },
          url: { type: "string", description: "Public http:// or https:// URL for action='open_url'." },
          ms: { type: "number", description: "Milliseconds to wait for action='wait' (100-5000)." },
          imageWidth: {
            type: "number",
            description: "imageWidth from the latest screenshot so coordinates map accurately to screen resolution.",
          },
          imageHeight: {
            type: "number",
            description: "imageHeight from the latest screenshot so coordinates map accurately to screen resolution.",
          },
          captureAfter: {
            type: "boolean",
            description: "Whether to return a fresh screenshot right after acting (default true on cloud computers, false on home computers).",
          },
          reason: {
            type: "string",
            description: "Short plain-English summary shown on the approval card for home computers.",
          },
        },
        required: ["targetId", "targetKind", "action"],
      },
    },
  },
] as const;

function parseCoord(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  if (n < 0 || n > MAX_COORD) return null;
  return n;
}

function isDisallowedOpenHost(host: string): boolean {
  if (!host || host.endsWith(".") || host.includes("..")) return true;
  if (host.startsWith("[") || host.includes(":")) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  if (NUMERIC_OR_HEX_HOST.test(host) || IPV4_LITERAL.test(host)) return true;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !l)) return true;
  return false;
}

function normalizeWorkerKeyCombo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const parts = trimmed.split("+").map((p) => p.trim());
  if (parts.length === 0 || parts.length > 4 || parts.some((p) => !p)) return null;
  const out: string[] = [];
  const seenMods = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const lower = part.toLowerCase();
    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (!ALLOWED_MODIFIERS.has(lower)) return null;
      const canonMod =
        lower === "control"
          ? "ctrl"
          : lower === "command" || lower === "cmd" || lower === "meta"
            ? "super"
            : lower;
      if (seenMods.has(canonMod)) return null;
      seenMods.add(canonMod);
      out.push(canonMod);
      continue;
    }
    if (CANONICAL_KEYS[lower]) {
      out.push(CANONICAL_KEYS[lower]);
    } else if (/^f(?:[1-9]|1[0-2])$/i.test(part)) {
      out.push(part.toUpperCase());
    } else if (ALLOWED_NAMED_KEYS.has(part)) {
      out.push(part);
    } else if (/^[A-Za-z0-9]$/.test(part)) {
      out.push(part.toLowerCase());
    } else {
      return null;
    }
  }
  return out.join("+");
}

function parseWorkerSafeOpenUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000 || /[\r\n\u0000]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    if (isDisallowedOpenHost(parsed.hostname.toLowerCase())) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseWorkerTargetKind(raw: unknown): WorkerComputerUseTargetKind | null {
  if (raw === "cloud_computer" || raw === "gvisor_sandbox" || raw === "home_computer") return raw;
  return null;
}

export function parseWorkerDesktopAction(
  args: Record<string, unknown>,
): { ok: true; action: WorkerDesktopAction } | { ok: false; error: string } {
  const type = args.action;
  if (type === "click" || type === "double_click" || type === "right_click" || type === "move") {
    const x = parseCoord(args.x);
    const y = parseCoord(args.y);
    if (x === null || y === null) return { ok: false, error: "x and y coordinates are required (0..10000)" };
    return { ok: true, action: { type, x, y } };
  }
  if (type === "drag") {
    const fromX = parseCoord(args.fromX);
    const fromY = parseCoord(args.fromY);
    const toX = parseCoord(args.toX);
    const toY = parseCoord(args.toY);
    if (fromX === null || fromY === null || toX === null || toY === null) {
      return { ok: false, error: "fromX, fromY, toX, and toY coordinates are required for drag" };
    }
    return { ok: true, action: { type: "drag", fromX, fromY, toX, toY } };
  }
  if (type === "type") {
    if (typeof args.text !== "string") return { ok: false, error: "non-empty text (<= 1000 chars) is required for type" };
    let clean = "";
    for (let i = 0; i < args.text.length; i += 1) {
      const code = args.text.charCodeAt(i);
      if (code === 9 || code === 10 || code >= 32) clean += args.text[i];
    }
    if (!clean || clean.length > 1000) return { ok: false, error: "non-empty text (<= 1000 chars) is required for type" };
    return { ok: true, action: { type: "type", text: clean } };
  }
  if (type === "key") {
    const keys = normalizeWorkerKeyCombo(args.keys);
    if (!keys) return { ok: false, error: "valid key combo (e.g. 'Return', 'Escape', 'ctrl+l') is required" };
    return { ok: true, action: { type: "key", keys } };
  }
  if (type === "scroll") {
    const x = parseCoord(args.x);
    const y = parseCoord(args.y);
    const dir = args.direction;
    if (x === null || y === null) return { ok: false, error: "x and y coordinates are required for scroll" };
    if (dir !== "up" && dir !== "down" && dir !== "left" && dir !== "right") {
      return { ok: false, error: "direction must be up, down, left, or right" };
    }
    const rawAmount = typeof args.amount === "number" && Number.isFinite(args.amount) ? Math.round(args.amount) : 3;
    return { ok: true, action: { type: "scroll", x, y, direction: dir, amount: Math.min(20, Math.max(1, rawAmount)) } };
  }
  if (type === "open_url") {
    const url = parseWorkerSafeOpenUrl(args.url);
    if (!url) return { ok: false, error: "valid public http:// or https:// url without credentials is required" };
    return { ok: true, action: { type: "open_url", url } };
  }
  if (type === "wait") {
    const rawMs = typeof args.ms === "number" && Number.isFinite(args.ms) ? Math.round(args.ms) : 1000;
    return { ok: true, action: { type: "wait", ms: Math.min(5000, Math.max(100, rawMs)) } };
  }
  return { ok: false, error: "unsupported action; use click, double_click, right_click, move, drag, type, key, scroll, open_url, or wait" };
}

export function summarizeDesktopAction(action: WorkerDesktopAction): string {
  switch (action.type) {
    case "click":
      return `Click (${action.x}, ${action.y})`;
    case "double_click":
      return `Double-click (${action.x}, ${action.y})`;
    case "right_click":
      return `Right-click (${action.x}, ${action.y})`;
    case "move":
      return `Move pointer to (${action.x}, ${action.y})`;
    case "drag":
      return `Drag (${action.fromX}, ${action.fromY}) to (${action.toX}, ${action.toY})`;
    case "type": {
      const preview = action.text.replace(/\s+/g, " ").slice(0, 48);
      return `Type "${preview}${action.text.length > 48 ? "…" : ""}"`;
    }
    case "key":
      return `Press ${action.keys}`;
    case "scroll":
      return `Scroll ${action.direction} at (${action.x}, ${action.y})`;
    case "open_url": {
      try {
        const u = new URL(action.url);
        const pathPreview = u.pathname.length > 36 ? `${u.pathname.slice(0, 36)}…` : u.pathname;
        return `Open ${u.origin}${pathPreview}`;
      } catch {
        return `Open ${action.url.slice(0, 80)}`;
      }
    }
    case "wait":
      return `Wait ${action.ms}ms`;
  }
}

export function extractScreenFrame(
  raw: Record<string, unknown>,
  targetId: string,
  targetKind: WorkerComputerUseTargetKind,
): CapturedScreenFrame | null {
  const imageDataUrl = typeof raw.imageDataUrl === "string" ? raw.imageDataUrl : "";
  if (
    !imageDataUrl ||
    imageDataUrl.length > MAX_FRAME_DATA_URL_CHARS ||
    !INLINE_IMAGE_URL.test(imageDataUrl)
  ) {
    return null;
  }
  const screenWidth = typeof raw.screenWidth === "number" && Number.isFinite(raw.screenWidth) ? Math.max(0, Math.round(raw.screenWidth)) : 0;
  const screenHeight = typeof raw.screenHeight === "number" && Number.isFinite(raw.screenHeight) ? Math.max(0, Math.round(raw.screenHeight)) : 0;
  const imageWidth = typeof raw.imageWidth === "number" && Number.isFinite(raw.imageWidth) ? Math.max(0, Math.round(raw.imageWidth)) : screenWidth;
  const imageHeight = typeof raw.imageHeight === "number" && Number.isFinite(raw.imageHeight) ? Math.max(0, Math.round(raw.imageHeight)) : screenHeight;
  const display = typeof raw.display === "string" && raw.display ? raw.display : "desktop";
  const activeWindow = typeof raw.activeWindow === "string" && raw.activeWindow.trim() ? raw.activeWindow.trim().slice(0, 120) : undefined;
  const bytes = typeof raw.bytes === "number" && Number.isFinite(raw.bytes) ? Math.max(0, Math.round(raw.bytes)) : Math.round((imageDataUrl.length * 3) / 4);
  return {
    targetId,
    targetKind,
    imageDataUrl,
    screenWidth,
    screenHeight,
    imageWidth,
    imageHeight,
    display,
    ...(activeWindow ? { activeWindow } : {}),
    bytes,
  };
}

export function frameToAttachment(frame: CapturedScreenFrame): ScreenFrameAttachment {
  const lowerPrefix = frame.imageDataUrl.slice(0, 24).toLowerCase();
  if (lowerPrefix.startsWith("data:image/png;")) {
    return { kind: "image", name: "screen.png", mimeType: "image/png", dataUrl: frame.imageDataUrl, sizeBytes: frame.bytes };
  }
  if (lowerPrefix.startsWith("data:image/webp;")) {
    return { kind: "image", name: "screen.webp", mimeType: "image/webp", dataUrl: frame.imageDataUrl, sizeBytes: frame.bytes };
  }
  return { kind: "image", name: "screen.jpg", mimeType: "image/jpeg", dataUrl: frame.imageDataUrl, sizeBytes: frame.bytes };
}

function isSyntheticVisionFrameMessage(msg: { role: string; content: unknown }): boolean {
  if (msg.role !== "user" || !Array.isArray(msg.content)) return false;
  const first = msg.content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" && typeof first.text === "string" && first.text.startsWith(CUA_FRAME_MARKER);
}

export function removeStaleVisionFramesInMessages(
  messages: Array<{ role: string; content: unknown }>,
): void {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isSyntheticVisionFrameMessage(messages[i])) {
      messages.splice(i, 1);
    }
  }
}

export function replaceVisionFramesForCheckpoint(
  messages: Array<{ role: string; content: unknown }>,
): void {
  let keptOneNotice = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isSyntheticVisionFrameMessage(messages[i])) continue;
    if (!keptOneNotice) {
      messages[i].content = "[Desktop screen frame from before pause omitted — call see_screen to view the current screen before clicking.]";
      keptOneNotice = true;
    } else {
      messages.splice(i, 1);
    }
  }
}

export function buildVisionFrameMessage(frame: CapturedScreenFrame): {
  role: "user";
  content: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
} {
  const windowSuffix = frame.activeWindow ? `, active window: "${frame.activeWindow}"` : "";
  const dimsText =
    frame.imageWidth > 0 && frame.imageHeight > 0
      ? `image ${frame.imageWidth}x${frame.imageHeight} (screen ${frame.screenWidth || frame.imageWidth}x${frame.screenHeight || frame.imageHeight})`
      : "dimensions unknown";
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${CUA_FRAME_MARKER}from ${frame.targetKind} ${frame.targetId} (${frame.display}, ${dimsText}${windowSuffix}). When calling drive_screen, pass pixel coordinates in this image's ${frame.imageWidth}x${frame.imageHeight} space along with imageWidth=${frame.imageWidth} and imageHeight=${frame.imageHeight}.]`,
      },
      { type: "image_url", image_url: { url: frame.imageDataUrl } },
    ],
  };
}
