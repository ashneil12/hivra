import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { expandCwdVariants, remapCwdText } from "./cwd-paths.mjs";

const UUID_EXTRACT_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;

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

function readFirstLine(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (total < 256 * 1024) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(10);
      if (nlIdx !== -1) {
        chunks.push(slice.subarray(0, nlIdx));
        break;
      }
      chunks.push(Buffer.from(slice));
      total += bytesRead;
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parseCodexMeta(filePath, fileName) {
  const firstLine = fileName.endsWith(".json")
    ? fs.readFileSync(filePath, "utf8").slice(0, 65536)
    : readFirstLine(filePath);
  let metaCwd = null;
  let metaId = null;
  try {
    const parsed = JSON.parse(firstLine);
    const payload = parsed?.payload ?? parsed;
    if (typeof payload?.cwd === "string") metaCwd = payload.cwd;
    if (typeof payload?.id === "string" && payload.id.trim()) metaId = payload.id.trim();
  } catch {
    const rawCwdMatch = /"cwd"\s*:\s*"([^"]+)"/.exec(firstLine);
    if (rawCwdMatch?.[1]) metaCwd = rawCwdMatch[1];
  }
  if (!metaId) {
    const uuidMatch = UUID_EXTRACT_RE.exec(fileName);
    metaId = uuidMatch ? uuidMatch[1] : fileName.replace(/\.jsonl$|\.json$/, "");
  }
  return { firstLine, metaCwd, metaId };
}

function clipCodexJsonl(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const lines = String(text || "").split("\n");
  const headerLine = lines[0] || "";
  const headerCost = headerLine ? Buffer.byteLength(headerLine, "utf8") + 1 : 0;
  const remainingBudget = Math.max(0, maxBytes - headerCost);
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const line = lines[i];
    if (!line && i === lines.length - 1) continue;
    const cost = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + cost > remainingBudget && kept.length > 0) break;
    kept.unshift(line);
    bytes += cost;
    if (bytes >= remainingBudget) break;
  }
  const combined = headerLine ? [headerLine, ...kept] : kept;
  return combined.join("\n") + (String(text).endsWith("\n") ? "\n" : "");
}

function safeCodexRelPath(rawRel, fallbackId) {
  const fallback = `${path.basename(String(fallbackId || "session"))}.jsonl`;
  const candidate = String(rawRel || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!candidate || candidate.includes("..") || candidate.includes("\0")) {
    return fallback;
  }
  const normalized = path.posix.normalize(candidate);
  if (normalized.startsWith("..") || path.posix.isAbsolute(normalized)) {
    return fallback;
  }
  return normalized;
}

export function findLatestCodexSession({ cwd = process.cwd(), homeDir = os.homedir(), sessionId } = {}) {
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  const files = walkFiles(sessionsRoot).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cwdVariants = expandCwdVariants(cwd);
  const variantSet = new Set(cwdVariants);

  for (const file of files) {
    const { firstLine, metaCwd, metaId } = parseCodexMeta(file.full, file.name);
    if (sessionId) {
      if (metaId === sessionId || file.name.includes(sessionId)) {
        return {
          sessionId: metaId,
          filePath: file.full,
          relPath: path.relative(sessionsRoot, file.full),
          mtimeMs: file.mtimeMs,
        };
      }
      continue;
    }
    let metaVariants = [];
    if (metaCwd) metaVariants = expandCwdVariants(metaCwd);
    const matchesCwd = metaCwd
      ? metaVariants.some((v) => variantSet.has(v))
      : cwdVariants.some((v) => firstLine.includes(`"${v}"`));
    if (matchesCwd) {
      return {
        sessionId: metaId,
        filePath: file.full,
        relPath: path.relative(sessionsRoot, file.full),
        mtimeMs: file.mtimeMs,
      };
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
  const cwdVariants = expandCwdVariants(cwd);
  const scrubbed = scrubSecretsFromText(raw);
  const redactedCount = scrubbed !== raw ? (scrubbed.match(/\[REDACTED\]/g) || []).length : 0;
  const remapped = remapCwdText(scrubbed, cwdVariants, remoteCwd);
  const clipped = clipCodexJsonl(remapped, maxBytes);

  return {
    runtime: "codex",
    sessionId: found.sessionId,
    relPath: found.relPath,
    mtimeMs: found.mtimeMs,
    content: clipped,
    redactedSecretMatches: redactedCount,
    resumeCommand: `codex resume ${found.sessionId}`,
  };
}

export function restoreCodexSession({
  packed,
  targetCwd,
  sourceCwd = "/workspace",
  sourceWorkspaceCwd = null,
  homeDir = os.homedir(),
} = {}) {
  if (!packed?.sessionId || typeof packed.content !== "string") {
    throw new Error("Invalid packed Codex session.");
  }
  const absTarget = path.resolve(targetCwd);
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  const safeRel = safeCodexRelPath(packed.relPath, packed.sessionId);
  const outPath = path.resolve(sessionsRoot, safeRel);
  if (!outPath.startsWith(sessionsRoot + path.sep) && outPath !== sessionsRoot) {
    throw new Error("Unsafe Codex session relative path.");
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
  const remapped = remapCwdText(
    packed.content,
    [sourceCwd, ...(sourceWorkspaceCwd ? expandCwdVariants(sourceWorkspaceCwd) : [])].sort((a, b) => b.length - a.length),
    absTarget,
  );
  fs.writeFileSync(outPath, remapped, { encoding: "utf8", mode: 0o600 });
  return {
    sessionId: packed.sessionId,
    filePath: outPath,
    resumeCommand: `codex resume ${packed.sessionId}`,
  };
}
