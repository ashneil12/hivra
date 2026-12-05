import "server-only";

import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { reservedAddressReason } from "@/lib/url-safety";

export interface CheckLine {
  status: "ok" | "warn" | "fail";
  text: string;
}

export interface ServerReportEvaluation {
  status: "ok" | "warn" | "fail";
  canInstall: boolean;
  lines: CheckLine[];
  facts: Record<string, string>;
}

export function parseServerCheckReport(report: string): Record<string, string> {
  const facts: Record<string, string> = {};
  for (const rawLine of String(report || "").split(/\r?\n/)) {
    const match = /^([a-z0-9_]+)=(.*)$/.exec(rawLine.trim());
    if (match) {
      facts[match[1]] = match[2].trim();
    }
  }
  return facts;
}

export function evaluateServerCheckReport(
  report: string,
  options: { local?: boolean } = {},
): ServerReportEvaluation {
  const facts = parseServerCheckReport(report);
  if (!facts.os) {
    return {
      status: "fail",
      canInstall: false,
      facts,
      lines: [
        {
          status: "fail",
          text: "Input does not look like an install.sh --check report. Run install.sh --check and pass its full output.",
        },
      ],
    };
  }

  const lines: CheckLine[] = [];
  const isMac = facts.os === "Darwin";
  if (facts.os !== "Linux" && !(options.local && isMac)) {
    lines.push({
      status: "fail",
      text: isMac
        ? "This is macOS. Use target=self_host_local for local preview, or pick a Linux server for production self-hosting."
        : `Unsupported OS: ${facts.os}. Hivra self-host requires Linux (or macOS for --local).`,
    });
  } else {
    lines.push({
      status: "ok",
      text: `Detected ${facts.distro || facts.os} (${facts.arch || "unknown arch"}).`,
    });
  }

  const arch = facts.arch || "";
  if (arch && !["x86_64", "amd64", "aarch64", "arm64"].includes(arch)) {
    lines.push({ status: "fail", text: `Unsupported CPU architecture: ${arch}. Expected amd64 or arm64.` });
  }

  const cpus = Number.parseInt(facts.cpus || "0", 10);
  const memMb = Number.parseInt(facts.memory_mb || "0", 10);
  const diskMb = Number.parseInt(facts.disk_free_mb || "0", 10);

  if (memMb >= 3500 && cpus >= 2) {
    lines.push({ status: "ok", text: `${cpus} CPUs and ${(memMb / 1024).toFixed(1)} GB RAM.` });
  } else if (memMb >= 1500) {
    lines.push({
      status: "warn",
      text: `${cpus} CPU(s) and ${(memMb / 1024).toFixed(1)} GB RAM. Runs, though 2 CPUs / 4 GB RAM is recommended.`,
    });
  } else {
    lines.push({ status: "fail", text: `Only ${memMb} MB RAM detected. At least 2 GB RAM is required.` });
  }

  if (diskMb > 0 && diskMb < 5120) {
    lines.push({ status: "fail", text: `Only ${(diskMb / 1024).toFixed(1)} GB free disk. At least 5 GB free is required.` });
  } else if (diskMb > 0) {
    lines.push({ status: "ok", text: `${(diskMb / 1024).toFixed(1)} GB free disk available.` });
  }

  if (facts.docker === "yes" && facts.docker_compose === "yes") {
    lines.push({ status: "ok", text: "Docker and Docker Compose v2 are installed." });
  } else {
    lines.push({ status: "fail", text: "Docker Engine and Docker Compose v2 must be installed before running install.sh." });
  }

  if (!options.local) {
    for (const port of ["80", "443"]) {
      const owner = facts[`port_${port}_owner`];
      if (owner && owner !== "none") {
        lines.push({
          status: "warn",
          text: `Port ${port} is currently in use by ${owner}. Free it or use --tunnel-token.`,
        });
      }
    }
  }

  if (facts.installed === "yes") {
    lines.push({ status: "warn", text: `Existing Hivra install detected in ${facts.install_dir || "target directory"}; re-running preserves secrets.` });
  }

  const hasFail = lines.some((l) => l.status === "fail");
  const hasWarn = lines.some((l) => l.status === "warn");
  return {
    status: hasFail ? "fail" : hasWarn ? "warn" : "ok",
    canInstall: !hasFail,
    lines,
    facts,
  };
}

export function isPublicIpAddress(rawIp: string): boolean {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip || net.isIP(ip) === 0) return false;
  return reservedAddressReason(ip) === null;
}

export interface NetworkCheckDeps {
  resolveHost?: (domain: string) => Promise<string[]>;
  probePort?: (ip: string, port: number) => Promise<"open" | "closed" | "timeout">;
  fetchPinnedHealth?: (domain: string, ip: string) => Promise<{ status: number | null; body: string | null; error: string | null }>;
}

async function defaultResolveHost(domain: string): Promise<string[]> {
  const results = await dns.lookup(domain, { all: true, verbatim: true });
  return results.map((r) => r.address);
}

function defaultProbePort(ip: string, port: number): Promise<"open" | "closed" | "timeout"> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: ip, port, timeout: 3000 });
    const done = (state: "open" | "closed" | "timeout") => {
      socket.destroy();
      resolve(state);
    };
    socket.once("connect", () => done("open"));
    socket.once("timeout", () => done("timeout"));
    socket.once("error", () => done("closed"));
  });
}

function defaultFetchPinnedHealth(
  domain: string,
  ip: string,
): Promise<{ status: number | null; body: string | null; error: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number | null; body: string | null; error: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };

    const req = https.request(
      {
        host: ip,
        port: 443,
        path: "/api/self-host/health",
        method: "GET",
        servername: domain,
        headers: { Host: domain, Accept: "application/json" },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 16_384) {
            req.destroy();
            finish({ status: null, body: null, error: "Health response exceeded 16 KB limit." });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish({
            status: res.statusCode ?? null,
            body: Buffer.concat(chunks).toString("utf8"),
            error: null,
          });
        });
        res.on("error", (err) => {
          finish({ status: null, body: null, error: err.message });
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy();
      finish({ status: null, body: null, error: "Timed out after 5s." });
    }, 5000);
    req.once("timeout", () => {
      req.destroy();
      finish({ status: null, body: null, error: "Timed out after 5s." });
    });
    req.once("error", (err) => {
      finish({ status: null, body: null, error: err.message });
    });
    req.end();
  });
}

const VALID_PUBLIC_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export async function checkDomainAndPorts(
  domain: string,
  deps: NetworkCheckDeps = {},
): Promise<{ ok: boolean; domain: string; addresses: string[]; ports: Record<string, string>; error?: string }> {
  const cleanDomain = domain.trim().toLowerCase();
  if (!VALID_PUBLIC_DOMAIN.test(cleanDomain)) {
    return { ok: false, domain: cleanDomain, addresses: [], ports: {}, error: "Invalid public domain name." };
  }
  const resolveHost = deps.resolveHost ?? defaultResolveHost;
  const probePort = deps.probePort ?? defaultProbePort;

  let addresses: string[];
  try {
    addresses = await resolveHost(cleanDomain);
  } catch {
    return { ok: false, domain: cleanDomain, addresses: [], ports: {}, error: "DNS lookup failed for domain." };
  }
  if (addresses.length === 0) {
    return { ok: false, domain: cleanDomain, addresses: [], ports: {}, error: "Domain has no A/AAAA records." };
  }
  if (!addresses.every((ip) => isPublicIpAddress(ip))) {
    return {
      ok: false,
      domain: cleanDomain,
      addresses: [],
      ports: {},
      error: "Refused: domain resolves to a private, loopback, or reserved IP address.",
    };
  }

  const targetIp = addresses[0];
  const [p80, p443] = await Promise.all([probePort(targetIp, 80), probePort(targetIp, 443)]);
  return {
    ok: p80 === "open" && p443 === "open",
    domain: cleanDomain,
    addresses,
    ports: { "80": p80, "443": p443 },
  };
}

export async function checkPanelHealth(
  domain: string,
  deps: NetworkCheckDeps = {},
): Promise<{ ok: boolean; domain: string; status: number | null; needsSetup: boolean | null; error?: string }> {
  const cleanDomain = domain.trim().toLowerCase();
  if (!VALID_PUBLIC_DOMAIN.test(cleanDomain)) {
    return { ok: false, domain: cleanDomain, status: null, needsSetup: null, error: "Invalid public domain name." };
  }
  const resolveHost = deps.resolveHost ?? defaultResolveHost;
  const fetchPinned = deps.fetchPinnedHealth ?? defaultFetchPinnedHealth;

  let addresses: string[];
  try {
    addresses = await resolveHost(cleanDomain);
  } catch {
    return { ok: false, domain: cleanDomain, status: null, needsSetup: null, error: "DNS lookup failed." };
  }
  if (addresses.length === 0 || !addresses.every((ip) => isPublicIpAddress(ip))) {
    return {
      ok: false,
      domain: cleanDomain,
      status: null,
      needsSetup: null,
      error: "Refused: domain does not resolve exclusively to public IP addresses.",
    };
  }

  const res = await fetchPinned(cleanDomain, addresses[0]);
  if (res.error || res.status !== 200) {
    return {
      ok: false,
      domain: cleanDomain,
      status: res.status,
      needsSetup: null,
      error: res.error || `Health endpoint returned HTTP ${res.status}.`,
    };
  }

  try {
    const parsed = JSON.parse(res.body || "{}") as { status?: string; setup?: { needsSetup?: boolean | null } };
    return {
      ok: parsed.status === "healthy",
      domain: cleanDomain,
      status: 200,
      needsSetup: typeof parsed.setup?.needsSetup === "boolean" ? parsed.setup.needsSetup : null,
    };
  } catch {
    return {
      ok: false,
      domain: cleanDomain,
      status: 200,
      needsSetup: null,
      error: "Health endpoint did not return valid JSON.",
    };
  }
}
