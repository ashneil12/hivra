import { buildWindowsWarmWorkerScript } from "./windows-warm-script.mjs";
import { parseJsonLineWorkerMessage, PersistentJsonLineTransport } from "./warm-transport.mjs";

export function parseWindowsWarmWorkerLine(line) {
  return parseJsonLineWorkerMessage(line);
}

export class PersistentWindowsPowerShellTransport extends PersistentJsonLineTransport {
  constructor() {
    super({
      label: "Windows CUA worker",
      idleTtlMs: 120_000,
      startupTimeoutMs: 15_000,
      maxBufChars: 32 * 1024 * 1024,
      parseLine: parseWindowsWarmWorkerLine,
      resolveLaunch: async () => {
        const encoded = Buffer.from(buildWindowsWarmWorkerScript(), "utf16le").toString("base64");
        return {
          command: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
          options: { windowsHide: true },
        };
      },
    });
  }
}

const WIN_MOD_MAP = {
  ctrl: 0x11, control: 0x11, alt: 0x12, option: 0x12, opt: 0x12,
  shift: 0x10, cmd: 0x5b, command: 0x5b, super: 0x5b, meta: 0x5b, win: 0x5b,
};

const WIN_MODERN_UI_APPS = new Set([
  "chrome", "msedge", "brave", "arc", "opera", "vivaldi", "firefox",
  "code", "cursor", "windsurf", "slack", "discord", "teams", "ms-teams",
  "notion", "obsidian", "spotify", "windowsterminal", "wt", "electron", "applicationframehost",
]);

export function isModernWindowsUiApp(appName, bundleId) {
  const a = String(appName || "").trim().toLowerCase().replace(/\.exe$/, "");
  const b = String(bundleId || "").trim().toLowerCase().replace(/\.exe$/, "");
  return WIN_MODERN_UI_APPS.has(a) || WIN_MODERN_UI_APPS.has(b);
}

export function parseWindowsModifierVks(modifiers) {
  if (!modifiers || modifiers.length === 0) return [];
  const out = [];
  for (const m of modifiers) {
    const vk = WIN_MOD_MAP[String(m).trim().toLowerCase()];
    if (vk && !out.includes(vk)) out.push(vk);
  }
  return out;
}

export function windowsVirtualKey(combo) {
  const key = String(combo || "").split("+").pop()?.trim().toLowerCase() ?? "";
  const map = {
    return: 0x0d, enter: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b,
    space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28,
    home: 0x24, end: 0x23, pageup: 0x21, page_up: 0x21, pagedown: 0x22, page_down: 0x22,
    "-": 0xbd, minus: 0xbd, "=": 0xbb, equal: 0xbb, plus: 0xbb,
    "[": 0xdb, "]": 0xdd, "\\": 0xdc, ";": 0xba, "'": 0xde, ",": 0xbc, ".": 0xbe, "/": 0xbf, "`": 0xc0,
  };
  if (map[key]) return map[key];
  const fnMatch = key.match(/^f([1-9]|1[0-2])$/);
  if (fnMatch) return 0x6f + Number(fnMatch[1]);
  if (key.length === 1 && /[a-z0-9]/.test(key)) return key.toUpperCase().charCodeAt(0);
  throw new Error(`Unrecognized Windows virtual key: "${combo}".`);
}

export function parseWindowsKeyCombo(combo, extraModifiers) {
  const parts = String(combo || "").split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const modVks = parseWindowsModifierVks(extraModifiers);
  let mainKey = String(combo || "").trim().toLowerCase();
  if (parts.length > 1) {
    for (let i = 0; i < parts.length - 1; i++) {
      const mv = WIN_MOD_MAP[parts[i]];
      if (mv && !modVks.includes(mv)) modVks.push(mv);
    }
    mainKey = parts[parts.length - 1] ?? "";
  }
  return { vk: windowsVirtualKey(mainKey), modVks };
}
