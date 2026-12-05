export interface SpendBudgetLimits {
  maxUsd?: number | null;
  maxTokens?: number | null;
  maxWallSeconds?: number | null;
  warnThresholdPct?: number;
}

export interface SpendUsageSnapshot {
  usedUsd: number;
  usedTokens: number;
  usedWallSeconds: number;
}

export type BreakerDimension = "usd" | "tokens" | "wall_seconds";

export interface SpendBreakerEvaluation {
  action: "allow" | "warn" | "halt";
  trippedDimensions: BreakerDimension[];
  warningDimensions: BreakerDimension[];
  maxUtilizationPct: number;
  summary: string;
}

export function evaluateSpendCircuitBreaker(
  limits: SpendBudgetLimits,
  usage: SpendUsageSnapshot,
): SpendBreakerEvaluation {
  const warnPct = limits.warnThresholdPct ?? 80;
  const tripped: BreakerDimension[] = [];
  const warned: BreakerDimension[] = [];
  let maxUtil = 0;

  const check = (dim: BreakerDimension, used: number, limit: number | null | undefined) => {
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return;
    const pct = Math.round((used / limit) * 100);
    if (pct > maxUtil) maxUtil = pct;
    if (used >= limit) tripped.push(dim);
    else if (pct >= warnPct) warned.push(dim);
  };

  check("usd", usage.usedUsd, limits.maxUsd);
  check("tokens", usage.usedTokens, limits.maxTokens);
  check("wall_seconds", usage.usedWallSeconds, limits.maxWallSeconds);

  if (tripped.length > 0) {
    return {
      action: "halt",
      trippedDimensions: tripped,
      warningDimensions: warned,
      maxUtilizationPct: maxUtil,
      summary: `Circuit breaker tripped (${tripped.join(", ")} reached 100% of budget).`,
    };
  }
  if (warned.length > 0) {
    return {
      action: "warn",
      trippedDimensions: [],
      warningDimensions: warned,
      maxUtilizationPct: maxUtil,
      summary: `Approaching budget limit (${warned.join(", ")} >= ${warnPct}%).`,
    };
  }
  return {
    action: "allow",
    trippedDimensions: [],
    warningDimensions: [],
    maxUtilizationPct: maxUtil,
    summary: "Within configured spend, token, and runtime budgets.",
  };
}
