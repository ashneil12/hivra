import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface SchedulerHeartbeatStatus {
  status: "ok" | "stale" | "missing";
  lastBeatAt: string | null;
  ageSeconds: number | null;
}

const DEFAULT_STALE_SECONDS = 180;

export function resolveHeartbeatPath(overridePath?: string): string {
  if (overridePath) return overridePath;
  const stateDir = process.env.HIVRA_SELF_HOST_STATE_DIR?.trim() || "/var/lib/hivra";
  return path.join(stateDir, "scheduler-heartbeat.json");
}

export function recordSchedulerHeartbeat(options: { filePath?: string; nowMs?: number } = {}): string {
  const filePath = resolveHeartbeatPath(options.filePath);
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, JSON.stringify({ lastBeatAt: nowIso }), { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
  return nowIso;
}

export function readSchedulerHeartbeat(options: {
  filePath?: string;
  nowMs?: number;
  staleAfterSeconds?: number;
} = {}): SchedulerHeartbeatStatus {
  const filePath = resolveHeartbeatPath(options.filePath);
  if (!existsSync(filePath)) {
    return { status: "missing", lastBeatAt: null, ageSeconds: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as { lastBeatAt?: unknown };
    if (typeof parsed.lastBeatAt !== "string") {
      return { status: "missing", lastBeatAt: null, ageSeconds: null };
    }
    const beatMs = Date.parse(parsed.lastBeatAt);
    if (!Number.isFinite(beatMs)) {
      return { status: "missing", lastBeatAt: null, ageSeconds: null };
    }
    const nowMs = options.nowMs ?? Date.now();
    const ageSeconds = Math.max(0, Math.floor((nowMs - beatMs) / 1000));
    const staleLimit = options.staleAfterSeconds ?? DEFAULT_STALE_SECONDS;
    return {
      status: ageSeconds <= staleLimit ? "ok" : "stale",
      lastBeatAt: parsed.lastBeatAt,
      ageSeconds,
    };
  } catch {
    return { status: "missing", lastBeatAt: null, ageSeconds: null };
  }
}
