const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TOKEN_DUST_TOLERANCE_RAW = 10_000_000_000n;
const ONE_TOKEN_RAW = 10n ** 18n;

export const BREACH_HOLDS_KEY = "breach_holds";

export interface BreachHoldEntry {
  until: string;
  moving_raw: string;
  reason: string;
}

export function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

export function addHours(at: Date, hours: number): Date {
  return new Date(at.getTime() + hours * HOUR_MS);
}

export function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * DAY_MS);
}

export function meetsRequiredBalance(balance: bigint, required: bigint): boolean {
  const tolerance = required >= ONE_TOKEN_RAW ? TOKEN_DUST_TOLERANCE_RAW : 0n;
  return balance >= required || required - balance <= tolerance;
}

export function breachHoldEntries(row: { metadata?: Record<string, unknown> | null }): Record<string, BreachHoldEntry> {
  const raw = row.metadata?.[BREACH_HOLDS_KEY];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, BreachHoldEntry>) : {};
}

export function breachHoldOf(
  row: { metadata?: Record<string, unknown> | null },
  now: Date
): { until: Date; movingRaw: bigint } | null {
  let until: Date | null = null;
  let movingRaw = 0n;
  for (const entry of Object.values(breachHoldEntries(row))) {
    const at = typeof entry?.until === "string" ? Date.parse(entry.until) : Number.NaN;
    if (!Number.isFinite(at) || at <= now.getTime()) continue;
    if (typeof entry.moving_raw !== "string" || !/^\d+$/.test(entry.moving_raw)) continue;
    movingRaw += BigInt(entry.moving_raw);
    if (!until || at > until.getTime()) until = new Date(at);
  }
  return until ? { until, movingRaw } : null;
}
