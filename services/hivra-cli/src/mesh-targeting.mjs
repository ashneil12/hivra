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

function readBoundedRegularFileSync(filePath, { maxBytes = MAX_SNAPSHOT_BYTES, rejectGroupWorldWritable = false } = {}) {
  let fd = null;
  try {
    const openFlags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 0 || st.size > maxBytes) return null;
    if (rejectGroupWorldWritable && process.platform !== "win32" && (st.mode & 0o022) !== 0) {
      return null;
    }
    const targetBytes = Math.min(st.size, maxBytes);
    if (targetBytes === 0) return "";
    const buf = Buffer.alloc(targetBytes);
    let offset = 0;
    while (offset < targetBytes) {
      const n = fs.readSync(fd, buf, offset, targetBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return null;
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
  try {
    const targetPath = resolveSnapshotPath({ cliDir, homeDir, env });
    if (isSymlinkSafe(path.dirname(targetPath))) return [];
    const raw = readBoundedRegularFileSync(targetPath, {
      maxBytes: MAX_SNAPSHOT_BYTES,
      rejectGroupWorldWritable: true,
    });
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

async function autoRegisterSessionCandidate(candidate, { socketPath, homeDir = os.homedir(), existingPeers = [] } = {}) {
  if (!candidate || !candidate._fromSession) return candidate;
  if (!candidate.session_ref || !SAFE_SESSION_REF_RE.test(String(candidate.session_ref))) {
    return candidate;
  }
  // Never overwrite an already-online live peer with the same peer_id.
  const existingOnline = existingPeers.find((p) => p.peer_id === candidate.peer_id);
  if (existingOnline) return existingOnline;

  let repoRoot = homeDir;
  if (candidate.repo_root && typeof candidate.repo_root === "string") {
    const resolved = path.resolve(candidate.repo_root);
    const isRoot = resolved === path.parse(resolved).root;
    const isTcc = process.platform === "darwin" && resolvesToMacOsTccPath(resolved, homeDir);
    if (!isRoot && !isTcc) {
      try {
        const st = fs.statSync(resolved);
        if (st.isDirectory()) {
          repoRoot = resolved;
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
  return res?.peer || { ...candidate, repo_root: repoRoot };
}

function stripInternalPeerFields(peer) {
  if (!peer || typeof peer !== "object") return peer;
  const { _fromSession, ...rest } = peer;
  return rest;
}

function buildAmbiguousResult(needle, candidates, { location, command, cliDir, homeDir, env }) {
  // Sort identically to formatAmbiguousPeerError so displayed 1..N matches snapshot 1..N exactly.
  const ordered = partitionPeersByLocation(candidates).all.map(stripInternalPeerFields);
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
  const signalPeers = (signalMeta.peers || []).filter((p) => !fromPeerId || p.peer_id !== fromPeerId);
  const selfPeerRecord = fromPeerId ? allPeers.find((p) => p.peer_id === fromPeerId) : null;
  const selfSessionRef = selfPeerRecord?.session_ref ? String(selfPeerRecord.session_ref).toLowerCase() : null;

  const isSelfSession = (s) => {
    if (!s || typeof s !== "object") return false;
    if (selfSessionRef && String(s.session_id || "").toLowerCase() === selfSessionRef) return true;
    if (fromPeerId) {
      const derived = deriveLocalPeerId({
        runtime: s.runtime,
        cwd: s.cwd || homeDir,
        sessionRef: s.session_id,
        env,
      });
      if (derived === fromPeerId) return true;
    }
    return false;
  };

  const sessionCache = new Map();
  const getSessions = (rt = "all") => {
    if (location === "cloud") return [];
    const key = String(rt || "all").toLowerCase();
    if (sessionCache.has(key)) return sessionCache.get(key);
    const { sessions } = discoverSessionsImpl({
      runtime: key,
      limit: 30,
      includeEphemeral: false,
      homeDir,
      env,
    });
    const filtered = (sessions || []).filter((s) => !isSelfSession(s));
    sessionCache.set(key, filtered);
    return filtered;
  };

  const matchResult = (peer, autoRegistered = false) => {
    const clean = stripInternalPeerFields(peer);
    return { status: "matched", peer: clean, candidates: [clean], autoRegistered };
  };

  // 1. Exact peer_id or exact alias across all online peers (skip non-local peer_id for virtual targets;
  // never let fuzzy summaries hijack an offline alias).
  const isVirtual = isVirtualTargetNeedle(lower);
  const exactPeer = allPeers.find(
    (p) =>
      ((p.location === "local" || !isVirtual) && p.peer_id.toLowerCase() === lower) ||
      (p.alias && p.alias.toLowerCase() === lower),
  );
  if (exactPeer) {
    return matchResult(exactPeer, false);
  }

  const offlineAlias = (allMeta.offlineAliases || []).find(
    (a) => a && typeof a.alias === "string" && a.alias.toLowerCase() === lower,
  );
  if (offlineAlias) {
    return {
      status: "none",
      peer: null,
      candidates: [],
      error: `Alias "${needle}" target "${offlineAlias.peer_id}" is currently offline.`,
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
      // Never silently route local questions/git metadata to a cloud peer when both exist without --local / --cloud.
      if (hasLocal && hasCloud && !location) {
        return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
      }
      // Also check resumable local sessions before unflagged `latest` routes off-machine to cloud.
      if (!hasLocal && hasCloud && !location) {
        const localSessions = getSessions(rtNorm || "all");
        if (localSessions.length > 0) {
          const localCands = localSessions.slice(0, 3).map((s) => sessionToCandidatePeer(s, { homeDir, env }));
          return buildAmbiguousResult(needle, [...matchingOnline, ...localCands], {
            location,
            command,
            cliDir,
            homeDir,
            env,
          });
        }
        return {
          status: "none",
          code: "cloud_target_requires_flag",
          peer: null,
          candidates: matchingOnline.map(stripInternalPeerFields),
          error: `Only cloud agent(s) matched "${needle}". Pass --cloud to route off-machine.`,
          recovery_hint: `Re-run with: ${command} ${needle} --cloud`,
        };
      }
      return matchResult(matchingOnline[0], false);
    }
    const sessions = getSessions(rtNorm || "all");
    if (sessions.length > 0) {
      const candidate = sessionToCandidatePeer(sessions[0], { homeDir, env });
      const registered = autoRegister
        ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
        : candidate;
      return matchResult(registered, autoRegister);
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
    const entryIsCloud = entry.location === "cloud" || String(entry.peer_id || "").toLowerCase().startsWith("cloud:");
    if (entry.peer_id) {
      const live = allPeers.find((p) => p.peer_id === entry.peer_id && (!location || p.location === location));
      if (live) {
        return matchResult(live, false);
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
      const registered = autoRegister
        ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
        : candidate;
      return matchResult(registered, autoRegister);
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
      // Never silently pick between local and cloud peers without --local / --cloud.
      if (hasLocal && hasCloud && !location) {
        return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
      }
      if (!hasLocal && hasCloud && !location) {
        const localSessions = getSessions(rtNorm);
        if (localSessions.length > 0) {
          const localCands = localSessions.slice(0, 3).map((s) => sessionToCandidatePeer(s, { homeDir, env }));
          return buildAmbiguousResult(needle, [...matchingOnline, ...localCands], {
            location,
            command,
            cliDir,
            homeDir,
            env,
          });
        }
        return {
          status: "none",
          code: "cloud_target_requires_flag",
          peer: null,
          candidates: matchingOnline.map(stripInternalPeerFields),
          error: `Only cloud ${formatRuntimeDisplayName(rtNorm)} agent(s) matched "${needle}". Pass --cloud to route off-machine.`,
          recovery_hint: `Re-run with: ${command} ${needle} --cloud`,
        };
      }
      if (matchingOnline.length === 1) {
        return matchResult(matchingOnline[0], false);
      }
      const inCwd = matchingOnline.filter((p) => peerMatchesCwd(p, cwd));
      if (inCwd.length === 1) {
        return matchResult(inCwd[0], false);
      }
      return buildAmbiguousResult(needle, matchingOnline, { location, command, cliDir, homeDir, env });
    }

    // No live online peer for this runtime -> auto-resolve latest resumable local session (zero manual checkin!)
    const sessions = getSessions(rtNorm);
    if (sessions.length > 0) {
      const inCwd = sessions.filter((s) => peerMatchesCwd(s, cwd));
      const chosen = inCwd.length > 0 ? inCwd[0] : sessions[0];
      const candidate = sessionToCandidatePeer(chosen, { homeDir, env });
      const registered = autoRegister
        ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
        : candidate;
      return matchResult(registered, autoRegister);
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
  if (!isVirtual) {
    const localSessionPeers = signalPeers.filter(
      (p) => p.location === "local" && p.session_ref && p.session_ref.toLowerCase() === lower,
    );
    if (localSessionPeers.length === 1) {
      return matchResult(localSessionPeers[0], false);
    }
    if (localSessionPeers.length > 1) {
      return buildAmbiguousResult(needle, localSessionPeers, { location, command, cliDir, homeDir, env });
    }
  }

  const findMatchingLocalSessions = () =>
    getSessions("all").filter(
      (s) =>
        (s.repo_label && s.repo_label.toLowerCase().includes(lower)) ||
        (s.title && s.title.toLowerCase().includes(lower)),
    );

  const dedupeLocalSessionCandidates = (onlineMatches, localSessions) => {
    const onlineIds = new Set(onlineMatches.map((p) => String(p.peer_id || "").toLowerCase()));
    const onlineSessionRefs = new Set(
      onlineMatches.map((p) => String(p.session_ref || "").toLowerCase()).filter(Boolean),
    );
    const extra = [];
    for (const s of localSessions) {
      if (extra.length >= 3) break;
      const sid = String(s.session_id || "").toLowerCase();
      if (sid && onlineSessionRefs.has(sid)) continue;
      const cand = sessionToCandidatePeer(s, { homeDir, env });
      if (onlineIds.has(String(cand.peer_id || "").toLowerCase())) continue;
      extra.push(cand);
    }
    return extra;
  };

  // 6. Exact repo_label / computer_id / host_label on online peers (checked before disk/CLI session scan)
  const exactFieldOnline = signalPeers.filter(
    (p) =>
      (p.repo_label && p.repo_label.toLowerCase() === lower) ||
      (p.computer_id && p.computer_id.toLowerCase() === lower) ||
      (p.host_label && p.host_label.toLowerCase() === lower),
  );
  if (exactFieldOnline.length > 0) {
    const hasCloud = exactFieldOnline.some((p) => p.location === "cloud");
    const hasLocal = exactFieldOnline.some((p) => p.location === "local");
    if (hasCloud && !location) {
      const localCands = hasLocal ? [] : dedupeLocalSessionCandidates(exactFieldOnline, findMatchingLocalSessions());
      if (localCands.length > 0) {
        return buildAmbiguousResult(needle, [...exactFieldOnline, ...localCands], {
          location,
          command,
          cliDir,
          homeDir,
          env,
        });
      }
      // If the only match is a cloud peer matched solely by repo_label (not explicit computer_id/host_label),
      // require --cloud so untrusted remote repo labels cannot hijack unflagged local queries.
      const matchedExplicitHost = exactFieldOnline.some(
        (p) =>
          p.location === "cloud" &&
          ((p.computer_id && p.computer_id.toLowerCase() === lower) ||
            (p.host_label && p.host_label.toLowerCase() === lower)),
      );
      if (!matchedExplicitHost && exactFieldOnline.every((p) => p.location === "cloud")) {
        return {
          status: "none",
          code: "cloud_target_requires_flag",
          peer: null,
          candidates: exactFieldOnline.map(stripInternalPeerFields),
          error: `Only cloud agent(s) matched repo "${needle}". Pass --cloud to route off-machine.`,
          recovery_hint: `Re-run with: ${command} ${needle} --cloud`,
        };
      }
    }
    if (exactFieldOnline.length === 1) {
      return matchResult(exactFieldOnline[0], false);
    }
    return buildAmbiguousResult(needle, exactFieldOnline, { location, command, cliDir, homeDir, env });
  }

  // 7. Fuzzy substring across online peers (never let cloud untrusted summary hijack local intent unless --cloud)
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
    const hasCloud = fuzzyOnline.some((p) => p.location === "cloud");
    const hasLocal = fuzzyOnline.some((p) => p.location === "local");
    if (hasCloud && !location) {
      const localCands = hasLocal ? [] : dedupeLocalSessionCandidates(fuzzyOnline, findMatchingLocalSessions());
      if (localCands.length > 0) {
        return buildAmbiguousResult(needle, [...fuzzyOnline, ...localCands], {
          location,
          command,
          cliDir,
          homeDir,
          env,
        });
      }
      if (fuzzyOnline.every((p) => p.location === "cloud")) {
        return {
          status: "none",
          code: "cloud_target_requires_flag",
          peer: null,
          candidates: fuzzyOnline.map(stripInternalPeerFields),
          error: `Only cloud agent(s) matched "${needle}". Pass --cloud to route off-machine.`,
          recovery_hint: `Re-run with: ${command} ${needle} --cloud`,
        };
      }
    }
    if (fuzzyOnline.length === 1) {
      return matchResult(fuzzyOnline[0], false);
    }
    return buildAmbiguousResult(needle, fuzzyOnline, { location, command, cliDir, homeDir, env });
  }

  // 8. Exact session_id or repo/title match in discovered local sessions (only when online peers did not match)
  const allSessions = getSessions("all");
  const exactInWindow = allSessions.find((s) => String(s.session_id || "").toLowerCase() === lower);
  if (exactInWindow) {
    const candidate = sessionToCandidatePeer(exactInWindow, { homeDir, env });
    const registered = autoRegister
      ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
      : candidate;
    return matchResult(registered, autoRegister);
  }

  // Check repo/title matches BEFORE invoking uncapped disk/CLI findLocalSessionById to avoid double full scans.
  const matchingSessions = findMatchingLocalSessions();
  if (matchingSessions.length === 1) {
    const candidate = sessionToCandidatePeer(matchingSessions[0], { homeDir, env });
    const registered = autoRegister
      ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
      : candidate;
    return matchResult(registered, autoRegister);
  }
  if (matchingSessions.length > 1) {
    const cands = matchingSessions.slice(0, 6).map((s) => sessionToCandidatePeer(s, { homeDir, env }));
    return buildAmbiguousResult(needle, cands, { location, command, cliDir, homeDir, env });
  }

  // Uncapped exact session_id lookup (honors discoverSessionsImpl DI & excludes caller self-session).
  if (
    SAFE_SESSION_REF_RE.test(needle) &&
    location !== "cloud" &&
    discoverSessionsImpl === discoverLocalSessionsWithMeta
  ) {
    const exactSession = findLocalSessionById(needle, { homeDir, env });
    if (exactSession && !isSelfSession(exactSession)) {
      const candidate = sessionToCandidatePeer(exactSession, { homeDir, env });
      const registered = autoRegister
        ? await autoRegisterSessionCandidate(candidate, { socketPath, homeDir, existingPeers: allPeers })
        : candidate;
      return matchResult(registered, autoRegister);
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
    const unitContent = readBoundedRegularFileSync(autostart.filePath, { maxBytes: 64 * 1024 }) || "";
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
