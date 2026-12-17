import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

export const DEFAULT_DENIED_PATH_SEGMENTS = [
  "/.ssh",
  "/.aws",
  "/.gnupg",
  "/.kube",
  "/etc/shadow",
  "/etc/sudoers",
];

function resolvePathSafely(targetPath) {
  const raw = String(targetPath || "");
  if (raw.includes("\0")) {
    throw new Error("Path contains null byte.");
  }
  const abs = path.resolve(raw);
  const pending = [];
  let cursor = abs;

  for (let depth = 0; depth < 64; depth += 1) {
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        pending.unshift(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      // Resolve symlink target even if it is dangling (target does not exist yet).
      const linkTarget = readlinkSync(cursor);
      const nextTarget = path.resolve(path.dirname(cursor), linkTarget);
      cursor = pending.length > 0 ? path.join(nextTarget, ...pending) : nextTarget;
      pending.length = 0;
      continue;
    }

    const realBase = realpathSync(cursor);
    return pending.length > 0 ? path.join(realBase, ...pending) : realBase;
  }

  throw new Error("Too many symbolic link levels while resolving path.");
}

function isWithinRoot(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  const escapes = rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../");
  return rel === "" || (!escapes && !path.isAbsolute(rel));
}

function hasEnvSegment(resolvedPath) {
  const segments = resolvedPath.replaceAll("\\", "/").split("/");
  for (const seg of segments) {
    const trimmed = seg.trim();
    let end = trimmed.length;
    while (end > 0 && (trimmed.charCodeAt(end - 1) === 46 || trimmed.charCodeAt(end - 1) === 32)) end -= 1;
    const clean = trimmed.slice(0, end).toLowerCase();
    if (clean === ".env" || clean.startsWith(".env.")) return true;
  }
  return false;
}

export function createCapabilityBroker({
  allowedRoots = [],
  allowedCapabilities = null,
  denyEnvFiles = true,
  requireAllowedRoots = false,
} = {}) {
  const normalizedRoots = allowedRoots
    .filter((r) => typeof r === "string" && r.trim().length > 0 && !r.includes("\0"))
    .map((r) => resolvePathSafely(r));
  const capSet = Array.isArray(allowedCapabilities) ? new Set(allowedCapabilities) : null;

  return {
    checkCapability(capability) {
      if (capSet && !capSet.has(capability)) {
        return { allowed: false, reason: `Capability '${capability}' is not permitted by this host policy.` };
      }
      return { allowed: true, reason: null };
    },

    checkPath(targetPath, { allowSensitive = false } = {}) {
      if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
        return { allowed: false, resolvedPath: null, reason: "Invalid target path." };
      }
      if (requireAllowedRoots && normalizedRoots.length === 0) {
        return { allowed: false, resolvedPath: null, reason: "No allowed workspace roots configured." };
      }
      let resolved;
      try {
        resolved = resolvePathSafely(targetPath);
      } catch {
        return { allowed: false, resolvedPath: null, reason: "Could not safely resolve target path." };
      }

      const normalizedForward = resolved.replaceAll("\\", "/").toLowerCase();
      if (!allowSensitive) {
        for (const denied of DEFAULT_DENIED_PATH_SEGMENTS) {
          if (normalizedForward.includes(denied + "/") || normalizedForward.endsWith(denied)) {
            return { allowed: false, resolvedPath: resolved, reason: `Access to sensitive path (${denied}) is blocked.` };
          }
        }
        const segs = normalizedForward.split("/").filter(Boolean);
        const hivraSegIdx = segs.indexOf(".hivra");
        if (hivraSegIdx !== -1) {
          const nextSeg = segs[hivraSegIdx + 1];
          const hasNestedHivra = segs.indexOf(".hivra", hivraSegIdx + 2) !== -1;
          const inWorkspaces = nextSeg === "workspaces" && !hasNestedHivra;
          if (!inWorkspaces) {
            return { allowed: false, resolvedPath: resolved, reason: "Access to sensitive path (/.hivra) is blocked." };
          }
        }
        if (denyEnvFiles && hasEnvSegment(resolved)) {
          return { allowed: false, resolvedPath: resolved, reason: "Direct access to .env files is blocked by capability policy." };
        }
      }

      if (normalizedRoots.length > 0 && !normalizedRoots.some((root) => isWithinRoot(resolved, root))) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: "Target path escapes the host's allowed workspace roots.",
        };
      }

      return { allowed: true, resolvedPath: resolved, reason: null };
    },
  };
}
