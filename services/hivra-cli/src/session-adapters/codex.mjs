import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";

function walkFiles(dir, out = [], maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, out, maxDepth, depth + 1);
    } else if (ent.isFile() && (ent.name.endsWith(".jsonl") || ent.name.endsWith(".json"))) {
      out.push({ full, name: ent.name, mtimeMs: fs.statSync(full).mtimeMs });
    }
  }
  return out;
}

export function findLatestCodexSession({ cwd = process.cwd(), homeDir = os.homedir(), sessionId } = {}) {
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  const files = walkFiles(sessionsRoot).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const absLocal = path.resolve(cwd);

  for (const file of files) {
    if (sessionId && file.name.includes(sessionId)) {
      return { sessionId, filePath: file.full, relPath: path.relative(sessionsRoot, file.full) };
    }
    if (!sessionId) {
      const head = fs.readFileSync(file.full, "utf8").slice(0, 4096);
      if (head.includes(absLocal)) {
        const derivedId = file.name.replace(/\.jsonl$|\.json$/, "");
        return { sessionId: derivedId, filePath: file.full, relPath: path.relative(sessionsRoot, file.full) };
      }
    }
  }
  return null;
}

export function packCodexSession({
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  maxBytes = 2 * 1024 * 1024,
} = {}) {
  const found = findLatestCodexSession({ cwd, homeDir, sessionId });
  if (!found) return null;

  const raw = fs.readFileSync(found.filePath, "utf8");
  const absLocal = path.resolve(cwd);
  const scrubbed = scrubSecretsFromText(raw);
  const redactedCount = scrubbed !== raw ? (scrubbed.match(/\[REDACTED\]/g) || []).length : 0;
  const remapped = scrubbed.split(absLocal).join(remoteCwd);
  const clipped = Buffer.byteLength(remapped, "utf8") > maxBytes
    ? remapped.slice(-maxBytes)
    : remapped;

  return {
    runtime: "codex",
    sessionId: found.sessionId,
    relPath: found.relPath,
    content: clipped,
    redactedSecretMatches: redactedCount,
    resumeCommand: `codex resume ${found.sessionId}`,
  };
}

export function restoreCodexSession({
  packed,
  targetCwd,
  sourceCwd = "/workspace",
  homeDir = os.homedir(),
} = {}) {
  if (!packed?.sessionId || typeof packed.content !== "string") {
    throw new Error("Invalid packed Codex session.");
  }
  const absTarget = path.resolve(targetCwd);
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  const safeRel = path.basename(packed.relPath || `${packed.sessionId}.jsonl`);
  const outPath = path.join(sessionsRoot, safeRel);
  fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
  const remapped = packed.content.split(sourceCwd).join(absTarget);
  fs.writeFileSync(outPath, remapped, { encoding: "utf8", mode: 0o600 });
  return {
    sessionId: packed.sessionId,
    filePath: outPath,
    resumeCommand: `codex resume ${packed.sessionId}`,
  };
}
