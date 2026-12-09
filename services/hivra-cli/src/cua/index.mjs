import { createHash } from "node:crypto";
import { LinuxCuaBackend } from "./linux.mjs";
import { MacOSCuaBackend } from "./macos.mjs";
import { enforceCuaWindowSafety, isSensitiveBlockedWindow } from "./policy.mjs";
import { computeSteeringDelta, findBestElement, resolveWindowSelector } from "./pruner.mjs";
import { runCuaScript } from "./repl.mjs";
import { WindowsCuaBackend } from "./windows.mjs";

export { LinuxCuaBackend } from "./linux.mjs";
export { MacOSCuaBackend } from "./macos.mjs";
export { WindowsCuaBackend } from "./windows.mjs";
export { enforceCuaWindowSafety, isSensitiveBlockedWindow } from "./policy.mjs";
export { computeSteeringDelta, findBestElement, normalizePlatformRole, pruneAXNodes, resolveWindowSelector, sanitizeScreenshotPath } from "./pruner.mjs";
export { runCuaScript } from "./repl.mjs";

const INPUT_ROLES = new Set(["textbox", "searchbox", "textarea", "combobox"]);
const backendPool = new Map();

export function describeCuaPlatformHint(platform = process.platform) {
  if (platform === "win32") {
    return "Windows host: use ctrl+c/v/l/a/w shortcuts (never press super+l, which locks Windows).";
  }
  if (platform === "linux") {
    return "Linux host: use ctrl+c/v/l/a/w shortcuts.";
  }
  if (platform === "darwin") {
    return "macOS host: use cmd+c/v/l/a/w shortcuts.";
  }
  return `Platform ${platform} is unsupported for local Computer Use.`;
}

export function createCuaBackend(platformOverride) {
  const plat = platformOverride ?? process.platform;
  if (backendPool.has(plat)) return backendPool.get(plat);
  let backend;
  if (plat === "darwin") backend = new MacOSCuaBackend();
  else if (plat === "win32") backend = new WindowsCuaBackend();
  else if (plat === "linux") backend = new LinuxCuaBackend();
  else throw new Error(`Unsupported platform for Hivra Computer Use: ${plat}`);
  backendPool.set(plat, backend);
  return backend;
}

export async function stopAllCuaBackends() {
  const stops = [];
  for (const backend of backendPool.values()) {
    if (typeof backend?.stop === "function") stops.push(backend.stop().catch(() => {}));
  }
  backendPool.clear();
  await Promise.all(stops);
}

export function extractCuaSelector(args = {}) {
  const sel = {};
  if (typeof args.windowId === "number" && Number.isFinite(args.windowId)) sel.windowId = args.windowId;
  if (typeof args.pid === "number" && Number.isFinite(args.pid)) sel.pid = args.pid;
  if (typeof args.bundleId === "string" && args.bundleId.trim()) sel.bundleId = args.bundleId.trim();
  if (typeof args.appName === "string" && args.appName.trim()) sel.appName = args.appName.trim();
  if (typeof args.titleContains === "string" && args.titleContains.trim()) sel.titleContains = args.titleContains.trim();
  return sel;
}

export const CUA_MCP_TOOLS = [
  {
    name: "hivra_cua_setup",
    description: "Check or initialize local Computer Use readiness on macOS, Windows, or Linux. Reports Accessibility/Screen Recording permissions, missing tools with distro install hints, and OS shortcut guidance.",
    inputSchema: {
      type: "object",
      properties: {
        requireScreenRecording: { type: "boolean", description: "Require screenshot capability (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_cua_windows",
    description: "List local desktop windows on macOS, Windows, or Linux (windowId, pid, bundleId, appName, title, bounds) with Computer Use readiness and OS shortcut hints.",
    inputSchema: {
      type: "object",
      properties: {
        includeOffscreen: { type: "boolean", description: "Include offscreen/minimized windows (default true)." },
        appName: { type: "string", description: "Optional case-insensitive app name filter." },
        titleContains: { type: "string", description: "Optional case-insensitive window title filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_cua_see",
    description: "Inspect a desktop window on macOS, Windows, or Linux without stealing focus when supported. Returns a pruned @eN Accessibility tree and optional window screenshot (path or base64).",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "number" },
        pid: { type: "number" },
        bundleId: { type: "string" },
        appName: { type: "string" },
        titleContains: { type: "string" },
        screenshot: { type: "boolean", description: "Capture window image." },
        screenshotPath: { type: "string", description: "Optional path inside temp dir or ~/.hivra/screenshots to save JPEG/PNG." },
        screenshotBase64: { type: "boolean", description: "Include base64-encoded screenshot in response." },
        maxElements: { type: "number", description: "Max pruned AX elements (default 240)." },
        includeStaticText: { type: "boolean" },
        maxWidth: { type: "number", description: "Optional max screenshot width in pixels." },
        maxHeight: { type: "number", description: "Optional max screenshot height in pixels." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_cua_action",
    description: "Run one local desktop UI action (click, double_click, right_click, click_text, fill, type, key, scroll, drag, stop) on macOS, Windows, or Linux with built-in password-manager and OS-auth safety blocks.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["click", "double_click", "right_click", "click_text", "fill", "type", "key", "scroll", "drag", "stop"],
        },
        windowId: { type: "number" },
        pid: { type: "number" },
        bundleId: { type: "string" },
        appName: { type: "string" },
        titleContains: { type: "string" },
        ref: { type: "string", description: "Element ref from hivra_cua_see (e.g. '@e4')." },
        query: { type: "string", description: "Label/title query for action='click_text' or action='fill'." },
        role: { type: "string", description: "Optional role filter for action='click_text' (e.g. 'button')." },
        x: { type: "number" },
        y: { type: "number" },
        windowRelative: { type: "boolean" },
        text: { type: "string" },
        clearFirst: { type: "boolean" },
        combo: { type: "string", description: "Key combo for action='key' (e.g. 'return', 'ctrl+l', 'cmd+k', 'escape')." },
        modifiers: { type: "array", items: { type: "string" } },
        deltaY: { type: "number" },
        deltaX: { type: "number" },
        fromX: { type: "number" },
        fromY: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
        delivery: { type: "string", enum: ["background", "foreground"] },
        forcePointer: { type: "boolean" },
        observeAfter: { type: "boolean", description: "Capture updated AX state and steering delta in the same turn after acting." },
        screenshotAfter: { type: "boolean", description: "Include a post-action window screenshot (emitted as a native MCP image block)." },
        maxWidth: { type: "number", description: "Optional max screenshot width when screenshotAfter is true." },
        maxHeight: { type: "number", description: "Optional max screenshot height when screenshotAfter is true." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_cua_run",
    description: "Batched Computer Use JS script runner for macOS, Windows, and Linux. Chains multi-step desktop workflows (cua.see, cua.click, cua.clickText, cua.fill, cua.type, cua.key, cua.press, cua.scroll, cua.drag, cua.waitFor, cua.waitForGone, cua.text, cua.find) in one turn with self-healing refs and automatic steering deltas.",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: {
        code: { type: "string", description: "Async JS body using 'cua' (or 'mac') and 'log'." },
        windowId: { type: "number" },
        pid: { type: "number" },
        bundleId: { type: "string" },
        appName: { type: "string" },
        titleContains: { type: "string" },
        delivery: { type: "string", enum: ["background", "foreground"] },
        timeoutMs: { type: "number" },
        maxSteps: { type: "number" },
        proofScreenshotPath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

export async function handleCuaTool(name, args = {}, deps = {}) {
  const backend = deps.backend ?? createCuaBackend(deps.platform);
  const env = deps.env ?? process.env;

  switch (name) {
    case "hivra_cua_setup": {
      const setup = await backend.ensureReady({
        requireScreenRecording: Boolean(args.requireScreenRecording),
      });
      return { ...setup, platformHint: describeCuaPlatformHint(backend.platform) };
    }

    case "hivra_cua_windows": {
      const setup = await backend.ensureReady({ requireScreenRecording: false });
      const includeOffscreen = typeof args.includeOffscreen === "boolean" ? args.includeOffscreen : true;
      const [health, rawWindows] = await Promise.all([
        backend.health(),
        backend.windows(includeOffscreen).catch(() => []),
      ]);
      let windows = [...rawWindows];
      if (typeof args.appName === "string" && args.appName.trim()) {
        const q = args.appName.trim().toLowerCase();
        windows = windows.filter((w) => String(w.appName || "").toLowerCase().includes(q) || String(w.bundleId || "").toLowerCase().includes(q));
      }
      windows = windows.map((w) =>
        isSensitiveBlockedWindow(w, env) ? { ...w, title: "", safetyBlocked: true } : w,
      );
      if (typeof args.titleContains === "string" && args.titleContains.trim()) {
        const q = args.titleContains.trim().toLowerCase();
        windows = windows.filter((w) => String(w.title || "").toLowerCase().includes(q));
      }
      windows.sort((a, b) => {
        if (Boolean(a.isActiveApp) !== Boolean(b.isActiveApp)) return a.isActiveApp ? -1 : 1;
        if (Boolean(a.isOnScreen) !== Boolean(b.isOnScreen)) return a.isOnScreen ? -1 : 1;
        return (a.zIndex ?? 0) - (b.zIndex ?? 0);
      });
      return {
        setup,
        health,
        platform: backend.platform,
        platformHint: describeCuaPlatformHint(backend.platform),
        windows,
      };
    }

    case "hivra_cua_see": {
      const selector = extractCuaSelector(args);
      enforceCuaWindowSafety(selector, env);
      const wins = (await backend.windows(true)).map((w) =>
        isSensitiveBlockedWindow(w, env) ? { ...w, title: "", safetyBlocked: true } : w,
      );
      const targetWin = resolveWindowSelector(wins, selector);
      enforceCuaWindowSafety(targetWin, env);
      const snap = await backend.see(
        { windowId: targetWin.windowId },
        {
          screenshot: Boolean(args.screenshot),
          screenshotPath: typeof args.screenshotPath === "string" && args.screenshotPath.trim() ? args.screenshotPath.trim() : undefined,
          screenshotBase64: Boolean(args.screenshotBase64 || (args.screenshot && !args.screenshotPath)),
          maxElements: typeof args.maxElements === "number" ? args.maxElements : undefined,
          includeStaticText: typeof args.includeStaticText === "boolean" ? args.includeStaticText : undefined,
          maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : undefined,
          maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : undefined,
        },
      );
      const frameHash = snap.screenshotBase64
        ? createHash("sha256").update(snap.screenshotBase64).digest("hex").slice(0, 16)
        : undefined;
      return frameHash ? { ...snap, frameHash } : snap;
    }

    case "hivra_cua_action": {
      const action = String(args.action ?? "").trim().toLowerCase();
      if (action === "stop") return await backend.stop();

      const selector = extractCuaSelector(args);
      enforceCuaWindowSafety(selector, env);
      const wins = (await backend.windows(true)).map((w) =>
        isSensitiveBlockedWindow(w, env) ? { ...w, title: "", safetyBlocked: true } : w,
      );
      const targetWin = resolveWindowSelector(wins, selector);
      enforceCuaWindowSafety(targetWin, env);

      const delivery = args.delivery === "foreground" ? "foreground" : "background";
      const modifiers = Array.isArray(args.modifiers) ? args.modifiers.map(String) : undefined;
      const winSel = { windowId: targetWin.windowId };

      const normalizedRef = typeof args.ref === "string" && /^@e\d+$/i.test(args.ref.trim()) ? args.ref.trim().toLowerCase() : undefined;
      const hasExplicitRef = Boolean(normalizedRef) || (typeof args.query === "string" && /^@e\d+$/i.test(args.query.trim()));
      const wantObserve = Boolean(args.observeAfter || args.screenshotAfter);
      const wantShotAfter = Boolean(args.screenshotAfter);
      const beforeSnap = wantObserve && !hasExplicitRef
        ? await backend.see(winSel, {
            screenshot: wantShotAfter,
            screenshotBase64: wantShotAfter,
            maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : undefined,
            maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : undefined,
          }).catch(() => null)
        : null;
      const runAction = async () => {
      if (action === "click_text") {
        const explicitRef = normalizedRef || "";
        const query = String(args.query ?? args.text ?? "").trim();
        const refTarget = explicitRef || (/^@e\d+$/i.test(query) ? query.toLowerCase() : "");
        if (refTarget) {
          return await backend.click(winSel, { ref: refTarget, button: "left", count: 1, modifiers, delivery, forcePointer: Boolean(args.forcePointer) });
        }
        if (!query) throw new Error("query is required for action='click_text'.");
        const snap = await backend.see(winSel);
        const hit = findBestElement(snap.elements, query, { role: typeof args.role === "string" ? args.role : undefined, onlyClickable: true });
        if (!hit) throw new Error(`No clickable element matching "${query}" found in ${snap.window.appName}.`);
        return await backend.click(winSel, { ref: hit.ref, button: "left", count: 1, modifiers, delivery, forcePointer: Boolean(args.forcePointer) });
      }
      if (action === "fill") {
        const explicitRef = normalizedRef || "";
        const query = String(args.query ?? "").trim();
        const refTarget = explicitRef || (/^@e\d+$/i.test(query) ? query.toLowerCase() : "");
        if (refTarget) {
          return await backend.type(winSel, { ref: refTarget, text: String(args.text ?? ""), clearFirst: args.clearFirst !== false, delivery });
        }
        if (!query) throw new Error("query is required for action='fill'.");
        const snap = await backend.see(winSel);
        const hit = findBestElement(snap.elements.filter((e) => INPUT_ROLES.has(e.role)), query, {});
        if (!hit) throw new Error(`No text input matching "${query}" found in ${snap.window.appName}.`);
        return await backend.type(winSel, { ref: hit.ref, text: String(args.text ?? ""), clearFirst: args.clearFirst !== false, delivery });
      }
      if (action === "click" || action === "double_click" || action === "right_click") {
        return await backend.click(winSel, {
          ref: normalizedRef || (typeof args.ref === "string" ? args.ref.trim().toLowerCase() : undefined),
          x: typeof args.x === "number" ? args.x : undefined,
          y: typeof args.y === "number" ? args.y : undefined,
          windowRelative: Boolean(args.windowRelative),
          button: action === "right_click" ? "right" : "left",
          count: action === "double_click" ? 2 : 1,
          modifiers,
          delivery,
          forcePointer: Boolean(args.forcePointer),
        });
      }
      if (action === "type") {
        return await backend.type(winSel, {
          text: String(args.text ?? ""),
          ref: normalizedRef || (typeof args.ref === "string" ? args.ref.trim().toLowerCase() : undefined),
          clearFirst: Boolean(args.clearFirst),
          delivery,
        });
      }
      if (action === "key") {
        return await backend.key(winSel, { combo: String(args.combo ?? ""), modifiers, delivery });
      }
      if (action === "scroll") {
        const deltaY = Number(args.deltaY ?? 0);
        const deltaX = typeof args.deltaX === "number" ? args.deltaX : 0;
        if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)) throw new Error("scroll requires finite deltaY/deltaX.");
        return await backend.scroll(winSel, {
          deltaY,
          deltaX,
          x: typeof args.x === "number" && Number.isFinite(args.x) ? args.x : undefined,
          y: typeof args.y === "number" && Number.isFinite(args.y) ? args.y : undefined,
          windowRelative: Boolean(args.windowRelative),
          delivery,
        });
      }
      if (action === "drag") {
        const fromX = Number(args.fromX);
        const fromY = Number(args.fromY);
        const toX = Number(args.toX);
        const toY = Number(args.toY);
        if (![fromX, fromY, toX, toY].every(Number.isFinite)) {
          throw new Error("drag requires finite numeric fromX, fromY, toX, and toY.");
        }
        return await backend.drag(winSel, { fromX, fromY, toX, toY, windowRelative: Boolean(args.windowRelative), delivery });
      }
      throw new Error(`Unsupported hivra_cua_action action: "${action}".`);
      };
      const actionRes = await runAction();
      if (!wantObserve || !actionRes || typeof actionRes !== "object") return actionRes;
      try {
        const afterSnap = await backend.see(winSel, {
          screenshot: wantShotAfter,
          screenshotBase64: wantShotAfter,
          maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : undefined,
          maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : undefined,
        });
        const beforeHash = beforeSnap?.screenshotBase64 ? createHash("sha256").update(beforeSnap.screenshotBase64).digest("hex").slice(0, 16) : null;
        const afterHash = afterSnap.screenshotBase64 ? createHash("sha256").update(afterSnap.screenshotBase64).digest("hex").slice(0, 16) : null;
        const steering = beforeSnap ? computeSteeringDelta(beforeSnap, afterSnap) : null;
        return {
          ...actionRes,
          ...(afterSnap.screenshotBase64 ? { screenshotBase64: afterSnap.screenshotBase64 } : {}),
          ...(afterHash ? { frameHash: afterHash } : {}),
          ...(beforeHash && afterHash ? { frameChanged: beforeHash !== afterHash } : {}),
          after: {
            window: afterSnap.window,
            prunedNodeCount: afterSnap.prunedNodeCount,
            compactText: afterSnap.compactText,
            steering,
          },
        };
      } catch {
        return actionRes;
      }
    }

    case "hivra_cua_run": {
      const code = String(args.code ?? "");
      if (!code.trim()) throw new Error("code is required for hivra_cua_run.");
      const selector = extractCuaSelector(args);
      return await runCuaScript({
        code,
        target: Object.keys(selector).length > 0 ? selector : undefined,
        delivery: args.delivery === "foreground" ? "foreground" : "background",
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        maxSteps: typeof args.maxSteps === "number" ? args.maxSteps : undefined,
        proofScreenshotPath: typeof args.proofScreenshotPath === "string" ? args.proofScreenshotPath : undefined,
        client: backend,
        env,
      });
    }

    default:
      throw new Error(`Unknown Hivra CUA tool: ${name}`);
  }
}

export function detectImageMimeType(base64Data) {
  if (base64Data.startsWith("iVBOR")) return "image/png";
  if (base64Data.startsWith("R0lGO")) return "image/gif";
  if (base64Data.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

export function formatCuaMcpContent(data) {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (typeof data.screenshotBase64 === "string" && data.screenshotBase64.length > 0) {
      const b64 = data.screenshotBase64;
      const mimeType = detectImageMimeType(b64);
      const { screenshotBase64: _stripped, ...rest } = data;
      return [
        {
          type: "text",
          text: JSON.stringify(
            { ...rest, screenshotIncludedAsImage: true, screenshotMimeType: mimeType, screenshotBase64Bytes: b64.length },
            null,
            2,
          ),
        },
        { type: "image", data: b64, mimeType },
      ];
    }
  }
  return [{ type: "text", text: JSON.stringify(data, null, 2) }];
}
