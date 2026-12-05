import { evaluateSpendCircuitBreaker } from "../spend-breaker";

describe("evaluateSpendCircuitBreaker", () => {
  it("allows under 80%, warns at 80%+, and halts at 100% on any dimension", () => {
    const limits = { maxUsd: 10, maxTokens: 100_000, maxWallSeconds: 3600 };

    expect(
      evaluateSpendCircuitBreaker(limits, { usedUsd: 2, usedTokens: 10_000, usedWallSeconds: 300 }).action,
    ).toBe("allow");

    expect(
      evaluateSpendCircuitBreaker(limits, { usedUsd: 8.5, usedTokens: 20_000, usedWallSeconds: 300 }),
    ).toMatchObject({ action: "warn", warningDimensions: ["usd"] });

    expect(
      evaluateSpendCircuitBreaker(limits, { usedUsd: 4, usedTokens: 100_000, usedWallSeconds: 300 }),
    ).toMatchObject({ action: "halt", trippedDimensions: ["tokens"] });
  });
});
