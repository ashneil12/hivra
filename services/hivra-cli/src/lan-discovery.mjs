import { execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import dgram from "node:dgram";
import os from "node:os";
import { detectGpuInfo, detectInstalledTools, probeLocalLlmRuntimes } from "./local-runtimes.mjs";
import { listMountedNasSharesAsync } from "./nas-storage.mjs";
import { detectPowerState } from "./power-policy.mjs";
import { detectTailnetStatusAsync } from "./tailnet.mjs";

export const HIVRA_LAN_PROTOCOL = "hivra-lan-v1";
export const HIVRA_MULTICAST_ADDR = "224.0.0.251";
export const DEFAULT_DISCOVERY_PORT = 41234;
export const DEFAULT_DAEMON_PORT = 41235;

export function generatePairingCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let chars = "";
  for (let i = 0; i < 8; i += 1) {
    chars += alphabet[randomInt(0, alphabet.length)];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function maskPairingCode(code) {
  const clean = String(code || "").trim().toUpperCase();
  if (clean.length < 4) return "****-****";
  return `${clean.slice(0, 2)}**-**${clean.slice(-2)}`;
}

export function normalizePlatform(raw = process.platform) {
  if (raw === "win32" || raw === "windows") return "windows";
  if (raw === "darwin") return "darwin";
  return "linux";
}

export function listLanIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) {
        addresses.push(entry.address);
      }
    }
  }
  return Array.from(new Set(addresses)).sort();
}

function commandSucceeds(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

export function collectLocalCapabilities({ lidClosedAwake = false, includeTools = true } = {}) {
  const platform = normalizePlatform(process.platform);
  const cpuCores = Math.max(1, os.cpus().length);
  const memoryGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
  const detectedTools = detectInstalledTools();
  const dockerAvailable = detectedTools.includes("docker");
  const wslAvailable = platform === "windows" ? commandSucceeds("wsl", ["--status"]) : false;
  const installedTools = includeTools ? detectedTools : [];
  const gpu = includeTools ? detectGpuInfo() : null;

  return {
    cpuCores,
    memoryGb,
    dockerAvailable,
    wslAvailable,
    lidClosedAwake: Boolean(lidClosedAwake),
    ...(installedTools.length > 0 ? { installedTools } : {}),
    ...(gpu ? { gpu } : {}),
  };
}

export async function collectLocalCapabilitiesAsync({
  lidClosedAwake = false,
  fetchImpl = globalThis.fetch,
  baseCapabilities = null,
} = {}) {
  const base = baseCapabilities ?? collectLocalCapabilities({ lidClosedAwake });
  const [localLlmRuntimes, tailnetRaw, nasMounts] = await Promise.all([
    probeLocalLlmRuntimes({ fetchImpl }),
    detectTailnetStatusAsync(),
    listMountedNasSharesAsync(),
  ]);
  const powerState = detectPowerState();
  const tailnet = tailnetRaw.active
    ? {
        active: true,
        ipv4: tailnetRaw.ipv4 ?? null,
        dnsName: tailnetRaw.dnsName ?? null,
        tailnetName: tailnetRaw.tailnetName ?? null,
      }
    : undefined;
  const {
    localLlmRuntimes: _staleRuntimes,
    tailnet: _staleTailnet,
    nasMounts: _staleNas,
    powerState: _stalePower,
    ...cleanBase
  } = base || {};
  return {
    ...cleanBase,
    ...(localLlmRuntimes.length > 0 ? { localLlmRuntimes } : {}),
    ...(tailnet ? { tailnet } : {}),
    ...(nasMounts.length > 0 ? { nasMounts } : {}),
    ...(powerState.onAcPower !== null || powerState.batteryPercent !== null ? { powerState } : {}),
  };
}

export function formatDiscoverProbe(nonce = randomBytes(8).toString("hex")) {
  return JSON.stringify({
    protocol: HIVRA_LAN_PROTOCOL,
    type: "discover",
    nonce,
  });
}

export function formatHostBeacon({
  nonce,
  nodeId,
  name,
  hostname = os.hostname(),
  platform = normalizePlatform(process.platform),
  arch = process.arch,
  daemonPort = DEFAULT_DAEMON_PORT,
  sshPort = 22,
  lanAddresses = listLanIpv4Addresses(),
  pairingCode,
  capabilities = collectLocalCapabilities(),
}) {
  return JSON.stringify({
    protocol: HIVRA_LAN_PROTOCOL,
    type: "host-beacon",
    nonce: typeof nonce === "string" ? nonce : "",
    nodeId,
    name,
    hostname,
    platform,
    arch,
    daemonPort,
    sshPort,
    lanAddresses,
    pairingHint: maskPairingCode(pairingCode),
    capabilities,
  });
}

export function parseLanPacket(rawBuffer) {
  try {
    const parsed = JSON.parse(Buffer.isBuffer(rawBuffer) ? rawBuffer.toString("utf8") : String(rawBuffer));
    if (!parsed || typeof parsed !== "object" || parsed.protocol !== HIVRA_LAN_PROTOCOL) {
      return null;
    }
    if (parsed.type === "discover" && typeof parsed.nonce === "string" && parsed.nonce.length <= 64) {
      return { protocol: HIVRA_LAN_PROTOCOL, type: "discover", nonce: parsed.nonce };
    }
    if (
      parsed.type === "host-beacon" &&
      typeof parsed.nodeId === "string" &&
      typeof parsed.name === "string" &&
      typeof parsed.hostname === "string" &&
      Number.isInteger(parsed.daemonPort) && parsed.daemonPort >= 1 && parsed.daemonPort <= 65535
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function discoverLanHosts({
  timeoutMs = 2000,
  port = DEFAULT_DISCOVERY_PORT,
  targets = [HIVRA_MULTICAST_ADDR, "255.255.255.255", "127.0.0.1"],
} = {}) {
  return new Promise((resolve) => {
    const nonce = randomBytes(8).toString("hex");
    const probe = Buffer.from(formatDiscoverProbe(nonce), "utf8");
    const discovered = new Map();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      const list = Array.from(discovered.values()).sort((a, b) => a.name.localeCompare(b.name));
      resolve(list);
    };

    socket.on("error", () => finish());
    socket.on("message", (msg, rinfo) => {
      const packet = parseLanPacket(msg);
      if (!packet || packet.type !== "host-beacon") return;
      if (packet.nonce !== nonce) return;
      const address =
        Array.isArray(packet.lanAddresses) && packet.lanAddresses.length > 0 && rinfo.address === "127.0.0.1"
          ? rinfo.address
          : rinfo.address;
      discovered.set(packet.nodeId, {
        nodeId: packet.nodeId,
        name: packet.name,
        hostname: packet.hostname,
        platform: packet.platform,
        arch: packet.arch,
        address,
        lanAddresses: Array.isArray(packet.lanAddresses) ? packet.lanAddresses : [address],
        daemonPort: packet.daemonPort,
        sshPort: packet.sshPort ?? 22,
        pairingHint: packet.pairingHint ?? "****-****",
        capabilities: packet.capabilities ?? {},
      });
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Broadcast optional on restricted interfaces.
      }
      for (const target of targets) {
        try {
          socket.send(probe, 0, probe.length, port, target);
        } catch {
          // Best-effort per target.
        }
      }
    });

    const effectiveTimeout = Number.isFinite(timeoutMs) ? Math.max(100, Math.min(timeoutMs, 10_000)) : 2000;
    const timer = setTimeout(finish, effectiveTimeout);
  });
}
