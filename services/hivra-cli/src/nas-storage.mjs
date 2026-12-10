import { execFile, execFileSync } from "node:child_process";

const SHARE_URI_REGEX = /^(smb|nfs):\/\/([A-Za-z0-9][A-Za-z0-9._-]*)(:[0-9]{1,5})?(\/[A-Za-z0-9._/@-]+)$/;

export function parseDfNetworkShares(rawDfOutput) {
  const shares = [];
  const lines = String(rawDfOutput || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^Filesystem\s+/i.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) continue;
    const fsName = parts[0];
    const isNetwork = fsName.startsWith("//") || /^[A-Za-z0-9._-]+:\//.test(fsName);
    if (!isNetwork) continue;
    const totalKb = Number.parseInt(parts[1], 10);
    const availKb = Number.parseInt(parts[3], 10);
    const mountPoint = parts.slice(5).join(" ");
    if (!Number.isFinite(totalKb) || !Number.isFinite(availKb)) continue;
    shares.push({
      filesystem: fsName.slice(0, 256),
      mountPoint: mountPoint.slice(0, 256),
      sizeGb: Math.max(0, Math.round((totalKb / (1024 * 1024)) * 10) / 10),
      availGb: Math.max(0, Math.round((availKb / (1024 * 1024)) * 10) / 10),
    });
  }
  return shares.slice(0, 16);
}

export function listMountedNasShares({ execImpl = execFileSync, platform = process.platform } = {}) {
  if (platform === "win32") return [];
  try {
    const raw = execImpl("df", ["-Pk"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseDfNetworkShares(raw);
  } catch {
    return [];
  }
}

export async function listMountedNasSharesAsync({ platform = process.platform } = {}) {
  if (platform === "win32") return [];
  const raw = await new Promise((resolve) => {
    try {
      execFile("df", ["-Pk"], { encoding: "utf8", timeout: 1_500 }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    } catch {
      resolve(null);
    }
  });
  return raw ? parseDfNetworkShares(raw) : [];
}

export function planNasMount({ shareUri, mountPoint, platform = process.platform } = {}) {
  const cleanUri = String(shareUri || "").trim();
  const match = cleanUri.match(SHARE_URI_REGEX);
  if (!match) {
    throw new Error("Share URI must be smb://host/share or nfs://host/export without shell characters.");
  }
  const cleanMount = String(mountPoint || "").trim();
  if (!cleanMount || cleanMount.startsWith("-") || /[\0\r\n]/.test(cleanMount)) {
    throw new Error("Invalid mountPoint path.");
  }
  const protocol = match[1];
  const host = match[2];
  const rawPort = match[3] ? match[3].slice(1) : "";
  const portNum = rawPort ? Number.parseInt(rawPort, 10) : null;
  if (portNum !== null && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
    throw new Error("Share URI port must be between 1 and 65535.");
  }
  const exportPath = match[4];

  if (platform === "darwin") {
    if (protocol === "smb") {
      return { protocol, shareUri: cleanUri, mountPoint: cleanMount, command: ["mount_smbfs", cleanUri, cleanMount] };
    }
    const nfsOpts = portNum ? ["-o", `port=${portNum}`] : [];
    return { protocol, shareUri: cleanUri, mountPoint: cleanMount, command: ["mount_nfs", ...nfsOpts, `${host}:${exportPath}`, cleanMount] };
  }
  if (platform === "linux") {
    if (protocol === "smb") {
      const cifsOpts = portNum ? ["-o", `port=${portNum}`] : [];
      return { protocol, shareUri: cleanUri, mountPoint: cleanMount, command: ["mount", "-t", "cifs", ...cifsOpts, `//${host}${exportPath}`, cleanMount] };
    }
    const nfsOpts = portNum ? ["-o", `port=${portNum}`] : [];
    return { protocol, shareUri: cleanUri, mountPoint: cleanMount, command: ["mount", "-t", "nfs", ...nfsOpts, `${host}:${exportPath}`, cleanMount] };
  }
  if (protocol === "nfs") {
    return {
      protocol,
      shareUri: cleanUri,
      mountPoint: cleanMount,
      command: ["mount", "-o", "anon", `${host}:${exportPath}`, cleanMount],
    };
  }
  return {
    protocol,
    shareUri: cleanUri,
    mountPoint: cleanMount,
    command: ["net", "use", cleanMount, `\\\\${host}${exportPath.replaceAll("/", "\\")}`],
  };
}
