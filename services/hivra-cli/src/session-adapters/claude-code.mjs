import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";

export function encodeClaudeProjectDir(cwd) {
  return String(cwd || "")
    .replace(/[^A-Za-z0-9]/g, "-")
    .replace(/-+/g, "-");
}

export function findLatestClaudeSession({ cwd = process.cwd(), homeDir = os.homedir(), sessionId } = {}) {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  if (!fs.existsSync(projectsRoot)) return null;

  const encoded = encodeClaudeProjectDir(path.resolve(cwd));
  const candidateDirs = [path.join(projectsRoot, encoded)];
  if (!fs.existsSync(candidateDirs[0])) {
    // Try matching by basename suffix if path encoding differs slightly
    try {
      const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
      const baseSlug = encodeClaudeProjectDir(path.basename(path.resolve(cwd)));
      for (const ent of entries) {
        if (ent.isDirectory() && ent.name.endsWith(baseSlug)) {
          candidateDirs.push(path.join(projectsRoot, ent.name));
        }
      }
    } catch {
      // Ignore unreadable dir
    }
  }

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    if (sessionId) {
      const exact = path.join(dir, `${sessionId}.jsonl`);
      if (fs.existsSync(exact)) {
        return { sessionId, filePath: exact, projectDir: dir };
      }
    }
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const full = path.join(dir, f);
        return { f, full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length > 0) {
      return {
        sessionId: files[0].f.replace(/\.jsonl$/, ""),
        filePath: files[0].full,
        projectDir: dir,
      };
    }
  }
  return null;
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
  const absLocal = path.resolve(cwd);
  let redactedCount = 0;
  const scrubbed = scrubSecretsFromText(raw);
  if (scrubbed !== raw) {
    redactedCount = (scrubbed.match(/\[REDACTED\]/g) || []).length;
  }
  const remapped = scrubbed.split(absLocal).join(remoteCwd);
  const clipped = Buffer.byteLength(remapped, "utf8") > maxBytes
    ? remapped.slice(-maxBytes)
    : remapped;

  return {
    runtime: "claude-code",
    sessionId: found.sessionId,
    encodedRemoteDir: encodeClaudeProjectDir(remoteCwd),
    jsonl: clipped,
    redactedSecretMatches: redactedCount,
    resumeCommand: `claude --resume ${found.sessionId}`,
  };
}

export function restoreClaudeSession({
  packed,
  targetCwd,
  sourceCwd = "/workspace",
  homeDir = os.homedir(),
} = {}) {
  if (!packed?.sessionId || typeof packed.jsonl !== "string") {
    throw new Error("Invalid packed Claude Code session.");
  }
  const absTarget = path.resolve(targetCwd);
  const encoded = encodeClaudeProjectDir(absTarget);
  const targetDir = path.join(homeDir, ".claude", "projects", encoded);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const remapped = packed.jsonl.split(sourceCwd).join(absTarget);
  const outPath = path.join(targetDir, `${packed.sessionId}.jsonl`);
  fs.writeFileSync(outPath, remapped, { encoding: "utf8", mode: 0o600 });
  return {
    sessionId: packed.sessionId,
    filePath: outPath,
    resumeCommand: `claude --resume ${packed.sessionId}`,
  };
}
