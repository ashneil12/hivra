import { shellQuote } from "@/lib/hivra/proxmox-target";

export const NETNS_POOL_MAX_SLOTS = 16_000;
export const NETNS_POOL_BASE_CIDR = "10.251.0.0/16";
export const NETNS_POOL_SCRIPT_PATH = "/usr/local/bin/hivra-netns-pool.py";
export const NETNS_POOL_DEFAULT_STATE_DIR = "/run/hivra-netns-pool";

const OWNER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_ABS_PATH_RE = /^\/[a-zA-Z0-9/_.-]{1,180}$/;

export interface NetnsSlotNetwork {
  slotId: number;
  cidr: string;
  hostIp: string;
  guestIp: string;
  netns: string;
  vethHost: string;
  vethGuest: string;
  nftTable: string;
}

export interface NetnsAcquireReceipt {
  ok: true;
  action: "acquire";
  ownerId: string;
  recycled: boolean;
  alreadyAssigned: boolean;
  slot: NetnsSlotNetwork;
  freeCount: number;
  activeCount: number;
}

export interface NetnsReleaseReceipt {
  ok: true;
  action: "release";
  slotId: number;
  destroyed: boolean;
  previousOwnerId: string | null;
  freeCount: number;
  activeCount: number;
}

export interface NetnsPoolStatusReceipt {
  ok: true;
  action: "status";
  free: number[];
  active: Record<string, { ownerId: string; acquiredAt: number }>;
  freeCount: number;
  activeCount: number;
}

export interface NetnsWarmReceipt {
  ok: true;
  action: "warm";
  created: number[];
  freeCount: number;
  activeCount: number;
}

export interface NetnsPruneReceipt {
  ok: true;
  action: "prune";
  destroyed: number[];
  freeCount: number;
  activeCount: number;
}

export function validateNetnsSlotId(slotId: number): number {
  if (!Number.isInteger(slotId) || slotId < 0 || slotId >= NETNS_POOL_MAX_SLOTS) {
    throw new Error(`Invalid netns slotId: must be integer in 0..${NETNS_POOL_MAX_SLOTS - 1}`);
  }
  return slotId;
}

export function validateNetnsOwnerId(ownerId: string): string {
  const trimmed = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!OWNER_ID_RE.test(trimmed)) {
    throw new Error("Invalid netns ownerId: must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
  }
  return trimmed;
}

function validateSafeAbsPath(p: string, label: string): string {
  if (typeof p !== "string" || !SAFE_ABS_PATH_RE.test(p) || p.includes("..")) {
    throw new Error(`Invalid ${label}: must be a clean absolute path`);
  }
  return p;
}

export function computeNetnsSlotNetwork(slotId: number): NetnsSlotNetwork {
  const sid = validateNetnsSlotId(slotId);
  const offset = sid * 4;
  const octet3 = Math.floor(offset / 256);
  const octet4 = offset % 256;
  return {
    slotId: sid,
    cidr: `10.251.${octet3}.${octet4}/30`,
    hostIp: `10.251.${octet3}.${octet4 + 1}`,
    guestIp: `10.251.${octet3}.${octet4 + 2}`,
    netns: `hivra-slot-${sid}`,
    vethHost: `hvsh${sid}`,
    vethGuest: `hvsg${sid}`,
    nftTable: `hivra_slot_${sid}`,
  };
}

export interface NetnsPoolCommandOptions {
  scriptPath?: string;
  stateDir?: string;
}

function basePoolCmd(options?: NetnsPoolCommandOptions): string {
  const scriptPath = validateSafeAbsPath(options?.scriptPath ?? NETNS_POOL_SCRIPT_PATH, "scriptPath");
  const stateDir = validateSafeAbsPath(options?.stateDir ?? NETNS_POOL_DEFAULT_STATE_DIR, "stateDir");
  return `python3 ${shellQuote(scriptPath)} --state-dir ${shellQuote(stateDir)}`;
}

export function buildNetnsPoolWarmCommand(minFree: number, options?: NetnsPoolCommandOptions): string {
  if (!Number.isInteger(minFree) || minFree < 0 || minFree > NETNS_POOL_MAX_SLOTS) {
    throw new Error(`Invalid minFree: must be integer in 0..${NETNS_POOL_MAX_SLOTS}`);
  }
  return `${basePoolCmd(options)} warm --min ${minFree}`;
}

export function buildNetnsPoolAcquireCommand(ownerId: string, options?: NetnsPoolCommandOptions): string {
  const cleanOwner = validateNetnsOwnerId(ownerId);
  return `${basePoolCmd(options)} acquire ${shellQuote(cleanOwner)}`;
}

export function buildNetnsPoolReleaseCommand(
  slotId: number,
  releaseOptions?: NetnsPoolCommandOptions & { destroy?: boolean },
): string {
  const sid = validateNetnsSlotId(slotId);
  const destroyFlag = releaseOptions?.destroy ? " --destroy" : "";
  return `${basePoolCmd(releaseOptions)} release ${sid}${destroyFlag}`;
}

export function buildNetnsPoolStatusCommand(options?: NetnsPoolCommandOptions): string {
  return `${basePoolCmd(options)} status`;
}

export function buildNetnsPoolPruneCommand(keep: number, options?: NetnsPoolCommandOptions): string {
  if (!Number.isInteger(keep) || keep < 0 || keep > NETNS_POOL_MAX_SLOTS) {
    throw new Error(`Invalid keep: must be integer in 0..${NETNS_POOL_MAX_SLOTS}`);
  }
  return `${basePoolCmd(options)} prune --keep ${keep}`;
}

function extractLastJsonObject(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function isValidSlotId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < NETNS_POOL_MAX_SLOTS;
}

function isValidCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= NETNS_POOL_MAX_SLOTS;
}

export function parseNetnsWarmReceipt(stdout: string): NetnsWarmReceipt | null {
  const raw = extractLastJsonObject(stdout);
  if (!raw || raw.ok !== true || raw.action !== "warm") return null;
  if (!Array.isArray(raw.created) || !raw.created.every(isValidSlotId)) return null;
  if (!isValidCount(raw.freeCount) || !isValidCount(raw.activeCount)) return null;
  return {
    ok: true,
    action: "warm",
    created: raw.created,
    freeCount: raw.freeCount,
    activeCount: raw.activeCount,
  };
}

export function parseNetnsPruneReceipt(stdout: string): NetnsPruneReceipt | null {
  const raw = extractLastJsonObject(stdout);
  if (!raw || raw.ok !== true || raw.action !== "prune") return null;
  if (!Array.isArray(raw.destroyed) || !raw.destroyed.every(isValidSlotId)) return null;
  if (!isValidCount(raw.freeCount) || !isValidCount(raw.activeCount)) return null;
  return {
    ok: true,
    action: "prune",
    destroyed: raw.destroyed,
    freeCount: raw.freeCount,
    activeCount: raw.activeCount,
  };
}

export function parseNetnsAcquireReceipt(stdout: string): NetnsAcquireReceipt | null {
  const raw = extractLastJsonObject(stdout);
  if (!raw || raw.ok !== true || raw.action !== "acquire") return null;
  const slotObj = raw.slot as Record<string, unknown> | undefined;
  if (!slotObj || typeof slotObj !== "object" || Array.isArray(slotObj)) return null;
  const rawSlotId = slotObj.slot_id ?? slotObj.slotId;
  if (!isValidSlotId(rawSlotId)) return null;
  if (typeof raw.ownerId !== "string" || !OWNER_ID_RE.test(raw.ownerId)) return null;
  if (!isValidCount(raw.freeCount) || !isValidCount(raw.activeCount)) return null;
  return {
    ok: true,
    action: "acquire",
    ownerId: raw.ownerId,
    recycled: Boolean(raw.recycled),
    alreadyAssigned: Boolean(raw.alreadyAssigned),
    slot: computeNetnsSlotNetwork(rawSlotId),
    freeCount: raw.freeCount,
    activeCount: raw.activeCount,
  };
}

export function parseNetnsReleaseReceipt(stdout: string): NetnsReleaseReceipt | null {
  const raw = extractLastJsonObject(stdout);
  if (!raw || raw.ok !== true || raw.action !== "release") return null;
  if (!isValidSlotId(raw.slotId)) return null;
  if (!isValidCount(raw.freeCount) || !isValidCount(raw.activeCount)) return null;
  return {
    ok: true,
    action: "release",
    slotId: raw.slotId,
    destroyed: Boolean(raw.destroyed),
    previousOwnerId: typeof raw.previousOwnerId === "string" ? raw.previousOwnerId : null,
    freeCount: raw.freeCount,
    activeCount: raw.activeCount,
  };
}

export function parseNetnsPoolStatusReceipt(stdout: string): NetnsPoolStatusReceipt | null {
  const raw = extractLastJsonObject(stdout);
  if (!raw || raw.ok !== true || raw.action !== "status") return null;
  if (!Array.isArray(raw.free) || !raw.free.every(isValidSlotId)) return null;
  if (typeof raw.active !== "object" || raw.active === null || Array.isArray(raw.active)) return null;
  if (!isValidCount(raw.freeCount) || !isValidCount(raw.activeCount)) return null;
  return {
    ok: true,
    action: "status",
    free: raw.free,
    active: raw.active as Record<string, { ownerId: string; acquiredAt: number }>,
    freeCount: raw.freeCount,
    activeCount: raw.activeCount,
  };
}
