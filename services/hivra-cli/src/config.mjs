import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveCliDir(overrideDir) {
  const candidate = typeof overrideDir === "string" && overrideDir.trim() ? overrideDir.trim() : "";
  const envCandidate = typeof process.env.HIVRA_CLI_DIR === "string" && process.env.HIVRA_CLI_DIR.trim() ? process.env.HIVRA_CLI_DIR.trim() : "";
  const configured = candidate || envCandidate;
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

function writeJsonSecure(filePath, data, { createOnly = false } = {}) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(3).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    if (createOnly) {
      // Publish the complete file only if another process has not created it.
      linkSync(tmp, filePath);
      rmSync(tmp);
    } else {
      renameSync(tmp, filePath);
    }
    try { chmodSync(filePath, 0o600); } catch {}
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function loadCliConfig(cliDir) {
  const filePath = path.join(resolveCliDir(cliDir), "cli.json");
  const parsed = readJsonSafe(filePath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { url: null, token: null, email: null };
  }
  return parsed;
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
    url: typeof config.url === "string" && stripTrailingSlashes(config.url) ? stripTrailingSlashes(config.url) : null,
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

function readHostIdentity(filePath) {
  let contents;
  try {
    contents = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let identity;
  try {
    identity = JSON.parse(contents);
  } catch {
    // Report malformed and incomplete files with the same recovery instructions.
  }
  if (!identity || typeof identity.nodeId !== "string" || !identity.nodeId ||
      typeof identity.publicKeyPem !== "string" || !identity.publicKeyPem) {
    throw new Error(`Invalid host identity at ${filePath}. Restore the identity file from a backup.`);
  }
  return identity;
}

export function loadOrCreateHostIdentity({ cliDir, name } = {}) {
  const filePath = hostIdentityPath(cliDir);
  const existing = readHostIdentity(filePath);
  if (existing) {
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
  try {
    writeJsonSecure(filePath, identity, { createOnly: true });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const winner = readHostIdentity(filePath);
    if (winner) return winner;
    throw error;
  }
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

export const FEATURE_CATALOG = [
  {
    id: "shared-memory",
    name: "Shared Memory (Zero-MCP)",
    description: "Auto memory brief on session start, passive learning capture on stop, and `hivra mem` CLI.",
    defaultEnabled: true,
  },
  {
    id: "agent-mesh",
    name: "Unified Agent Mesh",
    description: "Local + cloud peer discovery, inbox delivery, peer messaging, and broadcast (`hivra peer`).",
    defaultEnabled: true,
  },
  {
    id: "cloud-move",
    name: "Local <-> Cloud Move",
    description: "Full session transfer and stay-in-app cloud delegation (`hivra move`).",
    defaultEnabled: true,
  },
  {
    id: "mcp-server",
    name: "MCP Server Integration",
    description: "Optional MCP server entries in coding-agent configs (disable for pure Zero-MCP mode).",
    defaultEnabled: true,
  },
  {
    id: "agent-hooks",
    name: "Automatic Agent Hooks",
    description: "Passive Claude Code & Codex lifecycle hooks for turn-1 awareness and inbox delivery.",
    defaultEnabled: true,
  },
  {
    id: "code-quality",
    name: "Autonomous Code Quality",
    description: "Playbook routing, pre-commit anti-test-cheat & suppression guards, blast-radius checks, high-risk review triggers, and Anti-Scope-Drift outcome receipts.",
    defaultEnabled: true,
  },
  {
    id: "peer-wake",
    name: "Headless Peer Wake",
    description: "Allow sibling peers to wake idle local agents on `hivra peer ask --wake`.",
    defaultEnabled: true,
  },
  {
    id: "cloud-peer-wake",
    name: "Cloud-to-Local Peer Wake",
    description: "Allow invited personal-org cloud peers to wake idle local agents at read-only observe tier.",
    defaultEnabled: true,
  },
  {
    id: "host-mode",
    name: "Host Mode",
    description: "Use this computer as a paired Hivra Host for remote terminal, agents, and LAN discovery.",
    defaultEnabled: false,
  },
];

export const FEATURE_IDS = FEATURE_CATALOG.map((f) => f.id);

export const DEFAULT_FEATURES = Object.fromEntries(
  FEATURE_CATALOG.map((f) => [f.id, f.defaultEnabled]),
);

const FEATURE_ALIASES = {
  memory: "shared-memory",
  "shared_memory": "shared-memory",
  mesh: "agent-mesh",
  "agent_mesh": "agent-mesh",
  move: "cloud-move",
  "cloud_move": "cloud-move",
  mcp: "mcp-server",
  "mcp_server": "mcp-server",
  hooks: "agent-hooks",
  "agent_hooks": "agent-hooks",
  quality: "code-quality",
  "code_quality": "code-quality",
  wake: "peer-wake",
  "peer_wake": "peer-wake",
  "cloud-wake": "cloud-peer-wake",
  "cloud_wake": "cloud-peer-wake",
  "cloud_peer_wake": "cloud-peer-wake",
  host: "host-mode",
  "host_mode": "host-mode",
};

export function normalizeFeatureName(raw) {
  const cleaned = String(raw || "").trim().toLowerCase();
  const mapped = FEATURE_ALIASES[cleaned] || cleaned;
  if (!FEATURE_IDS.includes(mapped)) {
    throw new Error(`Unknown feature "${raw}". Valid features: ${FEATURE_IDS.join(", ")}`);
  }
  return mapped;
}

export function featuresFilePath(cliDir) {
  return path.join(resolveCliDir(cliDir), "features.json");
}

export function loadFeatures(cliDir) {
  const stored = readJsonSafe(featuresFilePath(cliDir));
  const storedMap = stored && typeof stored === "object" && stored.features && typeof stored.features === "object"
    ? stored.features
    : {};
  const merged = { ...DEFAULT_FEATURES };
  for (const id of FEATURE_IDS) {
    if (typeof storedMap[id] === "boolean") {
      merged[id] = storedMap[id];
    }
  }
  return merged;
}

export function saveFeatures(patch, cliDir) {
  const current = loadFeatures(cliDir);
  const next = { ...current };
  if (patch && typeof patch === "object") {
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === "boolean") {
        const id = normalizeFeatureName(k);
        next[id] = v;
      }
    }
  }
  const filePath = featuresFilePath(cliDir);
  const payload = {
    version: 1,
    features: next,
    updatedAt: new Date().toISOString(),
  };
  writeJsonSecure(filePath, payload);
  return { filePath, features: next, updatedAt: payload.updatedAt };
}

export function isFeatureEnabled(featureId, cliDir) {
  const id = normalizeFeatureName(featureId);
  return Boolean(loadFeatures(cliDir)[id]);
}

const RESERVED_ALIASES = new Set(["local", "cloud", "all", "ls", "list", "set", "rm", "remove", "watch", "alias"]);

export function normalizeAliasName(raw) {
  const cleaned = String(raw || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleaned) || RESERVED_ALIASES.has(cleaned)) {
    throw Object.assign(
      new Error(
        `Invalid alias "${raw}". Use 1-32 lowercase letters, digits, '-' or '_' (avoid reserved words like local/cloud/all).`,
      ),
      { status: 400, code: "invalid_alias" },
    );
  }
  return cleaned;
}

export function peerAliasesFilePath(cliDir) {
  return path.join(resolveCliDir(cliDir), "peer-aliases.json");
}

export function loadPeerAliases(cliDir) {
  const stored = readJsonSafe(peerAliasesFilePath(cliDir));
  const map = stored && typeof stored === "object" && stored.aliases && typeof stored.aliases === "object"
    ? stored.aliases
    : {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === "string" && v.trim()) {
      try {
        out[normalizeAliasName(k)] = v.trim();
      } catch {
        // Skip invalid stored alias.
      }
    }
  }
  return out;
}

export function savePeerAliases(aliases, cliDir) {
  const cleaned = {};
  if (aliases && typeof aliases === "object") {
    for (const [k, v] of Object.entries(aliases)) {
      if (typeof v === "string" && v.trim()) {
        cleaned[normalizeAliasName(k)] = v.trim();
      }
    }
  }
  const filePath = peerAliasesFilePath(cliDir);
  writeJsonSecure(filePath, {
    version: 1,
    aliases: cleaned,
    updatedAt: new Date().toISOString(),
  });
  return { filePath, aliases: cleaned };
}
