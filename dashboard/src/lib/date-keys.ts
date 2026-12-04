const DAY_MS = 86_400_000;

/** YYYY-MM-DD in UTC for a timestamp or Date. */
export function utcDayKey(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().slice(0, 10);
}

/** The last n UTC day keys (oldest -> newest), ending on `now`'s UTC day. */
export function lastNDayKeys(n: number, now: Date): string[] {
  const out: string[] = [];
  for (let k = n - 1; k >= 0; k--) {
    out.push(utcDayKey(new Date(now.getTime() - k * DAY_MS)));
  }
  return out;
}
