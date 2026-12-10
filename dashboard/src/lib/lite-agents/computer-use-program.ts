import { deflateSync } from "node:zlib";
import { CUA_LINUX_PROGRAM_PY, CUA_PROGRAM_PY, CUA_CAPTURE_PY, CUA_ACTION_PY } from "./computer-use-guest-py";
export { CUA_LINUX_PROGRAM_PY, CUA_PROGRAM_PY, CUA_CAPTURE_PY, CUA_ACTION_PY };

export type ComputerUseTargetKind = "cloud_computer" | "gvisor_sandbox" | "home_computer";

export type DesktopAction =
  | { type: "click" | "double_click" | "triple_click" | "right_click" | "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "open_url"; url: string }
  | { type: "wait"; ms: number };

export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  imageWidth?: number;
  imageHeight?: number;
}

export const CUA_JSON_PREFIX = "HIVRA_CUA_JSON ";
export const DEFAULT_MAX_WIDTH = 1280;
export const MAX_RAW_IMAGE_BYTES = 135_000;
export const GVISOR_MAX_RAW_IMAGE_BYTES = 42_000;
export const MAX_DATA_URL_CHARS = 240_000;
export const DATA_IMAGE_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
export const MAX_DESKTOP_STEPS = 8;
export const MAX_TOTAL_WAIT_MS = 8_000;
export const MAX_WAIT_AFTER_MS = 3_000;
export const MAX_BATCH_TEXT_BYTES = 2_400;

const MIN_MAX_WIDTH = 480;
const HARD_MAX_WIDTH = 1440;
const MAX_TYPE_CHARS = 1000;
const MIN_REGION_SIZE = 64;
export const MAX_COORD = 10_000;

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

function isDisallowedOpenHost(host: string): boolean {
  if (!host || host.endsWith(".") || host.includes("..")) return true;
  if (host.startsWith("[") || host.includes(":")) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  if (NUMERIC_OR_HEX_HOST.test(host)) return true;
  if (IPV4_LITERAL.test(host)) return true;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !l)) return true;
  return false;
}

function parseCoord(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  if (n < 0 || n > MAX_COORD) return null;
  return n;
}

export function normalizeSafeKeyCombo(raw: unknown): string | null {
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

export function parseSafeOpenUrl(raw: unknown): string | null {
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

export function parseDesktopAction(raw: unknown): { ok: true; action: DesktopAction } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_desktop_action" };
  }
  const rec = raw as Record<string, unknown>;
  const type = rec.type;
  if (
    type === "click" ||
    type === "double_click" ||
    type === "triple_click" ||
    type === "right_click" ||
    type === "move"
  ) {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    if (x === null || y === null) return { ok: false, error: "invalid_coordinates" };
    return { ok: true, action: { type, x, y } };
  }
  if (type === "drag") {
    const fromX = parseCoord(rec.fromX);
    const fromY = parseCoord(rec.fromY);
    const toX = parseCoord(rec.toX);
    const toY = parseCoord(rec.toY);
    if (fromX === null || fromY === null || toX === null || toY === null) {
      return { ok: false, error: "invalid_coordinates" };
    }
    return { ok: true, action: { type: "drag", fromX, fromY, toX, toY } };
  }
  if (type === "type") {
    if (typeof rec.text !== "string") return { ok: false, error: "invalid_text" };
    let clean = "";
    for (let i = 0; i < rec.text.length; i += 1) {
      const code = rec.text.charCodeAt(i);
      if (code === 9 || code === 10 || code >= 32) clean += rec.text[i];
    }
    if (!clean || clean.length > MAX_TYPE_CHARS || Buffer.byteLength(clean, "utf8") > MAX_BATCH_TEXT_BYTES) {
      return { ok: false, error: "invalid_text" };
    }
    return { ok: true, action: { type: "type", text: clean } };
  }
  if (type === "key") {
    const keys = normalizeSafeKeyCombo(rec.keys);
    if (!keys) return { ok: false, error: "invalid_key_combo" };
    return { ok: true, action: { type: "key", keys } };
  }
  if (type === "scroll") {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    const dir = rec.direction;
    if (x === null || y === null) return { ok: false, error: "invalid_coordinates" };
    if (dir !== "up" && dir !== "down" && dir !== "left" && dir !== "right") {
      return { ok: false, error: "invalid_scroll_direction" };
    }
    const rawAmount = typeof rec.amount === "number" && Number.isFinite(rec.amount) ? Math.round(rec.amount) : 3;
    const amount = Math.min(20, Math.max(1, rawAmount));
    return { ok: true, action: { type: "scroll", x, y, direction: dir, amount } };
  }
  if (type === "open_url") {
    const url = parseSafeOpenUrl(rec.url);
    if (!url) return { ok: false, error: "invalid_url" };
    return { ok: true, action: { type: "open_url", url } };
  }
  if (type === "wait") {
    const rawMs = typeof rec.ms === "number" && Number.isFinite(rec.ms) ? Math.round(rec.ms) : 1000;
    const ms = Math.min(5000, Math.max(100, rawMs));
    return { ok: true, action: { type: "wait", ms } };
  }
  return { ok: false, error: "unsupported_desktop_action" };
}

export function parseDesktopSteps(
  rawAction: unknown,
  rawSteps: unknown,
): { ok: true; steps: DesktopAction[] } | { ok: false; error: string } {
  if (rawSteps !== undefined) {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_DESKTOP_STEPS) {
      return { ok: false, error: "invalid_desktop_steps" };
    }
    const steps: DesktopAction[] = [];
    let totalWaitMs = 0;
    let totalTextBytes = 0;
    for (const item of rawSteps) {
      const parsed = parseDesktopAction(item);
      if (!parsed.ok) return parsed;
      if (parsed.action.type === "wait") {
        totalWaitMs += parsed.action.ms;
        if (totalWaitMs > MAX_TOTAL_WAIT_MS) return { ok: false, error: "wait_budget_exceeded" };
      }
      if (parsed.action.type === "type") {
        totalTextBytes += Buffer.byteLength(parsed.action.text, "utf8");
        if (totalTextBytes > MAX_BATCH_TEXT_BYTES) return { ok: false, error: "batch_text_too_large" };
      }
      steps.push(parsed.action);
    }
    return { ok: true, steps };
  }
  const single = parseDesktopAction(rawAction);
  if (!single.ok) return single;
  return { ok: true, steps: [single.action] };
}

export function parseCaptureRegion(raw: unknown): CaptureRegion | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const x = parseCoord(rec.x);
  const y = parseCoord(rec.y);
  const width = parseCoord(rec.width);
  const height = parseCoord(rec.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < MIN_REGION_SIZE || height < MIN_REGION_SIZE) return null;
  const imageWidth =
    typeof rec.imageWidth === "number" && Number.isFinite(rec.imageWidth) && rec.imageWidth > 0 && rec.imageWidth <= MAX_COORD
      ? Math.round(rec.imageWidth)
      : undefined;
  const imageHeight =
    typeof rec.imageHeight === "number" && Number.isFinite(rec.imageHeight) && rec.imageHeight > 0 && rec.imageHeight <= MAX_COORD
      ? Math.round(rec.imageHeight)
      : undefined;
  return {
    x,
    y,
    width,
    height,
    ...(imageWidth ? { imageWidth } : {}),
    ...(imageHeight ? { imageHeight } : {}),
  };
}

export function parseWaitAfterMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return Math.min(MAX_WAIT_AFTER_MS, Math.max(0, Math.round(raw)));
}

export function parseTargetKind(raw: unknown): ComputerUseTargetKind | null {
  if (raw === "cloud_computer" || raw === "gvisor_sandbox" || raw === "home_computer") return raw;
  return null;
}

export function parseMaxWidth(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_WIDTH;
  return Math.min(HARD_MAX_WIDTH, Math.max(MIN_MAX_WIDTH, Math.round(raw)));
}

export function parseCuaGuestJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith(CUA_JSON_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(CUA_JSON_PREFIX.length));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}


function sliceUtf8Chunks(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (curBytes + chBytes > maxBytes && cur.length > 0) {
      chunks.push(cur);
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur.length > 0 || chunks.length === 0) chunks.push(cur);
  return chunks;
}

const B85_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

export function encodePythonB85(buf: Buffer): string {
  let out = "";
  const full = buf.length - (buf.length % 4);
  for (let i = 0; i < full; i += 4) {
    let v = buf.readUInt32BE(i);
    const c4 = v % 85;
    v = Math.floor(v / 85);
    const c3 = v % 85;
    v = Math.floor(v / 85);
    const c2 = v % 85;
    v = Math.floor(v / 85);
    const c1 = v % 85;
    v = Math.floor(v / 85);
    out += B85_ALPHABET[v] + B85_ALPHABET[c1] + B85_ALPHABET[c2] + B85_ALPHABET[c3] + B85_ALPHABET[c4];
  }
  const rem = buf.length - full;
  if (rem > 0) {
    const pad = Buffer.alloc(4);
    buf.copy(pad, 0, full);
    let v = pad.readUInt32BE(0);
    const chars = new Array<string>(5);
    for (let k = 4; k >= 0; k -= 1) {
      chars[k] = B85_ALPHABET[v % 85];
      v = Math.floor(v / 85);
    }
    out += chars.slice(0, rem + 1).join("");
  }
  return out;
}

export function buildGuestPythonArgv(script: string, payload: Record<string, unknown>): string[] {
  const payloadJson = JSON.stringify(payload);
  const chunkBytes = 3400;
  const compressedScript = encodePythonB85(deflateSync(Buffer.from(script, "utf8"), { level: 9 }));
  const compressedPayload = encodePythonB85(deflateSync(Buffer.from(payloadJson, "utf8"), { level: 9 }));
  const scriptChunks = sliceUtf8Chunks(compressedScript, chunkBytes);
  const payloadChunks = sliceUtf8Chunks(compressedPayload, chunkBytes);
  const nScript = scriptChunks.length;
  return [
    "python3",
    "-c",
    `import base64,sys,zlib;d=lambda s:zlib.decompress(base64.b85decode(s)).decode();n=${nScript};c=d("".join(sys.argv[1:1+n]));p=d("".join(sys.argv[1+n:]));sys.argv=[sys.argv[0],p];exec(c)`,
    ...scriptChunks,
    ...payloadChunks,
  ];
}
