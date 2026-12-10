import { execFileSync } from "node:child_process";

import { assertWithinWorkspace } from "./sandbox-network.mjs";

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,46}$/;
const ALLOWED_SYNC_MODES = new Set(["two-way-safe", "two-way-resolved", "one-way-replica"]);

export function validateProjectSlug(slug) {
  const clean = String(slug || "").trim().toLowerCase();
  if (!SLUG_REGEX.test(clean)) {
    throw new Error("Project slug must be 2–47 lowercase letters, digits, or hyphens.");
  }
  return clean;
}

export function mutagenSessionName(slug, peerIndex = 0) {
  const safeSlug = validateProjectSlug(slug);
  const idx = typeof peerIndex === "string" && peerIndex.trim() !== "" ? Number(peerIndex) : peerIndex;
  if (!Number.isInteger(idx) || idx < 0 || idx > 9999) {
    throw new Error(`Invalid peerIndex "${String(peerIndex)}": expected an integer between 0 and 9999.`);
  }
  return idx === 0 ? `hivra-${safeSlug}` : `hivra-${safeSlug}-${idx}`;
}

export function validatePeerTarget(peerTarget) {
  const clean = String(peerTarget || "").trim();
  if (!clean || clean.length > 512) {
    throw new Error("Peer sync target cannot be empty or exceed 512 characters.");
  }
  if (clean.startsWith("-") || /[\0\r\n\s]/.test(clean)) {
    throw new Error("Peer sync target contains forbidden characters or leading dash.");
  }
  const isRemoteScheme = /^(?:ssh|docker):\/\/(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._:-]*\/.+/.test(clean);
  const isUserHostPath = /^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9._-]*:.+/.test(clean);
  const isHostPath = !clean.includes("://") && /^[A-Za-z0-9][A-Za-z0-9._-]+:.+/.test(clean);
  if (!isRemoteScheme && !isUserHostPath && !isHostPath) {
    throw new Error("Peer sync target must use a remote transport (user@host:/path, ssh://..., or docker://...) — bare local paths are not allowed.");
  }
  return clean;
}

export function installMutagenHint(platform = process.platform) {
  if (platform === "darwin") return "brew install mutagen-io/mutagen/mutagen";
  if (platform === "win32") return "choco install mutagen  (or download from https://mutagen.io)";
  return "curl -fsSL https://github.com/mutagen-io/mutagen/releases/latest/download/mutagen_linux_amd64_v0.18.1.tar.gz | sudo tar -xz -C /usr/local/bin";
}

export function detectMutagen({ execImpl = execFileSync } = {}) {
  try {
    const version = String(
      execImpl("mutagen", ["version"], {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      }) || "",
    ).trim();
    return { installed: true, version: version || "unknown" };
  } catch {
    return { installed: false, version: null, installHint: installMutagenHint() };
  }
}

export function buildMutagenSyncCreateArgs({
  slug,
  peerIndex = 0,
  alphaPath,
  peerTarget,
  syncMode = "two-way-safe",
  ignorePatterns = ["node_modules", ".git/index.lock", ".next", "target"],
  workspaceRoot = "",
} = {}) {
  const sessionName = mutagenSessionName(slug, peerIndex);
  if (!ALLOWED_SYNC_MODES.has(syncMode)) {
    throw new Error(`Unsupported syncMode "${syncMode}".`);
  }
  const cleanAlpha = String(alphaPath || "").trim();
  if (!cleanAlpha || cleanAlpha.startsWith("-") || /[\0\r\n]/.test(cleanAlpha)) {
    throw new Error("Invalid alphaPath for Mutagen sync.");
  }
  const resolvedAlpha = workspaceRoot
    ? assertWithinWorkspace(workspaceRoot, cleanAlpha)
    : cleanAlpha;
  const safePeer = validatePeerTarget(peerTarget);

  const args = [
    "sync",
    "create",
    "--name",
    sessionName,
    "--sync-mode",
    syncMode,
  ];
  for (const rawPattern of Array.isArray(ignorePatterns) ? ignorePatterns.slice(0, 24) : []) {
    const pattern = String(rawPattern || "").trim();
    if (!pattern || pattern.startsWith("-") || /[\0\r\n]/.test(pattern)) continue;
    args.push("--ignore", pattern);
  }
  args.push(resolvedAlpha, safePeer);
  return { sessionName, args, resolvedAlpha, peerTarget: safePeer };
}

export function applyProjectSync(options = {}, { execImpl = execFileSync } = {}) {
  const probe = detectMutagen({ execImpl });
  const built = buildMutagenSyncCreateArgs(options);
  if (!probe.installed) {
    return {
      ok: false,
      mutagenInstalled: false,
      sessionName: built.sessionName,
      plannedCommand: ["mutagen", ...built.args],
      installHint: probe.installHint,
      error: `Mutagen CLI not installed on this host. Install via: ${probe.installHint}`,
    };
  }
  // Terminate any stale session with the same deterministic name before recreating.
  try {
    execImpl("mutagen", ["sync", "terminate", built.sessionName], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // Session did not exist yet.
  }
  const stdout = String(
    execImpl("mutagen", built.args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    }) || "",
  ).trim();
  return {
    ok: true,
    mutagenInstalled: true,
    sessionName: built.sessionName,
    resolvedAlpha: built.resolvedAlpha,
    peerTarget: built.peerTarget,
    stdout,
  };
}

export function getProjectSyncStatus({ slug = null, execImpl = execFileSync } = {}) {
  const probe = detectMutagen({ execImpl });
  if (!probe.installed) {
    return { ok: false, mutagenInstalled: false, sessions: [], installHint: probe.installHint };
  }
  const filterBase = slug ? mutagenSessionName(slug) : null;
  const args = ["sync", "list", "--template", "{{json .}}"];
  try {
    const raw = String(
      execImpl("mutagen", args, {
        encoding: "utf8",
        timeout: 8_000,
        stdio: ["ignore", "pipe", "pipe"],
      }) || "",
    ).trim();
    const parsed = raw ? JSON.parse(raw) : [];
    const list = (Array.isArray(parsed) ? parsed : [parsed])
      .filter(Boolean)
      .map((s) => ({
        name: s.name || null,
        identifier: s.identifier || null,
        status: s.status || "unknown",
        paused: Boolean(s.paused),
        conflicts: Array.isArray(s.conflicts) ? s.conflicts.length : 0,
        alpha: s.alpha?.path || null,
        beta: s.beta?.path || null,
      }))
      .filter((s) => !filterBase || s.name === filterBase || (typeof s.name === "string" && (s.name.startsWith(`${filterBase}-`) && /^\d+$/.test(s.name.slice(filterBase.length + 1)))));
    return { ok: true, mutagenInstalled: true, sessions: list };
  } catch (err) {
    return {
      ok: false,
      mutagenInstalled: true,
      sessions: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function controlProjectSync(action, { slug, peerIndex = 0, execImpl = execFileSync } = {}) {
  if (!["pause", "resume", "terminate"].includes(action)) {
    throw new Error(`Unsupported Mutagen sync action "${action}".`);
  }
  const sessionName = mutagenSessionName(slug, peerIndex);
  const probe = detectMutagen({ execImpl });
  if (!probe.installed) {
    return { ok: false, mutagenInstalled: false, sessionName, installHint: probe.installHint };
  }
  const stdout = String(
    execImpl("mutagen", ["sync", action, sessionName], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    }) || "",
  ).trim();
  return { ok: true, mutagenInstalled: true, sessionName, action, stdout };
}
