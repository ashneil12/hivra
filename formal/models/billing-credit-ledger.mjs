/**
 * Formal explicit-state model of Hivra's Dual-Bucket Billing & Two-Phase Credit
 * Reservation Ledger (Managed Wallet paid + time-bounded promo grants, isolated
 * from Starter free allowance for frontier models).
 *
 * Models split-phase concurrency (check -> interleaved expiry/debit -> commit,
 * capture vs release, and exact-bucket refunds) and replays 3 bug classes:
 *  1. Frontier model request falls back to Starter allowance when wallet is short.
 *  2. Non-atomic check-then-debit spends a promo grant that expired in between.
 *  3. Duplicate capture of the same reservation key double-debits wallet balance.
 */

export function buildBillingCreditLedgerModel(faults = {}) {
  const allowFrontierOnStarter = Boolean(faults.bug_frontier_charges_starter);
  const nonAtomicPromoExpiry = Boolean(faults.bug_spend_expired_promo_credit);
  const allowDuplicateCapture = Boolean(faults.bug_duplicate_settlement_debit);

  return {
    name: Object.keys(faults).length
      ? `billing-credit-ledger[${Object.keys(faults).filter((k) => faults[k]).join(",")}]`
      : "billing-credit-ledger[fixed]",

    initStates() {
      return [
        {
          paidBalance: 1,
          promoBalance: 2,
          promoExpired: false,
          starterAllowance: 2,
          starterStandardDebits: 0,
          frontierStarterDebits: 0,
          initialWallet: 3,
          topUps: 0,
          refunds: 0,
          expiredForfeited: 0,
          capturedDebits: 0,
          spentAfterExpiry: 0,
          req1Phase: "idle",
          req1ObservedPromo: 0,
          req1HeldPromo: 0,
          req1HeldPaid: 0,
          req1Captures: 0,
          req1Refunded: false,
        },
      ];
    },

    transitions(s) {
      const next = [];

      if (s.starterAllowance >= 1 && s.starterStandardDebits < 1) {
        next.push({
          action: "DEBIT_STARTER_STANDARD",
          next: {
            ...s,
            starterAllowance: s.starterAllowance - 1,
            starterStandardDebits: s.starterStandardDebits + 1,
          },
        });
      }

      if (!s.promoExpired) {
        next.push({
          action: "PROMO_EXPIRE",
          next: {
            ...s,
            promoExpired: true,
            promoBalance: 0,
            expiredForfeited: s.expiredForfeited + s.promoBalance,
          },
        });
      }

      if (s.req1Phase === "idle") {
        const availablePromo = s.promoExpired ? 0 : s.promoBalance;
        if (s.paidBalance + availablePromo >= 2) {
          next.push({
            action: "REQ1_CHECK_BALANCE",
            next: {
              ...s,
              req1Phase: "checked",
              req1ObservedPromo: Math.min(availablePromo, 2),
            },
          });
        } else if (allowFrontierOnStarter && s.starterAllowance >= 2) {
          next.push({
            action: "REQ1_FALLBACK_STARTER",
            next: {
              ...s,
              starterAllowance: s.starterAllowance - 2,
              frontierStarterDebits: s.frontierStarterDebits + 2,
              req1Phase: "captured",
              req1Captures: 1,
            },
          });
        }
      }

      if (s.req1Phase === "checked") {
        if (nonAtomicPromoExpiry && s.promoExpired && s.req1ObservedPromo > 0) {
          const fromPromo = s.req1ObservedPromo;
          const fromPaid = 2 - fromPromo;
          next.push({
            action: "REQ1_COMMIT_STALE_PROMO",
            next: {
              ...s,
              paidBalance: s.paidBalance - fromPaid,
              req1Phase: "reserved",
              req1HeldPromo: fromPromo,
              req1HeldPaid: fromPaid,
              spentAfterExpiry: s.spentAfterExpiry + fromPromo,
            },
          });
        } else {
          const livePromo = s.promoExpired ? 0 : s.promoBalance;
          if (s.paidBalance + livePromo >= 2) {
            const fromPromo = Math.min(livePromo, 2);
            const fromPaid = 2 - fromPromo;
            next.push({
              action: "REQ1_RESERVE_CAS",
              next: {
                ...s,
                promoBalance: s.promoBalance - fromPromo,
                paidBalance: s.paidBalance - fromPaid,
                req1Phase: "reserved",
                req1HeldPromo: fromPromo,
                req1HeldPaid: fromPaid,
              },
            });
          } else {
            next.push({
              action: "REQ1_REJECT_INSUFFICIENT",
              next: {
                ...s,
                req1Phase: "rejected",
                req1ObservedPromo: 0,
              },
            });
          }
        }
      }

      if (s.req1Phase === "reserved") {
        next.push({
          action: "REQ1_CAPTURE",
          next: {
            ...s,
            req1Phase: "captured",
            capturedDebits: s.capturedDebits + s.req1HeldPromo + s.req1HeldPaid,
            req1Captures: s.req1Captures + 1,
          },
        });

        const restorePromo = s.promoExpired ? 0 : s.req1HeldPromo;
        const forfeitedHeldPromo = s.promoExpired ? s.req1HeldPromo : 0;
        next.push({
          action: "REQ1_RELEASE_EXPIRED_HOLD",
          next: {
            ...s,
            promoBalance: s.promoBalance + restorePromo,
            paidBalance: s.paidBalance + s.req1HeldPaid,
            expiredForfeited: s.expiredForfeited + forfeitedHeldPromo,
            req1Phase: "released",
            req1HeldPromo: 0,
            req1HeldPaid: 0,
          },
        });
      }

      if (allowDuplicateCapture && s.req1Phase === "captured" && s.req1Captures === 1 && s.paidBalance >= 2) {
        next.push({
          action: "REQ1_DUPLICATE_CAPTURE",
          next: {
            ...s,
            paidBalance: s.paidBalance - 2,
            capturedDebits: s.capturedDebits + 2,
            req1Captures: s.req1Captures + 1,
          },
        });
      }

      if (s.req1Phase === "captured" && !s.req1Refunded && s.req1HeldPaid > 0) {
        next.push({
          action: "REQ1_REFUND_PAID_PORTION",
          next: {
            ...s,
            paidBalance: s.paidBalance + s.req1HeldPaid,
            refunds: s.refunds + s.req1HeldPaid,
            req1Refunded: true,
          },
        });
      }

      if (s.topUps === 0 && s.paidBalance + s.promoBalance <= 4) {
        next.push({
          action: "TOP_UP_WALLET",
          next: {
            ...s,
            paidBalance: s.paidBalance + 2,
            topUps: s.topUps + 2,
          },
        });
      }

      return next;
    },

    invariants: [
      {
        name: "NoNegativeBalance",
        check: (s) => s.paidBalance >= 0 && s.promoBalance >= 0 && s.starterAllowance >= 0,
      },
      {
        name: "FrontierNeverChargesStarter",
        check: (s) => s.frontierStarterDebits === 0,
      },
      {
        name: "ExpiredCreditsNeverSpent",
        check: (s) => s.spentAfterExpiry === 0 && (!s.promoExpired || s.promoBalance === 0),
      },
      {
        name: "IdempotentSettlement",
        check: (s) => s.req1Captures <= 1,
      },
      {
        name: "WalletLedgerConservation",
        check: (s) => {
          const held = s.req1Phase === "reserved" ? s.req1HeldPromo + s.req1HeldPaid : 0;
          return (
            s.initialWallet + s.topUps + s.refunds - s.capturedDebits - s.expiredForfeited - held ===
            s.paidBalance + s.promoBalance
          );
        },
      },
    ],
  };
}

export const BILLING_CREDIT_HISTORICAL_MUTANTS = [
  {
    id: "bug_frontier_charges_starter",
    commit: "dea2f80ee",
    expectedInvariant: "FrontierNeverChargesStarter",
  },
  {
    id: "bug_spend_expired_promo_credit",
    commit: "920cbfc18",
    expectedInvariant: "ExpiredCreditsNeverSpent",
  },
  {
    id: "bug_duplicate_settlement_debit",
    commit: "d95dc0432",
    expectedInvariant: "IdempotentSettlement",
  },
];
