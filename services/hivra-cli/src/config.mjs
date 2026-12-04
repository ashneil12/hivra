import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveCliDir(overrideDir) {
  const configured = overrideDir || process.env.HIVRA_CLI_DIR;
  return configured ? path.resolve(configured) : path.join(os.homedir(), ".hivra");
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonSecure(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
  chmodSync(filePath, 0o600);
}

export function loadCliConfig(cliDir) {
  const filePath = path.join(resolveCliDir(cliDir), "cli.json");
  return readJsonSafe(filePath) || { url: null, token: null, email: null };
}

export function stripTrailingSlashes(value) {
  const text = String(value || "").trim();
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function saveCliConfig(config, cliDir) {
  const filePath = path.join(resolveCliDir(cliDir), "cli.json");
  const normalized = {
    url: typeof config.url === "string" ? stripTrailingSlashes(config.url) : null,
    token: typeof config.token === "string" && config.token.trim() ? config.token.trim() : null,
    email: typeof config.email === "string" && config.email.trim() ? config.email.trim().toLowerCase() : null,
    updatedAt: new Date().toISOString(),
  };
  writeJsonSecure(filePath, normalized);
  return { filePath, config: normalized };
}

export function hostIdentityPath(cliDir) {
  return path.join(resolveCliDir(cliDir), "host-node", "identity.json");
}

export function loadOrCreateHostIdentity({ cliDir, name } = {}) {
  const filePath = hostIdentityPath(cliDir);
  const existing = readJsonSafe(filePath);
  if (existing && typeof existing.nodeId === "string" && typeof existing.publicKeyPem === "string") {
    if (name && name.trim() && name.trim() !== existing.name) {
      const updated = { ...existing, name: name.trim(), updatedAt: new Date().toISOString() };
      writeJsonSecure(filePath, updated);
      return updated;
    }
    return existing;
  }

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const identity = {
    nodeId: `node-${randomBytes(8).toString("hex")}`,
    name: (name && name.trim()) || os.hostname(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    pairedHubUrl: null,
    heartbeatToken: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeJsonSecure(filePath, identity);
  return identity;
}

export function updateHostIdentity(patch, cliDir) {
  const current = loadOrCreateHostIdentity({ cliDir });
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeJsonSecure(hostIdentityPath(cliDir), next);
  return next;
}
