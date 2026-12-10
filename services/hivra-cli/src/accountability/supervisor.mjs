import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  captureWorkspaceStamp,
  resolveAccountabilityDir,
  sanitizeIdSegment,
  sha256Hex,
  writeFileAtomic,
} from "./storage.mjs";

function sessionFilePath(baseDir, sessionKey) {
  const safe = sanitizeIdSegment(sessionKey || "default", "default");
  const suffix = sha256Hex(String(sessionKey || "default")).slice(0, 8);
  return path.join(baseDir, "sessions", `${safe}-${suffix}.json`);
}

function loadSession(baseDir, sessionKey, repoSlug) {
  const file = sessionFilePath(baseDir, sessionKey);
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Fresh state.
    }
  }
  return {
    schemaVersion: 1,
    sessionKey: String(sessionKey || "default").slice(0, 120),
    repoSlug,
    turns: 0,
    editsByFileSinceGreen: {},
    consecutiveSameFailure: { sig: null, count: 0 },
    rootCauseHold: null,
    stopBouncesByHash: {},
    updatedAt: new Date().toISOString(),
  };
}

function saveSession(baseDir, sessionKey, sess) {
  sess.updatedAt = new Date().toISOString();
  writeFileAtomic(sessionFilePath(baseDir, sessionKey), `${JSON.stringify(sess, null, 2)}\n`, { mode: 0o600 });
}

function clearRepoSessionsHold(baseDir, repoSlug, diagnosis = null) {
  const dir = path.join(baseDir, "sessions");
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    try {
      const s = JSON.parse(fs.readFileSync(full, "utf8"));
      if (s && s.repoSlug === repoSlug) {
        s.editsByFileSinceGreen = {};
        s.consecutiveSameFailure = { sig: null, count: 0 };
        s.rootCauseHold = null;
        if (diagnosis) s.lastRootCauseDiagnosis = { diagnosis, at: new Date().toISOString() };
        s.updatedAt = new Date().toISOString();
        writeFileAtomic(full, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
      }
    } catch {
      // Skip corrupt session state.
    }
  }
}

export function recordTrajectoryEvent({
  cwd = process.cwd(),
  sessionKey = "default",
  event = "edit",
  filePath = "",
  errorSignature = "",
  diagnosis = "",
  editStrikeThreshold = 3,
  failRepeatThreshold = 2,
  contextRotTurns = 18,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const stamp = captureWorkspaceStamp(cwd);
  const sess = loadSession(baseDir, sessionKey, stamp.repoSlug);
  sess.repoSlug = stamp.repoSlug;

  let intervention = { action: "continue", reason: null, details: null };

  if (event === "prompt") {
    sess.turns = (sess.turns || 0) + 1;
    if (sess.turns >= contextRotTurns && sess.turns % 6 === 0) {
      intervention = {
        action: "require_handoff",
        reason: `Context rot risk: ${sess.turns} turns in this session without a fresh-context handoff. Run a verified checkpoint and start a clean session for the next task.`,
        details: { turns: sess.turns },
      };
    }
  } else if (event === "verify_pass") {
    sess.editsByFileSinceGreen = {};
    sess.consecutiveSameFailure = { sig: null, count: 0 };
    sess.rootCauseHold = null;
    clearRepoSessionsHold(baseDir, stamp.repoSlug);
  } else if (event === "root_cause_ack") {
    const cleanDiag = String(diagnosis || "").trim();
    if (cleanDiag.length < 8) {
      throw new Error("Root-cause acknowledgement requires a concrete diagnosis explanation (>= 8 chars).");
    }
    sess.rootCauseHold = null;
    sess.editsByFileSinceGreen = {};
    sess.consecutiveSameFailure = { sig: null, count: 0 };
    sess.lastRootCauseDiagnosis = { diagnosis: cleanDiag.slice(0, 500), at: new Date().toISOString() };
    clearRepoSessionsHold(baseDir, stamp.repoSlug, cleanDiag.slice(0, 500));
  } else if (event === "verify_fail") {
    const sig = sha256Hex(String(errorSignature || "fail").trim().slice(0, 300)).slice(0, 12);
    if (sess.consecutiveSameFailure?.sig === sig) {
      sess.consecutiveSameFailure.count += 1;
    } else {
      sess.consecutiveSameFailure = { sig, count: 1 };
    }
    if (sess.consecutiveSameFailure.count >= failRepeatThreshold) {
      sess.rootCauseHold = {
        reason: `Identical failure signature repeated ${sess.consecutiveSameFailure.count} times without architectural diagnosis.`,
        since: new Date().toISOString(),
      };
      intervention = {
        action: "require_root_cause",
        reason: `3-Strike Root-Cause Stop: identical verification failure repeated ${sess.consecutiveSameFailure.count} times. Stop patching symptoms, inspect the underlying architecture/callers, and run hivra verify root-cause "<diagnosis>" before editing again.`,
        details: { repeatCount: sess.consecutiveSameFailure.count, sig },
      };
    }
  } else if (event === "edit" && filePath) {
    const absPath = path.resolve(cwd, String(filePath));
    const relPath = path.relative(stamp.repoRoot, absPath);
    const key = relPath && !relPath.startsWith("..") ? relPath.replace(/\\/g, "/") : path.basename(absPath);
    sess.editsByFileSinceGreen = sess.editsByFileSinceGreen || {};
    const nextCount = (Number(sess.editsByFileSinceGreen[key]) || 0) + 1;
    sess.editsByFileSinceGreen[key] = nextCount;
    if (sess.rootCauseHold) {
      intervention = {
        action: "require_root_cause",
        reason: `Root-Cause Hold active: ${sess.rootCauseHold.reason} Diagnose the root cause and clear with hivra verify root-cause "<diagnosis>", or pass a real verification run.`,
        details: sess.rootCauseHold,
      };
    } else if (nextCount >= editStrikeThreshold) {
      sess.rootCauseHold = {
        reason: `${key} was edited ${nextCount} times without a single passing verification receipt.`,
        file: key,
        count: nextCount,
        since: new Date().toISOString(),
      };
      intervention = {
        action: "require_root_cause",
        reason: `3-Strike Root-Cause Stop: ${key} edited ${nextCount} times without a passing verification run. Stop guessing patches, diagnose root cause, and run a real verification command or hivra verify root-cause "<diagnosis>".`,
        details: { file: key, count: nextCount },
      };
    }
  }

  saveSession(baseDir, sessionKey, sess);
  return { session: sess, intervention };
}

export function recordStopGateBounce({
  cwd = process.cwd(),
  sessionKey = "default",
  maxBounces = 3,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const stamp = captureWorkspaceStamp(cwd);
  const sess = loadSession(baseDir, sessionKey, stamp.repoSlug);
  const hashKey = `${stamp.headSha}:${stamp.dirtyHash}`;
  sess.stopBouncesByHash = sess.stopBouncesByHash || {};
  const count = (Number(sess.stopBouncesByHash[hashKey]) || 0) + 1;
  sess.stopBouncesByHash[hashKey] = count;
  const keys = Object.keys(sess.stopBouncesByHash);
  if (keys.length > 20) {
    for (const k of keys.slice(0, keys.length - 20)) {
      delete sess.stopBouncesByHash[k];
    }
  }
  saveSession(baseDir, sessionKey, sess);
  return {
    bounces: count,
    maxBounces,
    exhausted: count > maxBounces,
  };
}

export function getSupervisorState({
  cwd = process.cwd(),
  sessionKey = "default",
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const stamp = captureWorkspaceStamp(cwd);
  return loadSession(baseDir, sessionKey, stamp.repoSlug);
}
