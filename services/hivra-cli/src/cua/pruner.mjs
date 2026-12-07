import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "textarea", "checkbox", "radio",
  "dropdown", "menuitem", "combobox", "slider", "tab", "switch", "disclosure",
  "row", "cell", "listitem", "treeitem", "spinbutton",
]);

const EDITABLE_ROLES = new Set(["textbox", "searchbox", "textarea", "combobox"]);

const CONTAINER_ROLES = new Set([
  "group", "pane", "panel", "scrollarea", "splitgroup", "filler", "frame",
  "window", "document", "list", "table", "outline", "unknown", "generic",
  "scrollbar", "toolbar", "tabgroup", "menubar", "splitter", "separator",
  "growarea", "layoutarea", "layoutitem", "valueindicator",
]);

const TEXT_ROLES = new Set(["text", "heading", "image", "label"]);

const PRESSABLE_ACTIONS = new Set([
  "axpress", "axconfirm", "axopen", "axpick", "axincrement", "axdecrement",
  "invoke", "toggle", "select", "click", "press", "activate", "jump",
]);

export function normalizePlatformRole(rawRole) {
  const cleaned = String(rawRole || "")
    .replace(/^ControlType\./i, "")
    .replace(/^AX/, "")
    .trim()
    .toLowerCase();

  switch (cleaned) {
    case "push button":
    case "button":
    case "toolbarbutton":
    case "splitbutton":
      return "button";
    case "hyperlink":
    case "link":
      return "link";
    case "edit":
    case "textfield":
    case "text field":
    case "securetextfield":
    case "entry":
    case "password text":
      return "textbox";
    case "searchfield":
    case "search field":
      return "searchbox";
    case "textarea":
    case "text area":
      return "textarea";
    case "check box":
    case "checkbox":
      return "checkbox";
    case "radio button":
    case "radiobutton":
      return "radio";
    case "combo box":
    case "combobox":
      return "combobox";
    case "popupbutton":
    case "pop up button":
    case "menubutton":
    case "menu button":
      return "dropdown";
    case "menu item":
    case "menuitem":
    case "menubaritem":
      return "menuitem";
    case "slider":
      return "slider";
    case "disclosuretriangle":
    case "disclosure triangle":
      return "disclosure";
    case "incrementor":
    case "stepper":
    case "spinbutton":
      return "spinbutton";
    case "tab":
    case "tabitem":
    case "radiotab":
    case "page tab":
      return "tab";
    case "statictext":
    case "static text":
    case "text":
    case "label":
      return "text";
    case "heading":
      return "heading";
    case "image":
      return "image";
    case "dataitem":
    case "row":
    case "tablerow":
    case "outlinerow":
      return "row";
    case "cell":
    case "tablecell":
      return "cell";
    case "listitem":
    case "list item":
      return "listitem";
    case "treeitem":
    case "tree item":
      return "treeitem";
    case "toggle":
    case "switch":
      return "switch";
    default:
      return cleaned.replace(/\s+/g, "") || "unknown";
  }
}

function cleanText(raw, maxLen = 96) {
  if (!raw) return null;
  const collapsed = String(raw).replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function isInteractive(role, actions) {
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (!actions || actions.length === 0) return false;
  return actions.some((a) => PRESSABLE_ACTIONS.has(String(a).toLowerCase()));
}

export function pruneAXNodes(rawNodes, windowBounds, opts = {}) {
  const maxElements = Math.min(Math.max(opts.maxElements ?? 240, 10), 600);
  const includeStaticText = opts.includeStaticText ?? true;

  const elements = [];
  const nativeIdsByRef = new Map();
  const seen = new Set();

  for (const node of rawNodes || []) {
    if (elements.length >= maxElements) break;
    const role = normalizePlatformRole(node.role);
    const frame = node.frame || { x: 0, y: 0, width: 0, height: 0 };
    if (frame.width < 2 || frame.height < 2) continue;

    const title = cleanText(node.title);
    const label = cleanText(node.label);
    const value = cleanText(node.value, 120);
    const placeholder = cleanText(node.placeholder);
    const actions = Array.isArray(node.actions) ? node.actions.map(String) : [];
    const clickable = isInteractive(role, actions);
    const hasContent = Boolean(title || label || value || placeholder);

    if (CONTAINER_ROLES.has(role) && !clickable && !node.focused) continue;
    if (TEXT_ROLES.has(role) && (!includeStaticText || !hasContent)) continue;
    if (!clickable && !hasContent && !node.focused) continue;

    const dedupeKey = `${role}|${(title || label || value || "").toLowerCase()}|${Math.round(frame.x / 6)}|${Math.round(frame.y / 6)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const ref = `@e${elements.length + 1}`;
    if (node.nativeId) nativeIdsByRef.set(ref, String(node.nativeId));

    elements.push({
      ref,
      role,
      subrole: node.subrole ?? null,
      title,
      label: label && label !== title ? label : null,
      value,
      placeholder,
      frame: {
        x: Math.round(frame.x),
        y: Math.round(frame.y),
        width: Math.round(frame.width),
        height: Math.round(frame.height),
      },
      enabled: node.enabled ?? true,
      focused: Boolean(node.focused),
      clickable,
      actions,
      depth: node.depth ?? 0,
    });
  }

  const lines = [];
  for (const el of elements) {
    const rx = Math.round(el.frame.x - windowBounds.x);
    const ry = Math.round(el.frame.y - windowBounds.y);
    const display = el.title || el.label || el.placeholder || "";
    const parts = [el.ref, el.role];
    if (display) parts.push(`"${display}"`);
    if (el.value && el.value !== display) parts.push(`val="${el.value}"`);
    if (el.placeholder && el.placeholder !== display) parts.push(`ph="${el.placeholder}"`);
    parts.push(`[${rx},${ry} ${el.frame.width}x${el.frame.height}]`);
    if (el.focused) parts.push("(focused)");
    if (!el.enabled) parts.push("(disabled)");
    else if (EDITABLE_ROLES.has(el.role)) parts.push("(editable)");
    lines.push(parts.join(" "));
  }

  return {
    elements,
    nativeIdsByRef,
    compactText: lines.join("\n"),
  };
}

export function findBestElement(elements, query, opts = {}) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return null;
  const roleFilter = opts.role ? String(opts.role).trim().toLowerCase() : "";
  let best = null;

  for (const el of elements || []) {
    if (el.enabled === false) continue;
    if (roleFilter && String(el.role || "").toLowerCase() !== roleFilter) continue;
    if (opts.onlyClickable && !el.clickable) continue;

    const candidates = [
      { text: (el.title || "").trim().toLowerCase(), weight: 1.0 },
      { text: (el.label || "").trim().toLowerCase(), weight: 0.96 },
      { text: (el.placeholder || "").trim().toLowerCase(), weight: 0.88 },
      { text: (el.value || "").trim().toLowerCase(), weight: 0.82 },
    ];
    const queryTokens = q.split(/\s+/).filter(Boolean);

    let score = 0;
    for (const c of candidates) {
      if (!c.text) continue;
      if (c.text === q) score = Math.max(score, 100 * c.weight);
      else if (c.text.startsWith(q)) score = Math.max(score, 75 * c.weight);
      else if (c.text.includes(q)) score = Math.max(score, 55 * c.weight);
      else if (queryTokens.length > 1) {
        const matched = queryTokens.filter((tok) => c.text.includes(tok)).length;
        if (matched > 0) score = Math.max(score, ((42 * matched) / queryTokens.length) * c.weight);
      }
    }
    if (score === 0) continue;
    if (el.clickable) score += 8;
    score += 5;
    if (!best || score > best.score) best = { el, score };
  }
  return best ? best.el : null;
}

export function computeSteeringDelta(before, after) {
  const buildIndexedMap = (elements) => {
    const counts = new Map();
    const out = new Map();
    for (const el of elements || []) {
      const base = `${el.role}|${el.title || el.label || el.placeholder || ""}`;
      const idx = counts.get(base) || 0;
      counts.set(base, idx + 1);
      out.set(idx === 0 ? base : `${base}#${idx}`, el);
    }
    return out;
  };
  const beforeMap = buildIndexedMap(before.elements);
  const afterMap = buildIndexedMap(after.elements);

  const addedSample = [];
  let addedCount = 0;
  for (const [k, el] of afterMap) {
    if (!beforeMap.has(k)) {
      addedCount++;
      if (addedSample.length < 6) {
        addedSample.push(`${el.ref} ${el.role}${el.title ? ` "${el.title}"` : ""}`);
      }
    }
  }
  let removedCount = 0;
  for (const k of beforeMap.keys()) {
    if (!afterMap.has(k)) removedCount++;
  }
  const valueChanges = [];
  for (const [k, afterEl] of afterMap) {
    const beforeEl = beforeMap.get(k);
    if (beforeEl && (beforeEl.value || "") !== (afterEl.value || "")) {
      valueChanges.push({
        ref: afterEl.ref,
        label: afterEl.title || afterEl.label || afterEl.role,
        before: String(beforeEl.value || ""),
        after: String(afterEl.value || ""),
      });
    }
  }
  const afterFocused = (after.elements || []).find((e) => e.focused);
  const focusChangedTo = afterFocused ? `${afterFocused.ref} ${afterFocused.role}${afterFocused.title ? ` "${afterFocused.title}"` : ""}` : null;
  const beforeTitle = before.window?.title || "";
  const afterTitle = after.window?.title || "";
  const titleChanged = beforeTitle !== afterTitle;

  const parts = [];
  if (titleChanged) parts.push(`title "${beforeTitle}" -> "${afterTitle}"`);
  if (addedCount) parts.push(`+${addedCount} elements`);
  if (removedCount) parts.push(`-${removedCount} elements`);
  if (valueChanges.length) parts.push(`${valueChanges.length} value change(s)`);
  if (focusChangedTo) parts.push(`focus=${focusChangedTo}`);

  return {
    titleChanged,
    beforeTitle,
    afterTitle,
    addedCount,
    removedCount,
    addedSample,
    valueChanges: valueChanges.slice(0, 8),
    focusChangedTo,
    summary: parts.length ? parts.join(", ") : "no visible AX delta",
  };
}

export function resolveWindowSelector(windows, sel) {
  if (!sel || typeof sel !== "object") {
    throw new Error("A window selector (windowId, pid, bundleId, appName, or titleContains) is required.");
  }
  if (sel.windowId !== undefined) {
    const exact = windows.find((w) => w.windowId === sel.windowId);
    if (!exact) throw new Error(`No desktop window found with windowId ${sel.windowId}.`);
    return exact;
  }
  if (sel.pid === undefined && !sel.bundleId && !sel.appName && !sel.titleContains) {
    throw new Error("A window selector (windowId, pid, bundleId, appName, or titleContains) is required.");
  }
  let matches = [...windows];
  if (sel.pid !== undefined) matches = matches.filter((w) => w.pid === sel.pid);
  if (sel.bundleId) {
    const l = String(sel.bundleId).toLowerCase();
    const exact = matches.filter((w) => String(w.bundleId || "").toLowerCase() === l);
    matches = exact.length > 0 ? exact : matches.filter((w) => String(w.bundleId || "").toLowerCase().includes(l));
  }
  if (sel.appName) {
    const l = String(sel.appName).toLowerCase();
    const exact = matches.filter((w) => String(w.appName || "").toLowerCase() === l);
    matches = exact.length > 0
      ? exact
      : matches.filter((w) => String(w.appName || "").toLowerCase().includes(l) || String(w.title || "").toLowerCase().includes(l));
  }
  if (sel.titleContains) {
    const l = String(sel.titleContains).toLowerCase();
    matches = matches.filter((w) => String(w.title || "").toLowerCase().includes(l));
  }
  const picked = matches.sort((a, b) => {
    if (a.isOnScreen !== b.isOnScreen) return a.isOnScreen ? -1 : 1;
    return (a.zIndex ?? 0) - (b.zIndex ?? 0);
  })[0];
  if (!picked) throw new Error(`No matching desktop window found for ${JSON.stringify(sel)}.`);
  return picked;
}

function resolveWithNearestExistingAncestor(absPath) {
  const tail = [];
  let cur = resolve(absPath);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

export function sanitizeScreenshotPath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-") || (/^[a-zA-Z0-9_-]{2,16}:/.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed))) {
    throw new Error(`Invalid screenshotPath: "${trimmed}".`);
  }
  const abs = resolve(trimmed);
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      throw new Error(`screenshotPath "${trimmed}" must not be a symlink.`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const resolvedParent = resolveWithNearestExistingAncestor(dirname(abs));
  const resolvedTarget = join(resolvedParent, basename(abs));
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const allowedRoots = [
    resolveWithNearestExistingAncestor(tmpdir()),
    ...(process.platform !== "win32" && existsSync("/tmp") ? [resolveWithNearestExistingAncestor("/tmp")] : []),
    resolveWithNearestExistingAncestor(resolve(homedir(), ".hivra", "screenshots")),
  ].map((r) => {
    const f = fold(r);
    return f.endsWith(sep) ? f : f + sep;
  });
  if (!allowedRoots.some((root) => fold(resolvedTarget).startsWith(root))) {
    throw new Error(`screenshotPath "${trimmed}" must be inside the system temp directory or ~/.hivra/screenshots.`);
  }
  return resolvedTarget;
}
