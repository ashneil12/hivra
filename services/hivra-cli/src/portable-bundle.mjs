import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { readBoundedRegularFile } from "./cli-ergonomics.mjs";
import { createZipBuffer } from "./zip.mjs";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__", ".ssh", ".aws", ".gnupg", ".kube"]);
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_BUNDLE_ARCHIVE_BYTES = 40 * 1024 * 1024;
const MAX_BUNDLE_ENTRIES = 2000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function isSensitiveRelPath(relPath) {
  const normalized = String(relPath || "").replaceAll("\\", "/");
  const segments = normalized.split("/");
  const cleanSegs = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    let end = trimmed.length;
    while (end > 0 && (trimmed.charCodeAt(end - 1) === 46 || trimmed.charCodeAt(end - 1) === 32)) end -= 1;
    const lower = trimmed.slice(0, end).toLowerCase();
    if (!lower) continue;
    cleanSegs.push(lower);
    if (
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower.endsWith(".pem") ||
      lower.endsWith(".key") ||
      lower.endsWith(".p12") ||
      lower.endsWith(".pfx") ||
      lower.endsWith(".token") ||
      /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/.test(lower) ||
      lower === "credentials.json" ||
      /^service-account.*\.json$/.test(lower) ||
      lower === ".ssh" ||
      lower === ".aws" ||
      lower === ".gnupg" ||
      lower === ".kube" ||
      lower === ".git" ||
      /^git~\d+$/.test(lower) ||
      lower === ".npmrc" ||
      lower === ".netrc"
    ) {
      return true;
    }
  }
  const cleanPath = cleanSegs.join("/");
  if (
    /(?:^|\/)\.hivra\/(?:cli|identity)\.json$/.test(cleanPath) ||
    /(?:^|\/)\.docker\/config\.json$/.test(cleanPath)
  ) {
    return true;
  }
  return false;
}

function walkWorkspace(rootDir, currentDir = rootDir, acc = { files: [], totalBytes: 0 }) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (acc.files.length >= MAX_BUNDLE_ENTRIES) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkWorkspace(rootDir, full, acc);
      continue;
    }
    const rel = path.relative(rootDir, full).replaceAll("\\", "/");
    if (!entry.isFile() || isSensitiveRelPath(rel)) continue;
    const size = statSync(full).size;
    if (size > MAX_SINGLE_FILE_BYTES || acc.totalBytes + size > MAX_TOTAL_BYTES) continue;
    acc.files.push({ rel, full, size });
    acc.totalBytes += size;
  }
  return acc;
}

export function exportAgentBundle({
  name = "hivra-agent",
  workspaceDir,
  outputPath,
  secretKeys = [],
  metadata = {},
} = {}) {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    throw new Error(`Workspace directory not found: ${workspaceDir}`);
  }
  const absRoot = path.resolve(workspaceDir);
  const walked = walkWorkspace(absRoot);
  const checksums = {};
  const zipEntries = [];

  for (const f of walked.files) {
    const content = readFileSync(f.full);
    checksums[f.rel] = createHash("sha256").update(content).digest("hex");
    zipEntries.push({ name: `workspace/${f.rel}`, content });
  }

  const manifest = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    name,
    metadata,
    requiredSecretKeys: [...new Set(secretKeys.map((k) => String(k).trim()).filter(Boolean))].sort(),
    fileCount: walked.files.length,
    checksums,
  };

  zipEntries.unshift({
    name: "manifest.json",
    content: `${JSON.stringify(manifest, null, 2)}\n`,
  });

  const zipBuf = createZipBuffer(zipEntries);
  const target = outputPath
    ? path.resolve(outputPath)
    : path.resolve(process.cwd(), `${name.replace(/[^a-zA-Z0-9._-]/g, "-")}-bundle.zip`);
  let existingStat = null;
  try {
    existingStat = lstatSync(target);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Refusing to write portable bundle to non-regular or symlinked path: ${target}`);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, zipBuf, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
  return { path: target, bytes: zipBuf.length, fileCount: walked.files.length, manifest };
}

function readZipEntriesBounded(buf) {
  const entries = [];
  let offset = 0;
  let totalUncompressed = 0;

  const seenNames = new Set();
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    if (entries.length >= MAX_BUNDLE_ENTRIES + 1) {
      throw new Error(`Bundle exceeds maximum allowed entry count (${MAX_BUNDLE_ENTRIES}).`);
    }
    const flags = buf.readUInt16LE(offset + 6);
    if ((flags & 0x08) !== 0) {
      throw new Error("Unsupported streaming data-descriptor ZIP entry.");
    }
    const compression = buf.readUInt16LE(offset + 8);
    if (compression !== 0 && compression !== 8) {
      throw new Error(`Unsupported ZIP compression method: ${compression}.`);
    }
    const compSize = buf.readUInt32LE(offset + 18);
    const uncompSize = buf.readUInt32LE(offset + 22);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + nameLen + extraLen;
    if (dataStart + compSize > buf.length) {
      throw new Error("Truncated or malformed ZIP archive.");
    }
    if (uncompSize > MAX_SINGLE_FILE_BYTES) {
      throw new Error("ZIP entry exceeds single-file uncompressed size limit.");
    }

    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    if (seenNames.has(name)) {
      throw new Error(`Duplicate ZIP entry detected: ${name}`);
    }
    seenNames.add(name);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const content = compression === 8
      ? inflateRawSync(raw, { maxOutputLength: MAX_SINGLE_FILE_BYTES })
      : raw;

    if (content.length > MAX_SINGLE_FILE_BYTES) {
      throw new Error("Decompressed ZIP entry exceeds single-file size limit.");
    }
    if (name !== "manifest.json") {
      totalUncompressed += content.length;
      if (totalUncompressed > MAX_TOTAL_BYTES) {
        throw new Error("Bundle exceeds maximum total uncompressed size limit.");
      }
    }

    entries.push({ name, content });
    offset = dataStart + compSize;
  }
  if (entries.length === 0) {
    throw new Error("Invalid or empty ZIP archive.");
  }
  if (offset + 4 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
    throw new Error("Truncated or malformed ZIP archive: missing central directory.");
  }
  let hasEocd = false;
  const searchStart = Math.max(offset, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      hasEocd = true;
      break;
    }
  }
  if (!hasEocd) {
    throw new Error("Truncated or malformed ZIP archive: missing end-of-central-directory.");
  }
  return entries;
}

function isOutsideRelativePath(rel) {
  return rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../");
}

function assertDestinationWithinRealRoot(realRoot, destPath) {
  const rel = path.relative(realRoot, destPath);
  if (!rel || isOutsideRelativePath(rel) || path.isAbsolute(rel)) {
    throw new Error(`Symlink escape detected for destination: ${destPath}`);
  }
  let current = realRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused writing through or over symbolic link: ${current}`);
      }
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
  }
}

export function importAgentBundle({ bundlePath, targetDir } = {}) {
  if (!bundlePath) {
    throw new Error(`Bundle file not found: ${bundlePath}`);
  }
  const archiveBytes = readBoundedRegularFile(bundlePath, {
    label: "Bundle archive",
    maxBytes: MAX_BUNDLE_ARCHIVE_BYTES,
    encoding: null,
  });

  const absTarget = path.resolve(targetDir || process.cwd());
  mkdirSync(absTarget, { recursive: true });
  const realTarget = realpathSync(absTarget);

  const entries = readZipEntriesBounded(archiveBytes);
  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) {
    throw new Error("Invalid Hivra portable bundle: missing manifest.json.");
  }
  const manifest = JSON.parse(manifestEntry.content.toString("utf8"));
  if (manifest?.schemaVersion !== 1 || !manifest.checksums || typeof manifest.checksums !== "object") {
    throw new Error("Invalid Hivra portable bundle manifest.");
  }
  const checksums = manifest.checksums;
  const importedFiles = [];

  for (const entry of entries) {
    if (!entry.name.startsWith("workspace/")) continue;
    const rel = entry.name.slice("workspace/".length);
    const relSegs = rel.split("/");
    if (
      !rel ||
      rel.startsWith("/") ||
      rel.endsWith("/") ||
      rel.includes("\\") ||
      rel.includes("\0") ||
      relSegs.some((seg) => !seg || seg === "." || seg === "..")
    ) {
      throw new Error(`Refused unsafe path in bundle: ${entry.name}`);
    }
    if (isSensitiveRelPath(rel)) {
      throw new Error(`Refused importing sensitive file from bundle: ${rel}`);
    }
    if (!Object.hasOwn(checksums, rel) || typeof checksums[rel] !== "string" || !SHA256_HEX_PATTERN.test(checksums[rel])) {
      throw new Error(`Missing or invalid manifest checksum for ${rel}.`);
    }
    const actualSha = createHash("sha256").update(entry.content).digest("hex");
    if (actualSha !== checksums[rel]) {
      throw new Error(`Checksum mismatch for ${rel}.`);
    }

    const dest = path.resolve(realTarget, rel);
    const relCheck = path.relative(realTarget, dest);
    if (isOutsideRelativePath(relCheck) || path.isAbsolute(relCheck)) {
      throw new Error(`Path traversal detected for ${entry.name}`);
    }
    assertDestinationWithinRealRoot(realTarget, dest);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, entry.content);
    importedFiles.push(rel);
  }

  const importedSet = new Set(importedFiles);
  for (const expectedRel of Object.keys(checksums)) {
    if (!importedSet.has(expectedRel)) {
      throw new Error(`Bundle is missing manifest file: ${expectedRel}`);
    }
  }

  return { targetDir: realTarget, importedFiles, manifest };
}
