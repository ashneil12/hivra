import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { expandCwdVariants, remapCwdText } from "./cwd-paths.mjs";

/**
 * Matches Claude Code's exact project-directory naming (~/.claude/projects/<encoded>),
 * which replaces each non-alphanumeric character individually with "-".
 */
export function encodeClaudeProjectDir(cwd) {
  return String(cwd || "").replace(/[^A-Za-z0-9]/g, "-");
}

function encodeLegacyCollapsedClaudeProjectDir(cwd) {
  return String(cwd || "")
    .replace(/[^A-Za-z0-9]/g, "-")
    .replace(/-+/g, "-");
}

export function clipJsonlTailByBytes(text, maxBytes) {
  const raw = String(text || "");
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const hasTrailingNewline = raw.endsWith("\n");
  const budget = hasTrailingNewline ? Math.max(0, maxBytes - 1) : maxBytes;
  const lines = raw.split("\n");
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line && i === lines.length - 1) continue;
    const cost = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + cost > budget) {
      if (kept.length > 0) break;
      continue;
    }
    kept.unshift(line);
    bytes += cost;
    if (bytes >= budget) break;
  }
  if (kept.length === 0) return "";
  return kept.join("\n") + (hasTrailingNewline ? "\n" : "");
}

function latestMtimeInDir(dir, sessionId) {
  if (!fs.existsSync(dir)) return null;
  if (sessionId) {
    const exact = path.join(dir, `${sessionId}.jsonl`);
    return fs.existsSync(exact)
      ? { sessionId, filePath: exact, projectDir: dir, mtimeMs: fs.statSync(exact).mtimeMs }
      : null;
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const full = path.join(dir, f);
      return { f, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) return null;
  return {
    sessionId: files[0].f.replace(/\.jsonl$/, ""),
    filePath: files[0].full,
    projectDir: dir,
    mtimeMs: files[0].mtimeMs,
  };
}

export function findLatestClaudeSession({ cwd = process.cwd(), homeDir = os.homedir(), sessionId } = {}) {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  if (!fs.existsSync(projectsRoot)) return null;

  const cwdVariants = expandCwdVariants(cwd);
  const absCwd = cwdVariants[0] || path.resolve(cwd);
  const candidateDirs = [];
  for (const variant of cwdVariants) {
    candidateDirs.push(
      path.join(projectsRoot, encodeClaudeProjectDir(variant)),
      path.join(projectsRoot, encodeLegacyCollapsedClaudeProjectDir(variant)),
    );
  }
  if (!fs.existsSync(candidateDirs[0]) && !fs.existsSync(candidateDirs[1])) {
    try {
      const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
      const baseSlug = encodeClaudeProjectDir(path.basename(absCwd));
      for (const ent of entries) {
        if (ent.isDirectory() && (ent.name === baseSlug || ent.name.endsWith(`-${baseSlug}`))) {
          candidateDirs.push(path.join(projectsRoot, ent.name));
        }
      }
    } catch {
      // Ignore unreadable dir
    }
  }

  let best = null;
  const seen = new Set();
  for (const dir of candidateDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const found = latestMtimeInDir(dir, sessionId);
    if (found && (!best || found.mtimeMs > best.mtimeMs)) {
      best = found;
    }
  }
  return best;
}

export function packClaudeSession({
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  maxBytes = 2 * 1024 * 1024,
} = {}) {
  const found = findLatestClaudeSession({ cwd, homeDir, sessionId });
  if (!found) return null;

  const raw = fs.readFileSync(found.filePath, "utf8");
  const cwdVariants = expandCwdVariants(cwd);
  let redactedCount = 0;
  const scrubbed = scrubSecretsFromText(raw);
  if (scrubbed !== raw) {
    redactedCount = (scrubbed.match(/\[REDACTED\]/g) || []).length;
  }
  const remapped = remapCwdText(scrubbed, cwdVariants, remoteCwd);
  const clipped = clipJsonlTailByBytes(remapped, maxBytes);

  return {
    runtime: "claude-code",
    sessionId: found.sessionId,
    encodedRemoteDir: encodeClaudeProjectDir(remoteCwd),
    mtimeMs: found.mtimeMs,
    jsonl: clipped,
    redactedSecretMatches: redactedCount,
    resumeCommand: `claude --resume ${found.sessionId}`,
  };
}

export function restoreClaudeSession({
  packed,
  targetCwd,
  sourceCwd = "/workspace",
  sourceWorkspaceCwd = null,
  homeDir = os.homedir(),
} = {}) {
  if (!packed?.sessionId || typeof packed.sessionId !== "string" || typeof packed.jsonl !== "string") {
    throw new Error("Invalid packed Claude Code session.");
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(packed.sessionId) || packed.sessionId === "." || packed.sessionId === ".." || packed.sessionId.includes("..")) {
    throw new Error(`Invalid Claude Code sessionId: "${packed.sessionId}".`);
  }
  const absTarget = path.resolve(targetCwd);
  const encoded = encodeClaudeProjectDir(absTarget);
  const targetDir = path.resolve(homeDir, ".claude", "projects", encoded);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const remapped = remapCwdText(
    packed.jsonl,
    [sourceCwd, ...(sourceWorkspaceCwd ? expandCwdVariants(sourceWorkspaceCwd) : [])].sort((a, b) => b.length - a.length),
    absTarget,
  );
  const outPath = path.resolve(targetDir, `${packed.sessionId}.jsonl`);
  if (!outPath.startsWith(targetDir + path.sep)) {
    throw new Error(`Refused Claude session restore outside target directory: "${packed.sessionId}".`);
  }
  fs.writeFileSync(outPath, remapped, { encoding: "utf8", mode: 0o600 });
  return {
    sessionId: packed.sessionId,
    filePath: outPath,
    resumeCommand: `claude --resume ${packed.sessionId}`,
  };
}
