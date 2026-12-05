#!/usr/bin/env node

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomInt,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 12;
const KEY_INFO = Buffer.from("hivra-self-host-setup-code-v1", "utf8");
const KEY_SALT = Buffer.from("hivra-setup-code-salt", "utf8");
const SCRYPT_KEY_LENGTH = 32;

export function normalizeSetupCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatSetupCode(code) {
  const normalized = normalizeSetupCode(code);
  const groups = [];
  for (let i = 0; i < normalized.length; i += 4) {
    groups.push(normalized.slice(i, i + 4));
  }
  return groups.join("-");
}

function resolvePath(dataDir) {
  const base = (dataDir || process.env.HIVRA_DATA_DIR || "/data").trim();
  return path.join(base, "install", "setup-code.json");
}

function deriveKey(secretOverride) {
  const raw = (secretOverride || process.env.ENCRYPTION_KEY || process.env.HIVRA_LOCAL_JWT_SECRET || "").trim();
  if (raw.length < 16) {
    throw new Error("ENCRYPTION_KEY or HIVRA_LOCAL_JWT_SECRET is required.");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(raw, "utf8"), KEY_SALT, KEY_INFO, 32));
}

function encryptCode(rawCode, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(rawCode, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function decryptCode(encoded, key) {
  const parts = String(encoded || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

async function hashCode(rawCode) {
  const salt = randomBytes(16);
  const digest = await scrypt(rawCode, salt, SCRYPT_KEY_LENGTH);
  return `scrypt$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

async function verifyHash(rawCode, encodedHash) {
  const [algorithm, saltValue, digestValue, extra] = String(encodedHash || "").split("$");
  if (algorithm !== "scrypt" || !saltValue || !digestValue || extra !== undefined) return false;
  try {
    const salt = Buffer.from(saltValue, "base64url");
    const expected = Buffer.from(digestValue, "base64url");
    if (salt.length < 16 || expected.length !== SCRYPT_KEY_LENGTH) return false;
    const actual = await scrypt(rawCode, salt, expected.length);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function readStored(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed?.hash === "string" && typeof parsed?.encryptedCode === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function readCurrentSetupCode({ dataDir, secretKey } = {}) {
  const filePath = resolvePath(dataDir);
  const stored = readStored(filePath);
  if (!stored) return null;
  const raw = decryptCode(stored.encryptedCode, deriveKey(secretKey));
  if (!raw) return null;
  return (await verifyHash(raw, stored.hash)) ? formatSetupCode(raw) : null;
}

export async function ensureSetupCode({ dataDir, secretKey } = {}) {
  const existing = await readCurrentSetupCode({ dataDir, secretKey });
  if (existing) return existing;

  let rawCode = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    rawCode += ALPHABET[randomInt(0, ALPHABET.length)];
  }
  const filePath = resolvePath(dataDir);
  const record = {
    hash: await hashCode(rawCode),
    encryptedCode: encryptCode(rawCode, deriveKey(secretKey)),
    createdAt: new Date().toISOString(),
  };

  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, filePath);
  chmodSync(filePath, 0o600);
  return formatSetupCode(rawCode);
}

export async function verifySetupCode(given, { dataDir } = {}) {
  const normalized = normalizeSetupCode(given);
  if (normalized.length !== CODE_LENGTH) return false;
  const stored = readStored(resolvePath(dataDir));
  if (!stored) return false;
  return verifyHash(normalized, stored.hash);
}

export function clearSetupCode({ dataDir } = {}) {
  const filePath = resolvePath(dataDir);
  if (existsSync(filePath)) rmSync(filePath, { force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd = "show", arg = ""] = process.argv.slice(2);
  (async () => {
    if (cmd === "ensure") {
      const code = await ensureSetupCode();
      process.stdout.write(`${code}\n`);
    } else if (cmd === "show") {
      const code = await readCurrentSetupCode();
      if (!code) {
        process.stderr.write("No pending setup code (setup may already be complete).\n");
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`${code}\n`);
    } else if (cmd === "verify") {
      const ok = await verifySetupCode(arg);
      process.stdout.write(`${ok ? "valid" : "invalid"}\n`);
      if (!ok) process.exitCode = 1;
    } else if (cmd === "clear") {
      clearSetupCode();
    } else {
      process.stderr.write("Usage: setup-code.mjs <ensure|show|verify <code>|clear>\n");
      process.exitCode = 2;
    }
  })().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
