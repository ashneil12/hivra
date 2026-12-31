import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32 bytes follow.
// Must match dashboard/src/lib/agent-network/agent-key.ts exactly.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const RAW_ED25519_PUBLIC_KEY_BYTES = 32;

export function resolveStateDir(stateDir) {
  if (stateDir && typeof stateDir === "string") {
    return path.resolve(stateDir);
  }
  if (process.env.HIVRA_BRAIN_LINK_DIR && process.env.HIVRA_BRAIN_LINK_DIR.trim()) {
    return path.resolve(process.env.HIVRA_BRAIN_LINK_DIR.trim());
  }
  return path.join(os.homedir(), ".hivra", "brain-link");
}

function ensureStateDir(dir) {
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("Gateway state directory must not be a symlink or non-directory.");
    }
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

function extractRawPublicKeyBase64Url(publicKeyObject) {
  const der = publicKeyObject.export({ type: "spki", format: "der" });
  if (
    der.length !== ED25519_SPKI_PREFIX.length + RAW_ED25519_PUBLIC_KEY_BYTES ||
    !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    throw new Error("Unexpected Ed25519 SPKI DER encoding");
  }
  return der.subarray(ED25519_SPKI_PREFIX.length).toString("base64url");
}

/**
 * Generates an Ed25519 keypair in <stateDir>/agent.key (mode 0600) if missing,
 * or loads the existing one. Returns the privateKey KeyObject and the raw
 * 32-byte public key encoded as 43-char base64url.
 */
export function ensureAgentKeyPair(stateDir) {
  const dir = resolveStateDir(stateDir);
  ensureStateDir(dir);
  const keyPath = path.join(dir, "agent.key");

  let privateKey;
  if (fs.existsSync(keyPath)) {
    const pem = fs.readFileSync(keyPath, "utf8");
    privateKey = crypto.createPrivateKey(pem);
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
  } else {
    const generated = crypto.generateKeyPairSync("ed25519");
    const pem = generated.privateKey.export({ type: "pkcs8", format: "pem" });
    const tmpKeyPath = path.join(dir, `.agent.key.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    try {
      fs.writeFileSync(tmpKeyPath, pem, { encoding: "utf8", mode: 0o600 });
      try { fs.chmodSync(tmpKeyPath, 0o600); } catch {}
      try {
        fs.linkSync(tmpKeyPath, keyPath);
        try { fs.chmodSync(keyPath, 0o600); } catch {}
        privateKey = generated.privateKey;
      } catch (err) {
        if (err?.code === "EEXIST") {
          privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
        } else {
          // Fallback on filesystems without hard links (e.g. FAT/exFAT)
          const fd = fs.openSync(keyPath, "wx", 0o600);
          try { fs.writeFileSync(fd, pem, "utf8"); } finally { fs.closeSync(fd); }
          try { fs.chmodSync(keyPath, 0o600); } catch {}
          privateKey = generated.privateKey;
        }
      }
    } finally {
      try { fs.rmSync(tmpKeyPath, { force: true }); } catch {}
    }
  }

  const publicKeyObject = crypto.createPublicKey(privateKey);
  const publicKey = extractRawPublicKeyBase64Url(publicKeyObject);

  return {
    stateDir: dir,
    keyPath,
    privateKey,
    publicKey,
  };
}

/**
 * Signs [context, orgId.toLowerCase(), principalId.toLowerCase(), nonce].join("\n")
 * with the agent's local Ed25519 private key and returns a base64url signature.
 */
export function signProof(stateDir, { context, orgId, principalId, nonce }) {
  if (!context || !orgId || !principalId || !nonce) {
    throw new Error("signProof requires context, orgId, principalId, and nonce");
  }
  const { privateKey } = ensureAgentKeyPair(stateDir);
  const message = Buffer.from(
    [
      String(context),
      String(orgId).toLowerCase(),
      String(principalId).toLowerCase(),
      String(nonce),
    ].join("\n"),
    "utf8",
  );
  const signature = crypto.sign(null, message, privateKey);
  return signature.toString("base64url");
}

export function getConfigPath(stateDir) {
  return path.join(resolveStateDir(stateDir), "config.json");
}

export function getKeyPath(stateDir) {
  return path.join(resolveStateDir(stateDir), "agent.key");
}

export function inspectConfig(stateDir) {
  const dir = resolveStateDir(stateDir);
  const configPath = path.join(dir, "config.json");
  let dirSt;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "missing", config: null, configPath, error: null };
    }
    return {
      status: "error",
      stateDirError: true,
      config: null,
      configPath,
      error: `Unable to stat gateway state directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (dirSt.isSymbolicLink()) {
    return {
      status: "error",
      stateDirError: true,
      config: null,
      configPath,
      error: "Gateway state directory must not be a symlink.",
    };
  }
  if (!dirSt.isDirectory()) {
    return {
      status: "error",
      stateDirError: true,
      config: null,
      configPath,
      error: "Gateway state path is not a directory.",
    };
  }
  let st;
  try {
    st = fs.lstatSync(configPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "missing", config: null, configPath, error: null };
    }
    return {
      status: "error",
      config: null,
      configPath,
      error: `Unable to stat gateway config: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      status: "error",
      config: null,
      configPath,
      error: "Gateway config.json must not be a symlink.",
    };
  }
  if (!st.isFile()) {
    return {
      status: "error",
      config: null,
      configPath,
      error: "Gateway config.json is not a regular file.",
    };
  }
  let parsed;
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "error",
      config: null,
      configPath,
      error: "Gateway config.json is unreadable or contains invalid JSON.",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "error",
      config: null,
      configPath,
      error: "Gateway config.json must be a JSON object.",
    };
  }
  const gatewayUrlRaw = typeof parsed.gatewayUrl === "string" ? parsed.gatewayUrl.trim() : "";
  const orgId = typeof parsed.orgId === "string" ? parsed.orgId.trim() : "";
  const principalId = typeof parsed.principalId === "string" ? parsed.principalId.trim() : "";
  const publicKey = typeof parsed.publicKey === "string" ? parsed.publicKey.trim() : "";
  if (!gatewayUrlRaw || !orgId || !principalId || !publicKey) {
    return {
      status: "error",
      config: null,
      configPath,
      error: "Gateway config.json is missing required non-empty string fields (gatewayUrl, orgId, principalId, publicKey).",
    };
  }
  let normalizedGatewayUrl;
  try {
    normalizedGatewayUrl = validateGatewayUrl(gatewayUrlRaw);
  } catch (err) {
    return {
      status: "error",
      config: null,
      configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return {
    status: "configured",
    configPath,
    error: null,
    config: {
      gatewayUrl: normalizedGatewayUrl,
      orgId,
      principalId,
      publicKey,
    },
  };
}

export function loadConfig(stateDir) {
  const inspected = inspectConfig(stateDir);
  return inspected.status === "configured" ? inspected.config : null;
}

/**
 * Persists only non-secret link metadata ({ gatewayUrl, orgId, principalId, publicKey })
 * into <stateDir>/config.json with mode 0600. Never writes private keys, nonces, or tokens.
 */
export function validateGatewayUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[?#@]/.test(trimmed)) {
    throw new Error("gatewayUrl must not contain credentials, query parameters, or fragments.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid gatewayUrl "${trimmed}": must be a valid https:// (or loopback http://) URL.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("gatewayUrl must not contain credentials, query parameters, or fragments.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`Refusing insecure gatewayUrl scheme "${parsed.protocol}" for non-loopback host "${host}".`);
  }
  let canonical = `${parsed.origin}${parsed.pathname}`;
  while (canonical.endsWith("/")) canonical = canonical.slice(0, -1);
  return canonical;
}

export function saveConfig(stateDir, cfg) {
  const dir = resolveStateDir(stateDir);
  ensureStateDir(dir);
  if (!cfg || !cfg.gatewayUrl || !cfg.orgId || !cfg.principalId || !cfg.publicKey) {
    throw new Error("saveConfig requires gatewayUrl, orgId, principalId, and publicKey");
  }
  const normalizedGatewayUrl = validateGatewayUrl(cfg.gatewayUrl);
  const sanitized = {
    gatewayUrl: normalizedGatewayUrl,
    orgId: String(cfg.orgId),
    principalId: String(cfg.principalId),
    publicKey: String(cfg.publicKey),
  };
  const configPath = path.join(dir, "config.json");
  let existingSt = null;
  try {
    existingSt = fs.lstatSync(configPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (existingSt && (existingSt.isSymbolicLink() || !existingSt.isFile())) {
    throw new Error("Gateway config.json must not be a symlink or non-regular file.");
  }
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(tmpPath, 0o600); } catch {}
  fs.renameSync(tmpPath, configPath);
  try { fs.chmodSync(configPath, 0o600); } catch {}
  return sanitized;
}
