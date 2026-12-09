export function isInsufficientBalanceDbError(error: { message?: string } | null | undefined): boolean {
  return Boolean(error?.message?.includes("managed_venice_insufficient_balance"));
}

export function requireUserId(userId: string) {
  if (!userId.trim()) {
    throw new Error("Managed Venice wallet user ID is required");
  }
}

export function requirePositiveMicroUsd(value: number, label: string) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer microdollar amount`);
  }
}

export function requireNonNegativeMicroUsd(value: number, label: string) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer microdollar amount`);
  }
}

export function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function asBigInt(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  if (typeof value !== "string") return 0n;
  const trimmed = value.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return 0n;
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

export function isUniqueViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === "23505" || /duplicate key|unique constraint/i.test(error?.message || "");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function holdProxyKeyId(metadata: Record<string, unknown> | undefined): string | null {
  const id = metadata?.proxyKeyId;
  return typeof id === "string" && UUID_RE.test(id) ? id : null;
}
