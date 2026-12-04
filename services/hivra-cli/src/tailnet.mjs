import { execFile, execFileSync } from "node:child_process";
import os from "node:os";

export function isTailscaleCgnatIpv4(ip) {
  if (typeof ip !== "string") return false;
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number.parseInt(p, 10) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  // RFC 6598 CGNAT range used by Tailscale (first octet 100, second octet 64..127).
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

export function findInterfaceTailscaleIp(interfaces = os.networkInterfaces()) {
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      if (entry.family === "IPv4" && isTailscaleCgnatIpv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

export function parseTailscaleStatusJson(rawJson) {
  let parsed;
  try {
    parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self : null;
  const selfIps = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.map(String) : [];
  const ipv4 = selfIps.find((ip) => isTailscaleCgnatIpv4(ip)) || null;
  const rawDns = typeof self?.DNSName === "string" ? self.DNSName.trim() : "";
  const dnsName = rawDns.endsWith(".") ? rawDns.slice(0, -1) : rawDns || null;
  const tailnetName =
    typeof parsed.MagicDNSSuffix === "string" && parsed.MagicDNSSuffix.trim()
      ? parsed.MagicDNSSuffix.trim()
      : typeof parsed.CurrentTailnet?.Name === "string"
        ? parsed.CurrentTailnet.Name.trim()
        : null;
  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : "Unknown";
  const running = backendState === "Running";

  const peers = [];
  if (parsed.Peer && typeof parsed.Peer === "object") {
    for (const peer of Object.values(parsed.Peer)) {
      if (!peer || typeof peer !== "object") continue;
      const pIps = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs.map(String) : [];
      const pIp = pIps.find((ip) => isTailscaleCgnatIpv4(ip)) || null;
      const pDnsRaw = typeof peer.DNSName === "string" ? peer.DNSName.trim() : "";
      const pDns = pDnsRaw.endsWith(".") ? pDnsRaw.slice(0, -1) : pDnsRaw || null;
      peers.push({
        hostName: typeof peer.HostName === "string" ? peer.HostName : pDns || pIp || "peer",
        dnsName: pDns,
        tailscaleIp: pIp,
        online: Boolean(peer.Online),
        os: typeof peer.OS === "string" ? peer.OS : null,
      });
    }
  }

  return {
    installed: true,
    active: running,
    backendState,
    ipv4,
    dnsName,
    tailnetName,
    peers: peers.slice(0, 64),
  };
}

export function detectTailnetStatus({
  execImpl = execFileSync,
  interfaces = os.networkInterfaces(),
} = {}) {
  try {
    const raw = execImpl("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = parseTailscaleStatusJson(raw);
    if (parsed) return parsed;
  } catch {
    // tailscale CLI unavailable or daemon stopped; check CGNAT network interfaces.
  }

  const ifaceIp = findInterfaceTailscaleIp(interfaces);
  return {
    installed: Boolean(ifaceIp),
    active: Boolean(ifaceIp),
    backendState: ifaceIp ? "Running" : "NotInstalled",
    ipv4: ifaceIp,
    dnsName: null,
    tailnetName: null,
    peers: [],
  };
}

export async function detectTailnetStatusAsync({ interfaces = os.networkInterfaces() } = {}) {
  const raw = await new Promise((resolve) => {
    try {
      execFile("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 1_500 }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    } catch {
      resolve(null);
    }
  });
  if (raw) {
    const parsed = parseTailscaleStatusJson(raw);
    if (parsed) return parsed;
  }
  const ifaceIp = findInterfaceTailscaleIp(interfaces);
  return {
    installed: Boolean(ifaceIp),
    active: Boolean(ifaceIp),
    backendState: ifaceIp ? "Running" : "NotInstalled",
    ipv4: ifaceIp,
    dnsName: null,
    tailnetName: null,
    peers: [],
  };
}
