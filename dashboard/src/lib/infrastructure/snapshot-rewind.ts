export type SnapshotDriver = "proxmox" | "zfs" | "apfs" | "git";

export interface PreActionCheckpointRef {
  driver: SnapshotDriver;
  targetId: string;
  checkpointName: string;
  createdAt: string;
}

export interface SnapshotActionPlan {
  driver: SnapshotDriver;
  checkpointName: string;
  createCommand: string | null;
  rewindCommand: string | null;
  apiAction?: { kind: "proxmox_snapshot"; vmid: string; snapshotName: string };
}

const SAFE_IDENT_PATTERN = /^[A-Za-z0-9._/@:-]{1,128}$/;

function sanitizeIdent(raw: string, label: string): string {
  const cleaned = raw.trim();
  if (!SAFE_IDENT_PATTERN.test(cleaned) || cleaned.includes("..")) {
    throw new Error(`Invalid ${label} identifier.`);
  }
  return cleaned;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function makeCheckpointName(prefix = "hivra-pre", nowMs = Date.now()): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 16) || "hivra-pre";
  const stamp = new Date(nowMs).toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${cleanPrefix}-${stamp}`;
}

export function planPreActionCheckpoint(
  driver: SnapshotDriver,
  targetId: string,
  options: { checkpointName?: string; nowMs?: number } = {},
): SnapshotActionPlan {
  const target = sanitizeIdent(targetId, "snapshot target");
  const name = sanitizeIdent(options.checkpointName ?? makeCheckpointName("hivra-pre", options.nowMs), "checkpoint name");

  switch (driver) {
    case "proxmox":
      return {
        driver,
        checkpointName: name,
        createCommand: null,
        rewindCommand: null,
        apiAction: { kind: "proxmox_snapshot", vmid: target, snapshotName: name },
      };
    case "zfs":
      return {
        driver,
        checkpointName: name,
        createCommand: `zfs snapshot ${shellQuote(`${target}@${name}`)}`,
        rewindCommand: `zfs rollback -r ${shellQuote(`${target}@${name}`)}`,
      };
    case "apfs":
      return {
        driver,
        checkpointName: name,
        createCommand: `tmutil localsnapshot`,
        rewindCommand: `tmutil listlocalsnapshots ${shellQuote(target)}`,
      };
    case "git":
      return {
        driver,
        checkpointName: name,
        createCommand: `git -C ${shellQuote(target)} tag -f ${shellQuote(name)} HEAD && git -C ${shellQuote(target)} stash push -u -m ${shellQuote(name)} || true`,
        rewindCommand: `git -C ${shellQuote(target)} reset --hard ${shellQuote(name)}`,
      };
    default:
      throw new Error(`Unsupported snapshot driver: ${String(driver)}`);
  }
}

export function planRewindFromCheckpoint(ref: PreActionCheckpointRef): SnapshotActionPlan {
  return planPreActionCheckpoint(ref.driver, ref.targetId, { checkpointName: ref.checkpointName });
}
