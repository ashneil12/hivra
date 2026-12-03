export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export function clampCpu(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  const halfStep = Math.round(n * 2) / 2;
  return Math.min(max, Math.max(min, halfStep));
}

export function clampStr(v: unknown, max: number): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : null;
}

const STOP_MODE_LINE = /^HIVRA_STOP_MODE (graceful|forced|already)\b(.*)$/m;

export type StopOutcome = { forced: true; waitedSeconds?: number };

export function stopOutcome(stdout: string | undefined): StopOutcome | null {
  const match = STOP_MODE_LINE.exec(stdout || "");
  if (match?.[1] !== "forced") return null;
  const [waited, budget] = match[2].trim().split(/\s+/).map(Number);
  const timedOut = Number.isInteger(waited) && Number.isInteger(budget) && budget > 0 && waited >= budget - 1;
  return { forced: true, ...(timedOut ? { waitedSeconds: budget } : {}) };
}

export function stopOutcomeEvent(
  outcome: StopOutcome | null
): { detail?: { forced: true; reason: "shutdown_timeout" | "shutdown_failed" } } {
  if (!outcome) return {};
  return { detail: { forced: true, reason: outcome.waitedSeconds ? "shutdown_timeout" : "shutdown_failed" } };
}
