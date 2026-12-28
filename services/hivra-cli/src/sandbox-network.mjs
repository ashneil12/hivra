import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listLanIpv4Addresses } from "./lan-discovery.mjs";

export const DEFAULT_AGENT_NETWORK_NAME = "hivra-agent-net";
export const DEFAULT_AGENT_SUBNET_CIDR = "10.240.42.0/24";
export const DEFAULT_AGENT_IMAGE = "node:22-alpine";

const SENSITIVE_ENV_PREFIXES = [
  "HIVRA_",
  "AWS_",
  "OPENAI_",
  "ANTHROPIC_",
  "STRIPE_",
  "SUPABASE_",
  "CLERK_",
  "BETTER_AUTH_",
  "VENICE_",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
];

function parseIpv4Octets(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number.parseInt(p, 10) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums;
}

export function isPrivateSubnetCidr24(cidr) {
  const raw = String(cidr || "").trim();
  const slashIdx = raw.indexOf("/");
  if (slashIdx === -1) return false;
  const ipPart = raw.slice(0, slashIdx);
  const prefix = raw.slice(slashIdx + 1);
  if (prefix !== "24") return false;
  const octets = parseIpv4Octets(ipPart);
  if (!octets || octets[3] !== 0) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export function cidrRangesOverlap(cidrA, cidrB) {
  const parse = (raw) => {
    const s = String(raw || "").trim();
    const slash = s.indexOf("/");
    if (slash === -1) return null;
    const octets = parseIpv4Octets(s.slice(0, slash));
    const prefix = Number.parseInt(s.slice(slash + 1), 10);
    if (!octets || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const ipInt = (((octets[0] << 24) >>> 0) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    const start = (ipInt & mask) >>> 0;
    const end = (start | (~mask >>> 0)) >>> 0;
    return { start, end };
  };
  const a = parse(cidrA);
  const b = parse(cidrB);
  if (!a || !b) return false;
  return a.start <= b.end && b.start <= a.end;
}

export function subnetCollidesWithAddresses(cidr, addresses = [], existingSubnets = []) {
  if (!isPrivateSubnetCidr24(cidr)) return true;
  const [a, b, c] = parseIpv4Octets(cidr.split("/")[0]);
  for (const addr of addresses) {
    const octets = parseIpv4Octets(addr);
    if (octets && octets[0] === a && octets[1] === b && octets[2] === c) {
      return true;
    }
  }
  for (const existingCidr of existingSubnets) {
    if (cidrRangesOverlap(cidr, existingCidr)) {
      return true;
    }
  }
  return false;
}

export function pickNonCollidingSubnet(lanAddresses = listLanIpv4Addresses(), existingSubnets = []) {
  for (let third = 42; third < 250; third += 1) {
    const candidate = `10.240.${third}.0/24`;
    if (!subnetCollidesWithAddresses(candidate, lanAddresses, existingSubnets)) {
      return candidate;
    }
  }
  return DEFAULT_AGENT_SUBNET_CIDR;
}

export function validateSubnetCidr(cidr, lanAddresses = listLanIpv4Addresses()) {
  if (!isPrivateSubnetCidr24(cidr)) {
    throw new Error("Agent subnet must be an RFC1918 /24 CIDR ending in .0/24 (e.g. 10.240.42.0/24).");
  }
  if (subnetCollidesWithAddresses(cidr, lanAddresses)) {
    throw new Error(`Agent subnet ${cidr} collides with a local LAN interface. Pick another /24 subnet.`);
  }
  return cidr.trim();
}

export function planAgentSubnet({
  networkName = DEFAULT_AGENT_NETWORK_NAME,
  subnetCidr = DEFAULT_AGENT_SUBNET_CIDR,
  egressPolicy = "internet-no-lan",
  platform = process.platform,
  lanAddresses = listLanIpv4Addresses(),
} = {}) {
  const safeName = /^[a-zA-Z0-9._-]{2,48}$/.test(networkName)
    ? networkName
    : DEFAULT_AGENT_NETWORK_NAME;
  const validatedCidr = validateSubnetCidr(subnetCidr, lanAddresses);
  const VALID_EGRESS_POLICIES = ["internet-no-lan", "offline", "lan-allowed"];
  if (!VALID_EGRESS_POLICIES.includes(egressPolicy)) {
    throw new Error(
      `Invalid --egress policy "${egressPolicy}". Choose one of: ${VALID_EGRESS_POLICIES.join(", ")}.`,
    );
  }
  const policy = egressPolicy;

  const bridgeName = `br-${safeName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toLowerCase()}`;
  const commands = [];
  const notes = [];

  if (policy === "offline") {
    commands.push([
      "docker",
      "network",
      "create",
      "--driver",
      "bridge",
      "--internal",
      "--subnet",
      validatedCidr,
      "--opt",
      `com.docker.network.bridge.name=${bridgeName}`,
      safeName,
    ]);
    notes.push("Air-gapped internal Docker subnet (--internal): zero internet and zero LAN egress.");
  } else {
    commands.push([
      "docker",
      "network",
      "create",
      "--driver",
      "bridge",
      "--subnet",
      validatedCidr,
      "--opt",
      `com.docker.network.bridge.name=${bridgeName}`,
      safeName,
    ]);
    if (policy === "internet-no-lan") {
      if (platform === "linux") {
        // iptables -I inserts at index 1, so insert DROP rules first and ACCEPT last so intra-subnet ACCEPT sits above all DROPs.
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", "10.0.0.0/8", "-j", "DROP"]);
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", "172.16.0.0/12", "-j", "DROP"]);
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", "192.168.0.0/16", "-j", "DROP"]);
        const tailnetCgnatCidr = `${[100, 64, 0, 0].join(".")}/10`;
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", "169.254.0.0/16", "-j", "DROP"]);
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", tailnetCgnatCidr, "-j", "DROP"]);
        commands.push(["iptables", "-I", "DOCKER-USER", "-s", validatedCidr, "-d", validatedCidr, "-j", "ACCEPT"]);
        notes.push("Linux DOCKER-USER iptables rules block home LAN (RFC1918), Tailscale CGNAT, and link-local/metadata (169.254.0.0/16) while keeping public internet egress.");
      } else {
        notes.push("On macOS/Windows Docker Desktop, the dedicated Docker bridge isolates container networking; use egressPolicy='offline' (--network=none) for strict zero-LAN enforcement without a Linux host firewall.");
      }
    } else {
      notes.push("Dedicated agent bridge created with LAN egress allowed (explicitly opted in).");
    }
  }

  return {
    networkName: safeName,
    bridgeName,
    subnetCidr: validatedCidr,
    egressPolicy: policy,
    platform,
    commands,
    notes,
  };
}

export function inspectAgentSubnet({
  networkName = DEFAULT_AGENT_NETWORK_NAME,
  execImpl = execFileSync,
} = {}) {
  try {
    const raw = execImpl("docker", ["network", "inspect", networkName, "--format", "{{json .}}"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw);
    const subnet = parsed?.IPAM?.Config?.[0]?.Subnet || null;
    return {
      dockerAvailable: true,
      exists: true,
      networkExists: true,
      networkName,
      id: parsed?.Id ? String(parsed.Id).slice(0, 12) : null,
      internal: Boolean(parsed?.Internal),
      subnet,
    };
  } catch {
    let dockerAvailable = false;
    try {
      execImpl("docker", ["info", "--format", "{{.ServerVersion}}"], {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      dockerAvailable = true;
    } catch {
      dockerAvailable = false;
    }
    return {
      dockerAvailable,
      exists: false,
      networkExists: false,
      networkName,
      id: null,
      internal: false,
      subnet: null,
    };
  }
}

export function inspectDockerNetworkSubnets({
  excludeNetwork = DEFAULT_AGENT_NETWORK_NAME,
  execImpl = execFileSync,
} = {}) {
  try {
    const rawIds = execImpl("docker", ["network", "ls", "--format", "{{.Name}}"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const names = String(rawIds || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((name) => name && name !== excludeNetwork);
    if (names.length === 0) return [];
    const inspected = execImpl(
      "docker",
      ["network", "inspect", "--format", "{{json .IPAM.Config}}", ...names],
      { encoding: "utf8", timeout: 4_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    const subnets = [];
    for (const line of String(inspected || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const cfgs = JSON.parse(trimmed);
        if (Array.isArray(cfgs)) {
          for (const cfg of cfgs) {
            if (typeof cfg?.Subnet === "string" && cfg.Subnet.trim()) {
              subnets.push(cfg.Subnet.trim());
            }
          }
        }
      } catch {}
    }
    return subnets;
  } catch {
    return [];
  }
}

export function applyAgentSubnet(options = {}, { execImpl = execFileSync } = {}) {
  const plan = planAgentSubnet(options);
  let existing = inspectAgentSubnet({ networkName: plan.networkName, execImpl });
  const results = [];
  const wantInternal = plan.egressPolicy === "offline";
  const needsRecreate =
    Boolean(existing.exists) &&
    (Boolean(existing.internal) !== wantInternal ||
      (existing.subnet && plan.subnetCidr && existing.subnet !== plan.subnetCidr));

  if (needsRecreate) {
    try {
      execImpl("docker", ["network", "rm", plan.networkName], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      results.push({ command: ["docker", "network", "rm", plan.networkName], status: "removed_mismatched" });
      existing = { ...existing, exists: false };
    } catch (error) {
      results.push({
        command: ["docker", "network", "rm", plan.networkName],
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, plan, results };
    }
  }

  let insertedDropRule = false;
  let acceptRuleCmd = null;
  for (const cmd of plan.commands) {
    if (cmd[0] === "docker" && cmd[1] === "network" && cmd[2] === "create" && existing.exists) {
      const wantInternal = plan.egressPolicy === "offline";
      const subnetMismatch = existing.subnet && existing.subnet !== plan.subnetCidr;
      const internalMismatch = Boolean(existing.internal) !== wantInternal;
      if (subnetMismatch || internalMismatch) {
        results.push({
          command: cmd,
          status: "failed",
          error: `Existing docker network "${plan.networkName}" has subnet=${existing.subnet || "unknown"} internal=${Boolean(existing.internal)}, expected subnet=${plan.subnetCidr} internal=${wantInternal}.`,
        });
        continue;
      }
      results.push({ command: cmd, status: "already_exists" });
      continue;
    }
    if (cmd[0] === "iptables" && cmd[1] === "-I") {
      if (cmd.includes("ACCEPT")) acceptRuleCmd = cmd;
      try {
        execImpl("iptables", ["-C", ...cmd.slice(2)], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        results.push({ command: cmd, status: "already_exists" });
        continue;
      } catch {
        // Rule not yet present; fall through and insert it.
      }
    }
    try {
      execImpl(cmd[0], cmd.slice(1), {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (cmd[0] === "iptables" && cmd[1] === "-I" && cmd.includes("DROP")) {
        insertedDropRule = true;
      }
      results.push({ command: cmd, status: "applied" });
    } catch (error) {
      results.push({
        command: cmd,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (insertedDropRule && acceptRuleCmd) {
    try {
      execImpl("iptables", ["-D", ...acceptRuleCmd.slice(2)], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // May not have existed yet.
    }
    try {
      execImpl(acceptRuleCmd[0], acceptRuleCmd.slice(1), {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Best-effort reorder.
    }
  }

  return {
    ok: results.every((r) => r.status !== "failed"),
    plan,
    results,
  };
}

export function expandLeadingTilde(rawPath) {
  const value = String(rawPath || "").trim();
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function assertWithinWorkspace(workspaceRoot, candidatePath = "") {
  const rootRaw = expandLeadingTilde(workspaceRoot);
  const targetInput = expandLeadingTilde(candidatePath);
  if (rootRaw.includes("\0") || targetInput.includes("\0")) {
    throw new Error("Path cannot contain NUL bytes.");
  }
  if (!rootRaw) {
    return targetInput ? path.resolve(targetInput) : process.cwd();
  }

  fs.mkdirSync(rootRaw, { recursive: true });
  const realRoot = fs.realpathSync(rootRaw);
  if (!targetInput) return realRoot;

  const resolved = path.isAbsolute(targetInput)
    ? path.resolve(targetInput)
    : path.resolve(realRoot, targetInput);

  // Walk components checking lstatSync so live and dangling symlinks cannot escape realRoot.
  const checkResolvedPath = (absPath, depth = 0) => {
    if (depth > 16) {
      throw new Error(`Too many symbolic links resolving "${candidatePath}".`);
    }
    let probe = absPath;
    while (true) {
      try {
        const st = fs.lstatSync(probe);
        if (st.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(probe);
          const nextAbs = path.resolve(path.dirname(probe), linkTarget);
          const tail = path.relative(probe, absPath);
          return checkResolvedPath(tail ? path.resolve(nextAbs, tail) : nextAbs, depth + 1);
        }
        const realProbe = fs.realpathSync(probe);
        const isOutside = (rel) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
        const relToRoot = path.relative(realRoot, realProbe);
        if (isOutside(relToRoot)) {
          throw new Error(`Path "${candidatePath}" escapes configured workspace root "${realRoot}".`);
        }
        const canonicalTarget = path.join(realProbe, path.relative(probe, absPath));
        const finalRel = path.relative(realRoot, canonicalTarget);
        if (isOutside(finalRel)) {
          throw new Error(`Path "${candidatePath}" escapes configured workspace root "${realRoot}".`);
        }
        return canonicalTarget;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        const parent = path.dirname(probe);
        if (parent === probe) {
          throw new Error(`Path "${candidatePath}" escapes configured workspace root "${realRoot}".`);
        }
        probe = parent;
      }
    }
  };
  return checkResolvedPath(resolved, 0);
}

export function writeEphemeralEnvFile(envVars = {}, dir = "/tmp") {
  const lines = [];
  for (const [key, value] of Object.entries(envVars || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && typeof value === "string" && !value.includes("\n") && !value.includes("\r") && !value.includes("\0")) {
      lines.push(`${key}=${value}`);
    }
  }
  if (lines.length === 0) return null;
  const filePath = path.join(dir, `hivra-env-${Date.now()}-${randomBytes(12).toString("hex")}.env`);
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
  return filePath;
}

export function scrubSensitiveHostEnv(baseEnv = process.env, extraEnv = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    clean[k] = String(v);
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === "string" && !v.includes("\0")) {
      clean[k] = v;
    }
  }
  return clean;
}

export function buildIsolatedDockerExecArgs({
  image = DEFAULT_AGENT_IMAGE,
  workspaceRoot,
  cwd,
  command,
  networkName = DEFAULT_AGENT_NETWORK_NAME,
  egressPolicy = "internet-no-lan",
  maxCpu = 2,
  maxMemoryGb = 4,
  envFilePath = null,
  containerName = null,
} = {}) {
  const realWorkspace = assertWithinWorkspace(workspaceRoot || process.cwd());
  const effectiveCwd = cwd ? assertWithinWorkspace(realWorkspace, cwd) : realWorkspace;
  const relSubdir = path.relative(realWorkspace, effectiveCwd);
  const containerWorkdir = relSubdir ? path.posix.join("/workspace", relSubdir.split(path.sep).join("/")) : "/workspace";

  const safeCpu = Math.max(0.5, Math.min(64, Number(maxCpu) || 2));
  const safeMemMb = Math.max(256, Math.min(262144, Math.round((Number(maxMemoryGb) || 4) * 1024)));
  const networkArg = egressPolicy === "offline" ? "none" : networkName;

  const args = [
    "run",
    "--rm",
    "--init",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--user",
    "65534:65534",
    "--pids-limit=256",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--cpus",
    String(safeCpu),
    "--memory",
    `${safeMemMb}m`,
    "--network",
    networkArg,
    "-v",
    `${realWorkspace}:/workspace:rw`,
    "-w",
    containerWorkdir,
  ];

  if (typeof containerName === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,62}$/.test(containerName.trim())) {
    args.push("--name", containerName.trim());
  }

  if (typeof envFilePath === "string" && envFilePath.trim()) {
    args.push("--env-file", envFilePath.trim());
  }

  args.push(image, "/bin/sh", "-lc", String(command || ""));
  return args;
}
