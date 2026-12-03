import fc from "fast-check";
import {
  calculateManagedVeniceLockedValueMicroUsd,
  calculateManagedVeniceTokenAmountRawForUsd,
} from "@/lib/billing/managed-venice-token-quotes";

const arbPositivePrice = fc
  .tuple(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 1, max: 999_999 }))
  .map(([whole, frac]) => `${whole}.${String(frac).padStart(6, "0")}`);

describe("managed-venice-token-quotes math property-based tests", () => {
  it("ceiling quote round-trip never locks less USD value than targetMicroUsd", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 500_000_000 }),
        arbPositivePrice,
        fc.integer({ min: 0, max: 18 }),
        (targetMicroUsd, priceUsdPerToken, tokenDecimals) => {
          const raw = calculateManagedVeniceTokenAmountRawForUsd({
            targetMicroUsd,
            priceUsdPerToken,
            tokenDecimals,
          });
          const locked = calculateManagedVeniceLockedValueMicroUsd({
            tokenAmountRaw: raw,
            priceUsdPerToken,
            tokenDecimals,
          });
          expect(BigInt(raw) % (10n ** BigInt(tokenDecimals))).toBe(0n);
          expect(locked).toBeGreaterThanOrEqual(targetMicroUsd);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("token amount required is monotonically non-decreasing with targetMicroUsd", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 100_000_000 }),
        fc.integer({ min: 1, max: 100_000_000 }),
        arbPositivePrice,
        fc.integer({ min: 0, max: 18 }),
        (a, delta, priceUsdPerToken, tokenDecimals) => {
          const rawA = BigInt(
            calculateManagedVeniceTokenAmountRawForUsd({
              targetMicroUsd: a,
              priceUsdPerToken,
              tokenDecimals,
            }),
          );
          const rawB = BigInt(
            calculateManagedVeniceTokenAmountRawForUsd({
              targetMicroUsd: a + delta,
              priceUsdPerToken,
              tokenDecimals,
            }),
          );
          expect(rawB).toBeGreaterThanOrEqual(rawA);
        },
      ),
      { numRuns: 250 },
    );
  });
});
