import { PUBLIC_SUPABASE_DEFAULT_JWT_SECRET } from "@/lib/self-host/config";
import "server-only";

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
import { promisify } from "node:util";

import { isLocalAuthMode } from "./config";

const scrypt = promisify(scryptCallback);

export const SETUP_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const SETUP_CODE_LENGTH = 12;
const KEY_INFO = Buffer.from("hivra-self-host-setup-code-v1", "utf8");
const KEY_SALT = Buffer.from("hivra-setup-code-salt", "utf8");
const SCRYPT_KEY_LENGTH = 32;

interface StoredSetupCodeRecord {
  hash: string;
  encryptedCode: string;
  createdAt: string;
}

export interface SetupCodeOptions {
  dataDir?: string;
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

export function isSetupCodeRequired(env: Record<string, string | undefined> = process.env): boolean {
  const authMode = (env.HIVRA_AUTH_MODE || env.NEXT_PUBLIC_HIVRA_AUTH_MODE || "").trim().toLowerCase();
  if (authMode !== "local") return false;
  if (env.HIVRA_OPERATOR_PASSWORD_HASH?.trim()) return false;

  const explicit = env.HIVRA_SETUP_CODE_REQUIRED?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false") return false;
  if (explicit === "1" || explicit === "true") return true;

  const appUrl = env.NEXT_PUBLIC_APP_URL?.trim();
  if (!appUrl) return true;
  try {
    const parsed = new URL(appUrl);
    return !isLoopbackHostname(parsed.hostname);
  } catch {
    return true;
  }
}

export function normalizeSetupCode(input: string): string {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatSetupCode(code: string): string {
  const normalized = normalizeSetupCode(code);
  const groups: string[] = [];
  for (let i = 0; i < normalized.length; i += 4) {
    groups.push(normalized.slice(i, i + 4));
  }
  return groups.join("-");
}

export function generateRawSetupCode(): string {
  let out = "";
  for (let i = 0; i < SETUP_CODE_LENGTH; i += 1) {
    out += SETUP_CODE_ALPHABET[randomInt(0, SETUP_CODE_ALPHABET.length)];
  }
  return out;
}

export function resolveSetupCodePath(options: SetupCodeOptions = {}): string {
  const env = options.env ?? process.env;
  const baseDir = options.dataDir?.trim() || env.HIVRA_DATA_DIR?.trim() || "/data";
  return path.join(baseDir, "install", "setup-code.json");
}

function deriveWrappingKey(options: SetupCodeOptions = {}): Buffer {
  const env = options.env ?? process.env;
  const rawSecret = (
    options.secretKey ||
    env.ENCRYPTION_KEY ||
    env.HIVRA_LOCAL_JWT_SECRET ||
    ""
  ).trim();
  if (rawSecret.length < 16 || rawSecret === PUBLIC_SUPABASE_DEFAULT_JWT_SECRET) {
    throw new Error("ENCRYPTION_KEY or HIVRA_LOCAL_JWT_SECRET is required to store setup codes.");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(rawSecret, "utf8"), KEY_SALT, KEY_INFO, 32));
}

function encryptCode(rawCode: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(rawCode, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function decryptCode(encoded: string, key: Buffer): string | null {
  const parts = encoded.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

async function hashCode(rawCode: string): Promise<string> {
  const salt = randomBytes(16);
  const digest = (await scrypt(rawCode, salt, SCRYPT_KEY_LENGTH)) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

async function verifyCodeHash(rawCode: string, encodedHash: string): Promise<boolean> {
  const [algorithm, saltValue, digestValue, extra] = encodedHash.split("$");
  if (algorithm !== "scrypt" || !saltValue || !digestValue || extra !== undefined) return false;
  try {
    const salt = Buffer.from(saltValue, "base64url");
    const expected = Buffer.from(digestValue, "base64url");
    if (salt.length < 16 || expected.length !== SCRYPT_KEY_LENGTH) return false;
    const actual = (await scrypt(rawCode, salt, expected.length)) as Buffer;
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function readStoredRecord(filePath: string): StoredSetupCodeRecord | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<StoredSetupCodeRecord>;
    if (
      typeof parsed.hash === "string" &&
      typeof parsed.encryptedCode === "string" &&
      typeof parsed.createdAt === "string"
    ) {
      return parsed as StoredSetupCodeRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export async function readCurrentSetupCode(options: SetupCodeOptions = {}): Promise<string | null> {
  const filePath = resolveSetupCodePath(options);
  const stored = readStoredRecord(filePath);
  if (!stored) return null;
  const key = deriveWrappingKey(options);
  const raw = decryptCode(stored.encryptedCode, key);
  if (!raw) return null;
  const ok = await verifyCodeHash(raw, stored.hash);
  return ok ? formatSetupCode(raw) : null;
}

export async function ensureSetupCode(options: SetupCodeOptions = {}): Promise<string> {
  const existing = await readCurrentSetupCode(options);
  if (existing) return existing;

  const filePath = resolveSetupCodePath(options);
  const rawCode = generateRawSetupCode();
  const key = deriveWrappingKey(options);
  const record: StoredSetupCodeRecord = {
    hash: await hashCode(rawCode),
    encryptedCode: encryptCode(rawCode, key),
    createdAt: new Date().toISOString(),
  };

  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(filePath, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    chmodSync(filePath, 0o600);
    return formatSetupCode(rawCode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      const winner = await readCurrentSetupCode(options);
      if (winner) return winner;
    }
    const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
    return formatSetupCode(rawCode);
  }
}

export async function verifySetupCode(
  given: string | null | undefined,
  options: SetupCodeOptions = {},
): Promise<boolean> {
  const normalized = normalizeSetupCode(given || "");
  if (normalized.length !== SETUP_CODE_LENGTH) return false;
  const filePath = resolveSetupCodePath(options);
  const stored = readStoredRecord(filePath);
  if (!stored) return false;
  return verifyCodeHash(normalized, stored.hash);
}

export function clearSetupCode(options: SetupCodeOptions = {}): void {
  const filePath = resolveSetupCodePath(options);
  if (existsSync(filePath)) {
    rmSync(filePath, { force: true });
  }
}

export function isSetupCodeRequiredInCurrentRuntime(): boolean {
  return isLocalAuthMode() && isSetupCodeRequired(process.env);
}
