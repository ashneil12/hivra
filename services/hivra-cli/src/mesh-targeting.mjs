import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  formatAmbiguousPeerError,
  formatRuntimeDisplayName,
  isVirtualTargetNeedle,
  KNOWN_RUNTIME_SHORTHANDS,
  normalizeRuntimeKey,
  partitionPeersByLocation,
} from "../../hivra-agent-link/src/peer-roster.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";
import { getMeshAutostartStatus } from "./mesh-autostart.mjs";
import {
  deriveLocalPeerId,
  detectGitBranchSafe,
  isMeshDaemonHealthy,
  listPeersWithMeta,
  reportPresence,
  resolveMeshSocketPath,
} from "./mesh-client.mjs";
import { SAFE_SESSION_REF_RE } from "./mesh-daemon.mjs";
import { discoverLocalSessionsWithMeta, findLocalSessionById } from "./mesh-sessions.mjs";
import { findTccLinkedSkillEntries, resolvesToMacOsTccPath } from "./mesh-wake.mjs";

export { isVirtualTargetNeedle };
export const MESH_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

function readBoundedFdUtf8(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(Math.min(16 * 1024, maxBytes + 1));
  while (total <= maxBytes) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes + 1 - total), null);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n;
  }
  if (total > maxBytes) return null;
  return Buffer.concat(chunks, total).toString("utf8");
}

function resolveSnapshotPath({ cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  return path.join(dir, "mesh-ls-snapshot.json");
}

function isSymlinkSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function saveMeshLsSnapshot(
  entries = [],
  { cliDir, homeDir = os.homedir(), env = process.env, now = () => Date.now() } = {},
) {
  let tmp = null;
  try {
    const targetPath = resolveSnapshotPath({ cliDir, homeDir, env });
    const parentDir = path.dirname(targetPath);
    if (isSymlinkSafe(parentDir)) return false;
    let existingStat = null;
    try {
      existingStat = fs.lstatSync(targetPath);
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
    }
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      return false;
    }
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const compact = (Array.isArray(entries) ? entries : []).slice(0, 50).map((item, idx) => ({
      index: idx + 1,
      kind: item.peer_id ? "peer" : "session",
      peer_id: item.peer_id || null,
      session_ref: item.session_ref || item.session_id || null,
      runtime: item.runtime || "custom",
      location: item.location || (String(item.peer_id || "").startsWith("cloud:") ? "cloud" : "local"),
      repo_root: item.repo_root || item.cwd || null,
      repo_label: item.repo_label || null,
      title: item.title || item.summary || "",
      alias: item.alias || null,
    }));
    const payload = JSON.stringify({
      version: 1,
      saved_at_ms: now(),
      entries: compact,
    });
    tmp = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Ignore on non-POSIX filesystems.
    }
    fs.renameSync(tmp, targetPath);
    tmp = null;
    return true;
  } catch {
    if (tmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
    return false;
  }
}

export function loadMeshLsSnapshot({
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  maxAgeMs = MESH_SNAPSHOT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let fd = null;
  try {
    const targetPath = resolveSnapshotPath({ cliDir, homeDir, env });
    if (isSymlinkSafe(path.dirname(targetPath))) return [];
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(targetPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SNAPSHOT_BYTES) return [];
    if (process.platform !== "win32" && (st.mode & 0o022) !== 0) return [];
    const raw = readBoundedFdUtf8(fd, MAX_SNAPSHOT_BYTES);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const savedAt = Number(parsed?.saved_at_ms || 0);
    const nowMs = now();
    if (!Number.isFinite(savedAt) || savedAt > nowMs + MAX_FUTURE_CLOCK_SKEW_MS || nowMs - savedAt > maxAgeMs) {
      return [];
    }
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function peerMatchesCwd(entry, cwd) {
  if (!entry || !cwd) return false;
  const resolvedCwd = path.resolve(cwd);
  const cwdBase = path.basename(resolvedCwd).toLowerCase();
  const entryRoot = entry.repo_root || entry.cwd;
  if (entryRoot) {
    try {
      if (path.resolve(String(entryRoot)) === resolvedCwd) return true;
    } catch {
      // Ignore invalid path.
    }
  }
  const label = String(entry.repo_label || "").trim().toLowerCase();
  return Boolean(label && cwdBase && label === cwdBase && label !== "workspace");
}

function sessionToCandidatePeer(session, { homeDir = os.homedir(), env = process.env } = {}) {
  const safeCwd = session.cwd || undefined;
  const peerId = deriveLocalPeerId({
    runtime: session.runtime,
    cwd: safeCwd || homeDir,
    sessionRef: session.session_id,
    env,
  });
  return {
    peer_id: peerId,
    runtime: session.runtime,
    location: "local",
    repo_root: safeCwd,
    repo_label: session.repo_label || (safeCwd ? path.basename(safeCwd) : "workspace"),
    session_ref: session.session_id,
    state: "idle",
    summary: session.title || "",
    title: session.title || "",
    updated_at: session.updated_at || "",
    _fromSession: true,
  };
}

function stripInternalPeerFields(peer) {
  if (!peer || typeof peer !== "object") return peer;
  if (!Object.hasOwn(peer, "_fromSession")) return peer;
  const { _fromSession, ...clean } = peer;
  return clean;
}

async function autoRegisterSessionCandidate(candidate, { socketPath, homeDir = os.homedir(), existingPeers = [] } = {}) {
  if (!candidate || !candidate._fromSession) return stripInternalPeerFields(candidate);
  if (!candidate.session_ref || !SAFE_SESSION_REF_RE.test(String(candidate.session_ref))) {
    return stripInternalPeerFields(candidate);
  }
  // Never overwrite an already-online live peer with the same peer_id.
  const existingOnline = existingPeers.find((p) => p.peer_id === candidate.peer_id);
  if (existingOnline) return stripInternalPeerFields(existingOnline);

  let repoRoot = homeDir;
  if (candidate.repo_root && typeof candidate.repo_root === "string") {
    const rawIsTcc = process.platform === "darwin" && resolvesToMacOsTccPath(candidate.repo_root, homeDir);
    const resolved = path.resolve(candidate.repo_root);
    const isRoot = resolved === path.parse(resolved).root;
    const isTcc = rawIsTcc || (process.platform === "darwin" && resolvesToMacOsTccPath(resolved, homeDir));
    if (!isRoot && !isTcc) {
      try {
        const st = fs.statSync(resolved);
        if (st.isDirectory()) {
          const real = fs.realpathSync(resolved);
          const realIsRoot = real === path.parse(real).root;
          const realIsTcc = process.platform === "darwin" && resolvesToMacOsTccPath(real, homeDir);
          if (!realIsRoot && !realIsTcc) {
            repoRoot = resolved;
          }
        }
      } catch {
        // Fall back to homeDir if session cwd no longer exists.
      }
    }
  }
  const gitBranch =
    !(process.platform === "darwin" && resolvesToMacOsTccPath(repoRoot, homeDir))
      ? detectGitBranchSafe(repoRoot) || undefined
      : undefined;
  const presence = {
    peer_id: candidate.peer_id,
    runtime: candidate.runtime,
    location: "local",
    repo_root: repoRoot,
    repo_label: candidate.repo_label || path.basename(repoRoot) || "workspace",
    git_branch: gitBranch,
    session_ref: candidate.session_ref,
    state: "idle",
    summary: candidate.summary || candidate.title || "",
    ttl_ms: 300_000,
  };
  const res = await reportPresence(presence, { socketPath, timeoutMs: 1500 });
  return stripInternalPeerFields(res?.peer || { ...candidate, repo_root: repoRoot });
}

function buildAmbiguousResult(needle, candidates, { location, command, cliDir, homeDir, env }) {
  // Sort identically to formatAmbiguousPeerError so displayed 1..N matches snapshot 1..N exactly.
  const ordered = partitionPeersByLocation(candidates.map(stripInternalPeerFields)).all;
  saveMeshLsSnapshot(ordered, { cliDir, homeDir, env });
  return {
    status: "ambiguous",
    peer: null,
    candidates: ordered,
    error: formatAmbiguousPeerError(needle, ordered, { location, command }),
  };
}

/**
 * Zero-ID natural target resolution order:
 * 1. Exact alias or explicit peer_id / session_ref
 * 2. "latest" or "latest:<runtime>"
 * 3. Numeric index ("1", "2", "3") from recent `hivra mesh ls` / chooser snapshot (5 min TTL)
 * 4. Runtime shorthand ("antigravity"/"agy", "claude"/"claude-code", "codex", "opencode", "cursor", "gemini")
 *    (preferring cwd/repo when multiple local peers exist; auto-registering latest resumable session if none online)
 * 5. Repo basename or unique fuzzy title/summary substring
 */
export async function resolveMeshTarget(
  rawNeedle,
  {
    socketPath = resolveMeshSocketPath(),
    homeDir = os.homedir(),
    cliDir,
    env = process.env,
    cwd = process.cwd(),
    location,
    fromPeerId = null,
    autoRegister = true,
    command = "hivra mesh ask",
    discoverSessionsImpl = discoverLocalSessionsWithMeta,
  } = {},
) {
  const needle = String(rawNeedle || "").trim();
  if (!needle) {
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: "Target is required (try: latest, antigravity, claude, codex, a repo name, or a number from `hivra mesh ls`).",
      recovery_hint: "Run: hivra mesh ls",
    };
  }

  const lower = needle.toLowerCase();
  const [signalMeta, allMeta] = await Promise.all([
    listPeersWithMeta({ socketPath, location, includeEphemeral: false }),
    listPeersWithMeta({ socketPath, location, includeEphemeral: true }),
  ]);

  const allPeers = allMeta.peers || [];
  const selfPeerRecord = fromPeerId ? allPeers.find((p) => p.peer_id === fromPeerId) : null;
  const fromPeerParts = typeof fromPeerId === "string" ? fromPeerId.trim().toLowerCase().split(":") : [];
  const fromPeerRuntime =
    fromPeerParts.length >= 3 && fromPeerParts[0] === "local" ? normalizeRuntimeKey(fromPeerParts[1]) : null;
  const fromPeerSessionSuffix =
    fromPeerParts.length >= 4 && fromPeerParts[0] === "local"
      ? fromPeerParts[fromPeerParts.length - 1].replace(/[^a-z0-9]+/g, "")
      : null;

  const selfSessionIds = new Set();
  const addSelfSessionId = (raw) => {
    if (typeof raw === "string" && raw.trim()) selfSessionIds.add(raw.trim().toLowerCase());
  };
  if (fromPeerId) {
    addSelfSessionId(selfPeerRecord?.session_ref);
    // Scope ambient env session IDs to the caller's runtime so a Claude/Codex terminal inside Antigravity
    // does not falsely exclude its parent Antigravity thread, while still catching local-cli callers.
    if (fromPeerRuntime === "antigravity") {
      addSelfSessionId(env?.ANTIGRAVITY_CONVERSATION_ID);
    } else if (fromPeerRuntime === "claude-code") {
      addSelfSessionId(env?.CLAUDE_SESSION_ID);
    } else if (fromPeerRuntime === "codex") {
      addSelfSessionId(env?.CODEX_THREAD_ID);
    } else if (!fromPeerRuntime || fromPeerRuntime === "local-cli") {
      addSelfSessionId(env?.CLAUDE_SESSION_ID);
      addSelfSessionId(env?.CODEX_THREAD_ID);
      if (!env?.CLAUDE_SESSION_ID && !env?.CODEX_THREAD_ID) {
        addSelfSessionId(env?.ANTIGRAVITY_CONVERSATION_ID);
      }
    }
  }

  const isSelfSession = (s) => {
    if (!s) return true;
    if (!fromPeerId) return false;
    if (s.peer_id && s.peer_id === fromPeerId) return true;
    const sid = String(s.session_id || s.session_ref || "").trim().toLowerCase();
    if (sid && selfSessionIds.has(sid)) return true;
    if (fromPeerRuntime && fromPeerSessionSuffix) {
      const candRuntime = normalizeRuntimeKey(s.runtime);
      if (sid) {
        const candSuffix = sid.replace(/[^a-z0-9]+/g, "").slice(-8);
        if (candRuntime === fromPeerRuntime && candSuffix && candSuffix === fromPeerSessionSuffix) {
          return true;
        }
      }
      if (typeof s.peer_id === "string" && s.peer_id.toLowerCase().startsWith("local:")) {
        const parts = s.peer_id.trim().toLowerCase().split(":");
        if (parts.length >= 4 && normalizeRuntimeKey(parts[1]) === fromPeerRuntime) {
          const peerSuffix = parts[parts.length - 1].replace(/[^a-z0-9]+/g, "");
          if (peerSuffix && peerSuffix === fromPeerSessionSuffix) return true;
        }
      }
    }
    const derived = deriveLocalPeerId({
      runtime: s.runtime,
      cwd: s.cwd || s.repo_root || homeDir,
      sessionRef: s.session_id || s.session_ref,
      env,
    });
    if (derived === fromPeerId) return true;
    return false;
  };

  const signalPeers = (signalMeta.peers || []).filter((p) => !fromPeerId || (p.peer_id !== fromPeerId && !isSelfSession(p)));

  const getSessions = (rt = "all") => {
    if (location === "cloud") return [];
    const { sessions } = discoverSessionsImpl({
      runtime: rt,
      limit: 30,
      includeEphemeral: false,
      homeDir,
      env,
    });
    return (sessions || []).filter((s) => !isSelfSession(s));
  };

  const finalizeCandidate = async (candidate) => {
    const registered = autoRegister
      ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
      : stripInternalPeerFields(candidate);
    return {
      status: "matched",
      peer: stripInternalPeerFields(registered),
      candidates: [stripInternalPeerFields(registered)],
      autoRegistered: autoRegister,
    };
  };

  const failClosedUnflaggedCloud = (cloudMatches, extraLocalSessionCandidates = []) => {
    if (extraLocalSessionCandidates.length > 0) {
      return buildAmbiguousResult(needle, [...cloudMatches, ...extraLocalSessionCandidates], {
        location,
        command,
        cliDir,
        homeDir,
        env,
      });
    }
    return {
      status: "none",
      code: "cloud_location_required",
      peer: null,
      candidates: cloudMatches,
      error: `Only cloud agent(s) matched "${needle}". Pass --cloud (or an exact cloud: peer_id) to send off-machine.`,
      recovery_hint: `Run: ${command} ${needle} --cloud "<message>"`,
    };
  };

  // 1. Exact peer_id or exact alias across all online peers (skip non-local peer_id for virtual targets;
  //    check offlineAliases so an unrelated peer's summary cannot hijack an offline alias)
  const exactPeer = allPeers.find(
    (p) =>
      (p.peer_id.toLowerCase() === lower && (p.location === "local" || !isVirtualTargetNeedle(lower))) ||
      (p.alias && p.alias.toLowerCase() === lower),
  );
  if (exactPeer) {
    return { status: "matched", peer: exactPeer, candidates: [exactPeer], autoRegistered: false };
  }

  const offlineAliases = Array.isArray(allMeta.offlineAliases) ? allMeta.offlineAliases : [];
  const offlineAliasMatch = offlineAliases.find(
    (a) => a && typeof a.alias === "string" && a.alias.toLowerCase() === lower,
  );
  if (offlineAliasMatch) {
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `Alias "${needle}" target "${offlineAliasMatch.peer_id}" is not online.`,
      recovery_hint: "Run: hivra mesh ls",
    };
  }

  // Canonical peer_id (local:... / cloud:...) must never fuzzy-hijack another peer
  if (/^(local|cloud):/i.test(lower)) {
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `Peer "${needle}"${location ? ` (${location})` : ""} is not online.`,
      recovery_hint: "Run: hivra mesh ls",
    };
  }

  // 2. "latest" or "latest:<runtime>"
  if (lower === "latest" || lower.startsWith("latest:")) {
    const rtRaw = lower.startsWith("latest:") ? lower.slice("latest:".length).trim() : "all";
    const rtNorm = rtRaw && rtRaw !== "all" ? normalizeRuntimeKey(rtRaw) : null;
    const matchingOnline = signalPeers.filter((p) => !rtNorm || normalizeRuntimeKey(p.runtime) === rtNorm);
    if (matchingOnline.length > 0) {
      const hasLocal = matchingOnline.some((p) => p.location === "local");
      const hasCloud = matchingOnline.some((p) => p.location === "cloud");
      // Never silently route local questions/git metadata to a cloud peer without --cloud.
      if (hasLocal && hasCloud && !location) {
        return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
      }
      if (!hasLocal && hasCloud && !location) {
        const localSessions = getSessions(rtNorm || "all");
        const localCands = localSessions.length > 0 ? [sessionToCandidatePeer(localSessions[0], { homeDir, env })] : [];
        return failClosedUnflaggedCloud(matchingOnline, localCands);
      }
      return { status: "matched", peer: matchingOnline[0], candidates: [matchingOnline[0]], autoRegistered: false };
    }
    const sessions = getSessions(rtNorm || "all");
    if (sessions.length > 0) {
      const candidate = sessionToCandidatePeer(sessions[0], { homeDir, env });
      return finalizeCandidate(candidate);
    }
    const rtLabel = rtNorm ? formatRuntimeDisplayName(rtNorm) : "coding";
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `No active or resumable ${rtLabel} threads found.`,
      recovery_hint: "Open Antigravity, Claude Code, or Codex, or run: hivra mesh sessions --all",
    };
  }

  // 3. Numeric index ("1", "2", "3") from recent `hivra mesh ls` or chooser snapshot
  if (/^\d+$/.test(lower)) {
    const idx = Number.parseInt(lower, 10);
    const snapshot = loadMeshLsSnapshot({ cliDir, homeDir, env });
    const entry = snapshot.find((item) => item && typeof item === "object" && item.index === idx);
    if (!entry) {
      return {
        status: "none",
        peer: null,
        candidates: [],
        error: `No thread #${idx} in recent \`hivra mesh ls\` snapshot (or snapshot expired after 5 minutes).`,
        recovery_hint: "Run: hivra mesh ls",
      };
    }
    if (fromPeerId && (entry.peer_id === fromPeerId || isSelfSession(entry))) {
      return {
        status: "none",
        peer: null,
        candidates: [],
        error: `Thread #${idx} is your own current session and cannot be targeted as a peer.`,
        recovery_hint: "Run: hivra mesh ls",
      };
    }
    const entryIsCloud = entry.location === "cloud" || String(entry.peer_id || "").toLowerCase().startsWith("cloud:");
    if (entry.peer_id) {
      const live = allPeers.find((p) => p.peer_id === entry.peer_id && (!location || p.location === location));
      if (live) {
        return { status: "matched", peer: live, candidates: [live], autoRegistered: false };
      }
    }
    // Never re-register an offline cloud peer as a local peer.
    if (
      !entryIsCloud &&
      entry.session_ref &&
      SAFE_SESSION_REF_RE.test(String(entry.session_ref)) &&
      location !== "cloud"
    ) {
      const candidate = {
        peer_id:
          entry.peer_id && !String(entry.peer_id).toLowerCase().startsWith("cloud:")
            ? entry.peer_id
            : deriveLocalPeerId({
                runtime: entry.runtime,
                cwd: entry.repo_root || homeDir,
                sessionRef: entry.session_ref,
                env,
              }),
        runtime: entry.runtime,
        location: "local",
        repo_root: entry.repo_root || undefined,
        repo_label: entry.repo_label || "workspace",
        session_ref: entry.session_ref,
        state: "idle",
        summary: entry.title || "",
        title: entry.title || "",
        _fromSession: true,
      };
      return finalizeCandidate(candidate);
    }
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `Thread #${idx} (${entry.peer_id || entry.title || "unknown"}) is no longer online.`,
      recovery_hint: "Run: hivra mesh ls",
    };
  }

  // 4. Runtime shorthand ("antigravity"/"agy", "claude"/"claude-code", "codex", "opencode", "cursor", "gemini")
  if (KNOWN_RUNTIME_SHORTHANDS.has(lower)) {
    const rtNorm = normalizeRuntimeKey(lower);
    const matchingOnline = signalPeers.filter((p) => normalizeRuntimeKey(p.runtime) === rtNorm);
    if (matchingOnline.length > 0) {
      const hasLocal = matchingOnline.some((p) => p.location === "local");
      const hasCloud = matchingOnline.some((p) => p.location === "cloud");
      // Never silently pick between local and cloud peers or route off-machine without --cloud.
      if (hasLocal && hasCloud && !location) {
        return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
      }
      if (!hasLocal && hasCloud && !location) {
        const localSessions = getSessions(rtNorm);
        const localCands = localSessions.length > 0 ? [sessionToCandidatePeer(localSessions[0], { homeDir, env })] : [];
        return failClosedUnflaggedCloud(matchingOnline, localCands);
      }
      if (matchingOnline.length === 1) {
        return { status: "matched", peer: matchingOnline[0], candidates: matchingOnline, autoRegistered: false };
      }
      const inCwd = matchingOnline.filter((p) => peerMatchesCwd(p, cwd));
      if (inCwd.length === 1) {
        return { status: "matched", peer: inCwd[0], candidates: inCwd, autoRegistered: false };
      }
      return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
    }

    // No live online peer for this runtime -> auto-resolve latest resumable local session (zero manual checkin!)
    const sessions = getSessions(rtNorm);
    if (sessions.length > 0) {
      const inCwd = sessions.filter((s) => peerMatchesCwd(s, cwd));
      const chosen = inCwd.length > 0 ? inCwd[0] : sessions[0];
      const candidate = sessionToCandidatePeer(chosen, { homeDir, env });
      return finalizeCandidate(candidate);
    }

    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `No active or resumable ${formatRuntimeDisplayName(rtNorm)} threads found.`,
      recovery_hint: "Run: hivra mesh sessions --all",
    };
  }

  // 5. Exact local online session_ref match (local peers only, never cloud, excluding self)
  if (!isVirtualTargetNeedle(lower)) {
    const localSessionPeers = signalPeers.filter(
      (p) => p.location === "local" && p.session_ref && p.session_ref.toLowerCase() === lower,
    );
    if (localSessionPeers.length === 1) {
      return { status: "matched", peer: localSessionPeers[0], candidates: localSessionPeers, autoRegistered: false };
    }
    if (localSessionPeers.length > 1) {
      return buildAmbiguousResult(needle, localSessionPeers, { location, command, cliDir, homeDir, env });
    }
  }

  // Helper to check resumable local sessions matching a repo/title query before routing unflagged targets to cloud
  let cachedAllSessions = null;
  const getCachedAllSessions = () => {
    if (cachedAllSessions === null) cachedAllSessions = getSessions("all");
    return cachedAllSessions;
  };
  const findMatchingLocalSessionCandidates = () =>
    getCachedAllSessions()
      .filter(
        (s) =>
          (s.repo_label && s.repo_label.toLowerCase().includes(lower)) ||
          (s.title && s.title.toLowerCase().includes(lower)),
      )
      .slice(0, 6)
      .map((s) => sessionToCandidatePeer(s, { homeDir, env }));

  // 6. Exact repo_label / computer_id / host_label on online peers (checked before disk/CLI session scan)
  const exactFieldOnline = signalPeers.filter(
    (p) =>
      (p.repo_label && p.repo_label.toLowerCase() === lower) ||
      (p.computer_id && p.computer_id.toLowerCase() === lower) ||
      (p.host_label && p.host_label.toLowerCase() === lower),
  );
  if (exactFieldOnline.length > 0) {
    const hasLocal = exactFieldOnline.some((p) => p.location === "local");
    const hasCloud = exactFieldOnline.some((p) => p.location === "cloud");
    if (!location && hasCloud && !hasLocal) {
      return failClosedUnflaggedCloud(exactFieldOnline, findMatchingLocalSessionCandidates());
    }
    if (exactFieldOnline.length === 1) {
      return { status: "matched", peer: exactFieldOnline[0], candidates: exactFieldOnline, autoRegistered: false };
    }
    return buildAmbiguousResult(needle, exactFieldOnline, { location, command, cliDir, homeDir, env });
  }

  // 7. Fuzzy substring across online peers (never let cloud untrusted metadata hijack local intent unless --cloud)
  const fuzzyOnline = signalPeers.filter((p) => {
    const allowSummaryMatch = p.location === "local" || location === "cloud";
    return (
      (p.repo_label && p.repo_label.toLowerCase().includes(lower)) ||
      (allowSummaryMatch && p.summary && p.summary.toLowerCase().includes(lower)) ||
      (allowSummaryMatch && p.title && p.title.toLowerCase().includes(lower)) ||
      p.peer_id.toLowerCase().includes(lower) ||
      (p.host_label && p.host_label.toLowerCase().includes(lower)) ||
      (p.computer_id && p.computer_id.toLowerCase().includes(lower))
    );
  });
  if (fuzzyOnline.length > 0) {
    const hasLocal = fuzzyOnline.some((p) => p.location === "local");
    const hasCloud = fuzzyOnline.some((p) => p.location === "cloud");
    if (!location && hasCloud && !hasLocal) {
      return failClosedUnflaggedCloud(fuzzyOnline, findMatchingLocalSessionCandidates());
    }
    if (fuzzyOnline.length === 1) {
      return { status: "matched", peer: fuzzyOnline[0], candidates: fuzzyOnline, autoRegistered: false };
    }
    return buildAmbiguousResult(needle, fuzzyOnline, { location, command, cliDir, homeDir, env });
  }

  // 8. Exact session_id or repo/title match in discovered local sessions.
  //    UUID/explicit session-ID needles check direct uncapped lookup BEFORE fuzzy title substrings
  //    so a recent thread mentioning an older UUID in its title cannot hijack exact ID resolution,
  //    while plain repo/title words check matchingSessions first without triggering a second disk/agy scan.
  const allSessions = getCachedAllSessions();
  const exactDiscoveredSession = allSessions.find((s) => String(s.session_id || "").toLowerCase() === lower);
  if (exactDiscoveredSession) {
    return finalizeCandidate(sessionToCandidatePeer(exactDiscoveredSession, { homeDir, env }));
  }

  const canDeepLookup =
    discoverSessionsImpl === discoverLocalSessionsWithMeta &&
    SAFE_SESSION_REF_RE.test(needle) &&
    location !== "cloud";
  const looksLikeSessionId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(needle) ||
    (/^(?:sess|conv|thread|chat)[-_.:]/i.test(needle) && /\d/.test(needle));

  let deepLookupRan = false;
  if (canDeepLookup && looksLikeSessionId) {
    deepLookupRan = true;
    const deepSession = findLocalSessionById(needle, { homeDir, env });
    if (deepSession && !isSelfSession(deepSession)) {
      return finalizeCandidate(sessionToCandidatePeer(deepSession, { homeDir, env }));
    }
  }

  const matchingSessions = allSessions.filter(
    (s) =>
      (s.repo_label && s.repo_label.toLowerCase().includes(lower)) ||
      (s.title && s.title.toLowerCase().includes(lower)),
  );
  if (matchingSessions.length === 1) {
    return finalizeCandidate(sessionToCandidatePeer(matchingSessions[0], { homeDir, env }));
  }
  if (matchingSessions.length > 1) {
    const cands = matchingSessions.slice(0, 6).map((s) => sessionToCandidatePeer(s, { homeDir, env }));
    return buildAmbiguousResult(needle, cands, { location, command, cliDir, homeDir, env });
  }

  // Uncapped exact session_id fallback when discovered sessions had zero hits and discoverSessionsImpl was not overridden
  if (canDeepLookup && !deepLookupRan) {
    const deepSession = findLocalSessionById(needle, { homeDir, env });
    if (deepSession && !isSelfSession(deepSession)) {
      return finalizeCandidate(sessionToCandidatePeer(deepSession, { homeDir, env }));
    }
  }

  return {
    status: "none",
    peer: null,
    candidates: [],
    error: `No active or resumable thread matched "${needle}".`,
    recovery_hint: "Run: hivra mesh ls",
  };
}

function findExecutableOnPath(bin, { env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const pathSep = platform === "win32" ? ";" : ":";
  const parts = String(env?.PATH || "").split(pathSep).filter(Boolean);
  if (platform !== "win32") {
    for (const extra of [path.join(homeDir, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!parts.includes(extra)) parts.push(extra);
    }
  }
  const exts =
    platform === "win32"
      ? String(env?.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  const accessMode = platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;

  for (const dir of parts) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        fs.accessSync(candidate, accessMode);
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return null;
}

export async function runMeshDoctor({
  socketPath = resolveMeshSocketPath(),
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const checks = [];

  // 1. Daemon health
  const healthy = await isMeshDaemonHealthy({ socketPath, timeoutMs: 400 });
  checks.push({
    id: "mesh-daemon",
    name: "Local mesh daemon",
    status: healthy ? "pass" : "fail",
    detail: healthy ? `Running and healthy at ${socketPath}.` : `Not running at ${socketPath}.`,
    fix: healthy ? null : "Run: hivra mesh start",
  });

  // 2. Active coding threads & noise filtering
  if (healthy) {
    try {
      const meta = await listPeersWithMeta({ socketPath, includeEphemeral: false });
      checks.push({
        id: "mesh-threads",
        name: "Active coding threads",
        status: "pass",
        detail: `${meta.peers.length} coding thread(s) visible${meta.hiddenCount > 0 ? ` (${meta.hiddenCount} background/ephemeral run(s) hidden by default)` : ""}.`,
        fix: null,
      });
    } catch (err) {
      checks.push({
        id: "mesh-threads",
        name: "Active coding threads",
        status: "warn",
        detail: `Could not query peers: ${err instanceof Error ? err.message : String(err)}`,
        fix: "Run: hivra mesh restart",
      });
    }
  }

  // 3. Boot autostart & launchd WorkingDirectory / HOME check
  const autostart = getMeshAutostartStatus({ homeDir, platform });
  if (!autostart.enabled) {
    checks.push({
      id: "mesh-autostart",
      name: "OS boot autostart",
      status: "warn",
      detail: `Disabled (${autostart.kind}: ${autostart.filePath}).`,
      fix: "Run: hivra mesh autostart enable",
    });
  } else {
    let unitContent = "";
    let unitFd = null;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      unitFd = fs.openSync(autostart.filePath, openFlags);
      const st = fs.fstatSync(unitFd);
      if (st.isFile() && st.size <= 64 * 1024) {
        unitContent = readBoundedFdUtf8(unitFd, 64 * 1024) || "";
      }
    } catch {
      unitContent = "";
    } finally {
      if (unitFd !== null) {
        try {
          fs.closeSync(unitFd);
        } catch {
          // Ignore close errors.
        }
      }
    }
    const missingWorkdir =
      (platform === "darwin" && (!unitContent.includes("<key>WorkingDirectory</key>") || !unitContent.includes("<key>HOME</key>"))) ||
      (platform === "linux" && !unitContent.includes("WorkingDirectory="));
    checks.push({
      id: "mesh-autostart",
      name: "OS boot autostart",
      status: missingWorkdir ? "warn" : "pass",
      detail: missingWorkdir
        ? `Enabled (${autostart.kind}), but missing WorkingDirectory/HOME — wakes may inherit cwd="/".`
        : `Enabled (${autostart.kind}) with safe WorkingDirectory and HOME.`,
      fix: missingWorkdir ? "Run: hivra mesh autostart enable" : null,
    });
  }

  // 4. macOS TCC-protected skill symlinks check
  if (platform === "darwin") {
    const tccSkills = findTccLinkedSkillEntries(homeDir);
    checks.push({
      id: "macos-tcc-skills",
      name: "macOS launchd TCC skill safety",
      status: "pass",
      detail:
        tccSkills.length > 0
          ? `${tccSkills.length} skill symlink(s) target iCloud/Desktop/Documents (automatically isolated via ephemeral shadow HOME during launchd wakes).`
          : "No TCC-protected skill symlinks detected.",
      fix: null,
      meta: { isolatedSkillCount: tccSkills.length },
    });
  }

  // 5. Wake-capable runtimes on PATH (pure in-process scan, zero subprocess spawning)
  const runtimeBins = [
    { name: "Antigravity", bin: "agy" },
    { name: "Claude Code", bin: "claude" },
    { name: "Codex", bin: "codex" },
    { name: "Gemini CLI", bin: "gemini" },
  ];
  const found = [];
  for (const rt of runtimeBins) {
    const binPath = findExecutableOnPath(rt.bin, { env, homeDir, platform });
    if (binPath) found.push(`${rt.name} (${rt.bin})`);
  }
  checks.push({
    id: "wake-runtimes",
    name: "Wake-capable coding runtimes",
    status: found.length > 0 ? "pass" : "warn",
    detail: found.length > 0 ? `Detected on PATH: ${found.join(", ")}.` : "No wake-capable CLI (agy, claude, codex, gemini) found on PATH.",
    fix: found.length > 0 ? null : "Install agy, claude, or codex and ensure it is on PATH.",
  });

  const ok = checks.every((c) => c.status !== "fail");
  return { ok, socketPath, checks };
}
