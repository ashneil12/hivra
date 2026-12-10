import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveEffectiveCliDir } from "../hook-utils.mjs";
import { deriveRepoSlug, inspectGitWorkspace } from "../local-memory.mjs";

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

export function resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof accountabilityDir === "string" && accountabilityDir.trim()) {
    return path.resolve(accountabilityDir.trim());
  }
  if (typeof env?.HIVRA_ACCOUNTABILITY_DIR === "string" && env.HIVRA_ACCOUNTABILITY_DIR.trim()) {
    return path.resolve(env.HIVRA_ACCOUNTABILITY_DIR.trim());
  }
  const baseCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  return path.join(baseCliDir, "accountability");
}

export function resolveRealPathSafe(targetPath) {
  const abs = path.resolve(String(targetPath || ""));
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up to nearest existing ancestor so symlinks on parent dirs are still resolved
    const tail = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
      if (fs.existsSync(cur)) {
        try {
          return path.join(fs.realpathSync(cur), ...tail);
        } catch {
          return abs;
        }
      }
    }
  }
}

export function isPathInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  let t = resolveRealPathSafe(targetPath);
  let p = resolveRealPathSafe(parentDir);
  if (CASE_INSENSITIVE_FS) {
    t = t.toLowerCase();
    p = p.toLowerCase();
  }
  return t === p || t.startsWith(`${p}${path.sep}`);
}

export function stableStringify(value) {
  if (value && typeof value === "object" && typeof value.toJSON === "function") {
    return stableStringify(value.toJSON());
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value
      .map((v) => (v === undefined || typeof v === "function" || typeof v === "symbol" ? "null" : stableStringify(v)))
      .join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== "function" && typeof value[k] !== "symbol")
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }
  fs.renameSync(tmpPath, filePath);
}

export function lockFileReadOnly(filePath) {
  try {
    fs.chmodSync(filePath, 0o444);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }
}

export function loadOrCreateIntegrityKey(baseDir, explicitKey) {
  if (typeof explicitKey === "string" && explicitKey.length > 0) return explicitKey;
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(baseDir, ".hmac-key");
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(32).toString("hex");
  try {
    const fd = fs.openSync(keyPath, "wx", 0o600);
    fs.writeFileSync(fd, `${generated}\n`, "utf8");
    fs.closeSync(fd);
    return generated;
  } catch (err) {
    if (err?.code === "EEXIST" && fs.existsSync(keyPath)) {
      const raced = fs.readFileSync(keyPath, "utf8").trim();
      if (raced.length >= 32) return raced;
    }
    writeFileAtomic(keyPath, `${generated}\n`, { mode: 0o600 });
    return generated;
  }
}

export function signRecord(payload, hmacKey) {
  const canonical = stableStringify(payload);
  const digest = crypto.createHmac("sha256", hmacKey).update(canonical, "utf8").digest("hex");
  return {
    ...payload,
    integrity: {
      alg: "hmac-sha256",
      digest,
    },
  };
}

export function verifySignedRecord(record, hmacKey) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { valid: false, reason: "malformed_record" };
  }
  const integrity = record.integrity;
  if (!integrity || integrity.alg !== "hmac-sha256" || typeof integrity.digest !== "string" || !/^[a-f0-9]{64}$/i.test(integrity.digest)) {
    return { valid: false, reason: "missing_or_invalid_integrity_block" };
  }
  const { integrity: _ignored, ...payload } = record;
  const expected = crypto.createHmac("sha256", hmacKey).update(stableStringify(payload), "utf8").digest("hex");
  const a = Buffer.from(integrity.digest.toLowerCase(), "hex");
  const b = Buffer.from(expected.toLowerCase(), "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: "digest_mismatch" };
  }
  return { valid: true, reason: null };
}

function trimEdgeDashes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === "-") start += 1;
  while (end > start && str[end - 1] === "-") end -= 1;
  return str.slice(start, end);
}

export function sanitizeIdSegment(raw, fallback = "item") {
  const cleaned = trimEdgeDashes(
    String(raw || "")
      .trim()
      .slice(0, 512)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-"),
  ).slice(0, 64);
  return trimEdgeDashes(cleaned) || fallback;
}

export function generateRecordId(prefix) {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${sanitizeIdSegment(prefix, "rec")}_${stamp}_${crypto.randomBytes(4).toString("hex")}`;
}

export function captureWorkspaceStamp(cwd = process.cwd()) {
  const resolved = path.resolve(cwd || process.cwd());
  const git = inspectGitWorkspace(resolved);
  if (git) {
    return {
      isGit: true,
      repoRoot: git.topLevel,
      repoName: git.repoName,
      repoSlug: git.repoSlug,
      branch: git.branch,
      headSha: git.headSha,
      dirty: git.dirty,
      dirtyHash: git.dirtyHash,
      dirtyFiles: git.dirtyFiles,
      dirtyCount: git.dirtyCount,
    };
  }
  const baseName = path.basename(resolved) || "workspace";
  return {
    isGit: false,
    repoRoot: resolved,
    repoName: baseName,
    repoSlug: deriveRepoSlug(`${baseName}-${sha256Hex(resolved).slice(0, 8)}`),
    branch: null,
    headSha: "non-git",
    dirty: false,
    dirtyHash: sha256Hex("NON-GIT").slice(0, 16),
    dirtyFiles: [],
    dirtyCount: 0,
  };
}

export function stampsMatch(a, b) {
  if (!a || !b) return false;
  return String(a.headSha || "") === String(b.headSha || "") && String(a.dirtyHash || "") === String(b.dirtyHash || "");
}

function normalizePosix(p) {
  let s = String(p || "").replace(/\\/g, "/");
  while (s.startsWith("./") || s.startsWith("/")) {
    s = s.startsWith("./") ? s.slice(2) : s.slice(1);
  }
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

function matchSegment(pattern, value) {
  let pi = 0;
  let vi = 0;
  let starPi = -1;
  let starVi = -1;
  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === value[vi])) {
      pi += 1;
      vi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi;
      starVi = vi;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starVi += 1;
      vi = starVi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}

export function matchesGlob(filePath, rawPattern) {
  const target = normalizePosix(filePath);
  const pattern = normalizePosix(rawPattern);
  if (!pattern) return false;
  if (pattern === "*" || pattern === "**" || pattern === "**/*") return true;

  const pSegs = pattern.split("/").filter((s) => s.length > 0 && s !== ".");
  const tSegs = target.split("/").filter((s) => s.length > 0 && s !== ".");

  const memo = new Map();
  const walk = (pi, ti) => {
    const key = (pi << 16) | ti;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (pi === pSegs.length && ti === tSegs.length) {
      ok = true;
    } else if (pi < pSegs.length && pSegs[pi] === "**") {
      ok = walk(pi + 1, ti) || (ti < tSegs.length && walk(pi, ti + 1));
    } else if (pi < pSegs.length && ti < tSegs.length) {
      ok = matchSegment(pSegs[pi], tSegs[ti]) && walk(pi + 1, ti + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return walk(0, 0);
}

export function matchesAnyGlob(filePath, patterns = []) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((p) => matchesGlob(filePath, p));
}
