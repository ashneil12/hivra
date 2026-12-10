export type WorkerComputerUseTargetKind = "cloud_computer" | "gvisor_sandbox" | "home_computer";

export type WorkerDesktopAction =
  | { type: "click" | "double_click" | "triple_click" | "right_click" | "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "open_url"; url: string }
  | { type: "wait"; ms: number };

export interface WorkerCaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  imageWidth?: number;
  imageHeight?: number;
}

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
  frameHash?: string;
  cropOriginX?: number;
  cropOriginY?: number;
  cropWidth?: number;
  cropHeight?: number;
}

export interface TargetFrameState {
  imageWidth: number;
  imageHeight: number;
  screenWidth: number;
  screenHeight: number;
  frameHash?: string;
  unchangedStreak: number;
}

export type PendingHomeCuaCall =
  | {
      kind: "computer_see";
      toolCallId: string;
      targetId: string;
      maxWidth?: number;
      region?: WorkerCaptureRegion;
      title: string;
      approvalSummary: string;
    }
  | {
      kind: "computer_action";
      toolCallId: string;
      targetId: string;
      steps: WorkerDesktopAction[];
      imageWidth?: number;
      imageHeight?: number;
      captureAfter: boolean;
      waitAfterMs?: number;
      maxWidth?: number;
      title: string;
      approvalSummary: string;
    };

export interface ScreenFrameAttachment {
  kind: "image";
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes: number;
}

export const CUA_FRAME_MARKER = "[Live desktop screen frame ";
export const MAX_WORKER_DESKTOP_STEPS = 8;
const MAX_TOTAL_WAIT_MS = 8_000;
const MAX_WAIT_AFTER_MS = 3_000;
const MAX_BATCH_TEXT_BYTES = 2_400;
const MIN_REGION_SIZE = 64;
const INLINE_IMAGE_URL = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_FRAME_DATA_URL_CHARS = 240_000;
const MAX_COORD = 10_000;
const utf8Encoder = new TextEncoder();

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

const STEP_ACTION_ENUM = [
  "click",
  "double_click",
  "triple_click",
  "right_click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
  "open_url",
  "wait",
] as const;

export const COMPUTER_USE_TOOLS = [
  {
    type: "function",
    function: {
      name: "see_screen",
      description:
        "Capture a live screenshot of the desktop on a connected Hivra cloud computer (or paired home computer once approved) so you can visually inspect windows, browsers, or apps. Call list_computers first for targetId and targetKind. Optional region zooms cleanly into a small area (x, y, width, height in the latest full frame) when buttons or text are tiny.",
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
          region: {
            type: "object",
            description: "Optional high-resolution crop in latest full-frame coordinates for reading small text or controls.",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
            },
            required: ["x", "y", "width", "height"],
          },
          reason: {
            type: "string",
            description: "Short plain-English reason shown on the live task bar or home approval card.",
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
        "Drive visual GUI computer use on a connected Hivra cloud computer (or paired home computer once approved) in a single fast round trip that runs the action(s) and returns a fresh screenshot. Prefer batching deterministic UI chains into `steps` (up to 8 actions, e.g. click input -> key 'ctrl+a' -> type text -> key 'Return') instead of 1 action per turn. Coordinates use the latest full-screen image space (dimensions are remembered automatically, or pass imageWidth/imageHeight). Check `screenChanged` in the response before repeating an action.",
      parameters: {
        type: "object",
        properties: {
          targetId: { type: "string", description: "Computer UUID from list_computers." },
          targetKind: {
            type: "string",
            enum: ["cloud_computer", "gvisor_sandbox", "home_computer"],
            description: "Target type from list_computers.",
          },
          steps: {
            type: "array",
            description:
              "Preferred for multi-step UI sequences (1 to 8 atomic steps executed sequentially in one trip, followed by a single screenshot). Each step uses `type` plus its action fields.",
            items: {
              type: "object",
              properties: {
                type: { type: "string", enum: [...STEP_ACTION_ENUM] },
                x: { type: "number" },
                y: { type: "number" },
                fromX: { type: "number" },
                fromY: { type: "number" },
                toX: { type: "number" },
                toY: { type: "number" },
                text: { type: "string" },
                keys: { type: "string" },
                direction: { type: "string", enum: ["up", "down", "left", "right"] },
                amount: { type: "number" },
                url: { type: "string" },
                ms: { type: "number" },
              },
              required: ["type"],
            },
          },
          action: {
            type: "string",
            enum: [...STEP_ACTION_ENUM],
            description: "Single GUI action when not passing `steps`.",
          },
          x: { type: "number", description: "Horizontal pixel coordinate in the latest screenshot." },
          y: { type: "number", description: "Vertical pixel coordinate in the latest screenshot." },
          fromX: { type: "number", description: "Drag start X coordinate." },
          fromY: { type: "number", description: "Drag start Y coordinate." },
          toX: { type: "number", description: "Drag end X coordinate." },
          toY: { type: "number", description: "Drag end Y coordinate." },
          text: { type: "string", description: "Text to type for action='type' (supports multiline & Unicode)." },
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
          waitAfterMs: {
            type: "number",
            description: "Optional settle wait in ms (0-3000) after the final step before capturing the fresh screenshot.",
          },
          imageWidth: {
            type: "number",
            description: "Optional imageWidth from the latest screenshot (auto-filled when omitted).",
          },
          imageHeight: {
            type: "number",
            description: "Optional imageHeight from the latest screenshot (auto-filled when omitted).",
          },
          captureAfter: {
            type: "boolean",
            description:
              "Whether to return a fresh screenshot right after acting (default true on cloud computers and active home sessions; false on single-shot ungranted home approvals unless requested).",
          },
          reason: {
            type: "string",
            description: "Short plain-English summary shown on the live task pill or home approval card.",
          },
        },
        required: ["targetId", "targetKind"],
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

export function parseWorkerWaitAfterMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return Math.min(MAX_WAIT_AFTER_MS, Math.max(0, Math.round(raw)));
}

export function parseWorkerCaptureRegion(raw: unknown): WorkerCaptureRegion | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const x = parseCoord(rec.x);
  const y = parseCoord(rec.y);
  const width = parseCoord(rec.width);
  const height = parseCoord(rec.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < MIN_REGION_SIZE || height < MIN_REGION_SIZE) return null;
  return { x, y, width, height };
}

function parseActionRecord(
  rec: Record<string, unknown>,
  typeField: "action" | "type",
): { ok: true; action: WorkerDesktopAction } | { ok: false; error: string } {
  const type = rec[typeField] ?? (typeField === "type" ? rec.action : rec.type);
  if (
    type === "click" ||
    type === "double_click" ||
    type === "triple_click" ||
    type === "right_click" ||
    type === "move"
  ) {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    if (x === null || y === null) return { ok: false, error: "x and y coordinates are required (0..10000)" };
    return { ok: true, action: { type, x, y } };
  }
  if (type === "drag") {
    const fromX = parseCoord(rec.fromX);
    const fromY = parseCoord(rec.fromY);
    const toX = parseCoord(rec.toX);
    const toY = parseCoord(rec.toY);
    if (fromX === null || fromY === null || toX === null || toY === null) {
      return { ok: false, error: "fromX, fromY, toX, and toY coordinates are required for drag" };
    }
    return { ok: true, action: { type: "drag", fromX, fromY, toX, toY } };
  }
  if (type === "type") {
    if (typeof rec.text !== "string") return { ok: false, error: "non-empty text (<= 1000 chars) is required for type" };
    let clean = "";
    for (let i = 0; i < rec.text.length; i += 1) {
      const code = rec.text.charCodeAt(i);
      if (code === 9 || code === 10 || code >= 32) clean += rec.text[i];
    }
    if (!clean || clean.length > 1000 || utf8Encoder.encode(clean).length > MAX_BATCH_TEXT_BYTES) {
      return { ok: false, error: "non-empty text (<= 1000 chars) is required for type" };
    }
    return { ok: true, action: { type: "type", text: clean } };
  }
  if (type === "key") {
    const keys = normalizeWorkerKeyCombo(rec.keys);
    if (!keys) return { ok: false, error: "valid key combo (e.g. 'Return', 'Escape', 'ctrl+l') is required" };
    return { ok: true, action: { type: "key", keys } };
  }
  if (type === "scroll") {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    const dir = rec.direction;
    if (x === null || y === null) return { ok: false, error: "x and y coordinates are required for scroll" };
    if (dir !== "up" && dir !== "down" && dir !== "left" && dir !== "right") {
      return { ok: false, error: "direction must be up, down, left, or right" };
    }
    const rawAmount = typeof rec.amount === "number" && Number.isFinite(rec.amount) ? Math.round(rec.amount) : 3;
    return { ok: true, action: { type: "scroll", x, y, direction: dir, amount: Math.min(20, Math.max(1, rawAmount)) } };
  }
  if (type === "open_url") {
    const url = parseWorkerSafeOpenUrl(rec.url);
    if (!url) return { ok: false, error: "valid public http:// or https:// url without credentials is required" };
    return { ok: true, action: { type: "open_url", url } };
  }
  if (type === "wait") {
    const rawMs = typeof rec.ms === "number" && Number.isFinite(rec.ms) ? Math.round(rec.ms) : 1000;
    return { ok: true, action: { type: "wait", ms: Math.min(5000, Math.max(100, rawMs)) } };
  }
  return {
    ok: false,
    error: "unsupported action; use click, double_click, triple_click, right_click, move, drag, type, key, scroll, open_url, or wait",
  };
}

export function parseWorkerDesktopAction(
  args: Record<string, unknown>,
): { ok: true; action: WorkerDesktopAction } | { ok: false; error: string } {
  return parseActionRecord(args, "action");
}

export function parseWorkerDesktopSteps(
  args: Record<string, unknown>,
): { ok: true; steps: WorkerDesktopAction[] } | { ok: false; error: string } {
  if (args.steps !== undefined) {
    if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > MAX_WORKER_DESKTOP_STEPS) {
      return { ok: false, error: `steps must contain 1 to ${MAX_WORKER_DESKTOP_STEPS} actions` };
    }
    const steps: WorkerDesktopAction[] = [];
    let totalWaitMs = 0;
    let totalTextBytes = 0;
    for (const item of args.steps) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "each step must be an object with a valid type" };
      }
      const parsed = parseActionRecord(item as Record<string, unknown>, "type");
      if (!parsed.ok) return parsed;
      if (parsed.action.type === "wait") {
        totalWaitMs += parsed.action.ms;
        if (totalWaitMs > MAX_TOTAL_WAIT_MS) {
          return { ok: false, error: `total wait across steps cannot exceed ${MAX_TOTAL_WAIT_MS}ms` };
        }
      }
      if (parsed.action.type === "type") {
        totalTextBytes += utf8Encoder.encode(parsed.action.text).length;
        if (totalTextBytes > MAX_BATCH_TEXT_BYTES) {
          return { ok: false, error: `total typed text across steps cannot exceed ${MAX_BATCH_TEXT_BYTES} UTF-8 bytes` };
        }
      }
      steps.push(parsed.action);
    }
    return { ok: true, steps };
  }
  const single = parseWorkerDesktopAction(args);
  if (!single.ok) return single;
  return { ok: true, steps: [single.action] };
}

export function summarizeDesktopAction(action: WorkerDesktopAction): string {
  switch (action.type) {
    case "click":
      return `Click (${action.x}, ${action.y})`;
    case "double_click":
      return `Double-click (${action.x}, ${action.y})`;
    case "triple_click":
      return `Triple-click (${action.x}, ${action.y})`;
    case "right_click":
      return `Right-click (${action.x}, ${action.y})`;
    case "move":
      return `Move pointer to (${action.x}, ${action.y})`;
    case "drag":
      return `Drag (${action.fromX}, ${action.fromY}) to (${action.toX}, ${action.toY})`;
    case "type": {
      const preview = action.text.replace(/\s+/g, " ").slice(0, 40);
      return `Type "${preview}${action.text.length > 40 ? "…" : ""}"`;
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

export function summarizeDesktopSteps(steps: WorkerDesktopAction[]): string {
  if (steps.length === 0) return "Desktop action";
  if (steps.length === 1) return summarizeDesktopAction(steps[0]);
  const first = summarizeDesktopAction(steps[0]);
  const last = summarizeDesktopAction(steps[steps.length - 1]);
  if (steps.length === 2) return `${first}, then ${last.toLowerCase()}`;
  return `${steps.length} steps: ${first} → ${last}`;
}

export function formatHumanToolProgress(toolName: string, rawArgs: string | undefined): string {
  let args: Record<string, unknown> = {};
  if (rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
  }
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 64) : "";
  switch (toolName) {
    case "see_screen":
      if (reason) return reason;
      return args.region ? "Zooming in on screen" : "Viewing desktop screen";
    case "drive_screen": {
      if (reason) return reason;
      const parsed = parseWorkerDesktopSteps(args);
      if (parsed.ok) return summarizeDesktopSteps(parsed.steps).slice(0, 72);
      return "Driving desktop";
    }
    case "list_computers":
      return "Checking computers";
    case "ensure_sandbox":
      return "Preparing cloud sandbox";
    case "start_cloud_computer":
      return "Starting cloud computer";
    case "run_command":
      return reason || "Running command";
    case "start_background_job":
      return reason || "Starting background job";
    case "check_background_job":
      return "Checking background job";
    case "delegate_coding_agent":
      return "Running coding agent";
    case "web_search":
      return typeof args.query === "string" && args.query.trim()
        ? `Searching "${args.query.trim().slice(0, 44)}"`
        : "Searching the web";
    case "run_app_action":
      return "Using connected app";
    case "search_app_tools":
    case "list_connected_apps":
      return "Checking connected apps";
    case "remember":
      return "Saving note";
    default:
      return toolName.replace(/_/g, " ");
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
  const screenWidth =
    typeof raw.screenWidth === "number" && Number.isFinite(raw.screenWidth) ? Math.max(0, Math.round(raw.screenWidth)) : 0;
  const screenHeight =
    typeof raw.screenHeight === "number" && Number.isFinite(raw.screenHeight) ? Math.max(0, Math.round(raw.screenHeight)) : 0;
  const imageWidth =
    typeof raw.imageWidth === "number" && Number.isFinite(raw.imageWidth) ? Math.max(0, Math.round(raw.imageWidth)) : screenWidth;
  const imageHeight =
    typeof raw.imageHeight === "number" && Number.isFinite(raw.imageHeight) ? Math.max(0, Math.round(raw.imageHeight)) : screenHeight;
  const display = typeof raw.display === "string" && raw.display ? raw.display : "desktop";
  const activeWindow =
    typeof raw.activeWindow === "string" && raw.activeWindow.trim() ? raw.activeWindow.trim().slice(0, 120) : undefined;
  const bytes =
    typeof raw.bytes === "number" && Number.isFinite(raw.bytes)
      ? Math.max(0, Math.round(raw.bytes))
      : Math.round((imageDataUrl.length * 3) / 4);
  const frameHash =
    typeof raw.frameHash === "string" && /^[a-f0-9]{8,64}$/i.test(raw.frameHash) ? raw.frameHash.toLowerCase() : undefined;
  const cropOriginX =
    typeof raw.cropOriginX === "number" && Number.isFinite(raw.cropOriginX) ? Math.max(0, Math.round(raw.cropOriginX)) : undefined;
  const cropOriginY =
    typeof raw.cropOriginY === "number" && Number.isFinite(raw.cropOriginY) ? Math.max(0, Math.round(raw.cropOriginY)) : undefined;
  const cropWidth =
    typeof raw.cropWidth === "number" && Number.isFinite(raw.cropWidth) && raw.cropWidth > 0 ? Math.round(raw.cropWidth) : undefined;
  const cropHeight =
    typeof raw.cropHeight === "number" && Number.isFinite(raw.cropHeight) && raw.cropHeight > 0 ? Math.round(raw.cropHeight) : undefined;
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
    ...(frameHash ? { frameHash } : {}),
    ...(cropOriginX !== undefined && cropOriginY !== undefined && cropWidth && cropHeight
      ? { cropOriginX, cropOriginY, cropWidth, cropHeight }
      : {}),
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
  const first = msg.content[0];
  return (
    Boolean(first) &&
    typeof first === "object" &&
    (first as { type?: unknown }).type === "text" &&
    typeof (first as { text?: unknown }).text === "string" &&
    ((first as { text: string }).text.startsWith(CUA_FRAME_MARKER))
  );
}

export function removeStaleVisionFramesInMessages<T extends { role: string; content: unknown }>(messages: T[]): boolean {
  let removed = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isSyntheticVisionFrameMessage(messages[i])) {
      messages.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

export function replaceVisionFramesForCheckpoint<T extends { role: string; content: unknown }>(messages: T[]): T[] {
  return messages.map((msg) => {
    if (!isSyntheticVisionFrameMessage(msg)) return msg;
    const first = (msg.content as Array<{ type: string; text?: string }>)[0];
    return { ...msg, content: first?.text || "[Earlier desktop screen frame omitted from checkpoint]" };
  });
}

export function describeDisplayPlatformHint(display: string): string {
  const lower = String(display || "").toLowerCase();
  if (lower.startsWith("windows:")) {
    return " Windows desktop: use ctrl+c/v/l/a/w shortcuts (never super+l, which locks Windows).";
  }
  if (lower.startsWith("wayland:")) {
    return " Linux Wayland desktop: use ctrl+c/v/l/a/w shortcuts.";
  }
  if (lower.startsWith("x11:")) {
    return " Linux X11 desktop: use ctrl+c/v/l/a/w shortcuts.";
  }
  if (lower.startsWith("macos:")) {
    return " macOS desktop: use super+c/v/l/a/w (Cmd) shortcuts.";
  }
  return "";
}

export function buildVisionFrameMessage(
  frame: CapturedScreenFrame,
  options?: { unchangedNote?: string },
): {
  role: "user";
  content: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
} {
  const windowLabel = frame.activeWindow ? `, active window: ${frame.activeWindow}` : "";
  const platformHint = describeDisplayPlatformHint(frame.display);
  const cropLabel =
    frame.cropOriginX !== undefined &&
    frame.cropOriginY !== undefined &&
    frame.cropWidth &&
    frame.cropHeight
      ? ` ZOOMED CROP of logical screen rect (${frame.cropOriginX}, ${frame.cropOriginY}, ${frame.cropWidth}x${frame.cropHeight}) out of ${frame.screenWidth}x${frame.screenHeight}. To click inside this crop, compute screen coordinates (cropOriginX + localX*cropWidth/${frame.imageWidth}, cropOriginY + localY*cropHeight/${frame.imageHeight}) and pass imageWidth: ${frame.screenWidth}, imageHeight: ${frame.screenHeight} to drive_screen.`
      : ` Use coordinates in 0..${frame.imageWidth} x 0..${frame.imageHeight} when calling drive_screen.`;
  const noteSuffix = options?.unchangedNote ? ` ${options.unchangedNote}` : "";
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${CUA_FRAME_MARKER}from ${frame.targetKind} (${frame.display}, image ${frame.imageWidth}x${frame.imageHeight}, screen ${frame.screenWidth}x${frame.screenHeight}${windowLabel}).${cropLabel}${platformHint}${noteSuffix}]`,
      },
      {
        type: "image_url",
        image_url: { url: frame.imageDataUrl },
      },
    ],
  };
}
