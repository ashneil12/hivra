/**
 * Formal explicit-state model of Hivra's Dual-Bucket Billing & Credit Ledger:
 * Managed Wallet credits (including time-bounded promo grants), Starter free
 * allowance isolation for frontier models, expiry boundaries, and idempotent
 * settlement under concurrent requests.
 *
 * Replays 3 historical / high-risk bug classes:
 *  1. Frontier model billing leaks into Starter allowance instead of Managed Wallet.
 *  2. Expired promo grant remains spendable when expiry races with debit settlement.
 *  3. Duplicate settlement of the same request key double-debits wallet balance.
 */

export function buildBillingCreditLedgerModel(faults = {}) {
  const allowFrontierOnStarter = Boolean(faults.bug_frontier_charges_starter);
  const spendExpiredPromo = Boolean(faults.bug_spend_expired_promo_credit);
  const allowDuplicateSettlement = Boolean(faults.bug_duplicate_settlement_debit);

  return {
    name: Object.keys(faults).length
      ? `billing-credit-ledger[${Object.keys(faults).filter((k) => faults[k]).join(",")}]`
      : "billing-credit-ledger[fixed]",

    initStates() {
      return [
        {
          // Wallet holds 2 paid units + 2 promo units initially (total 4)
          paidBalance: 2,
          promoBalance: 2,
          promoExpired: false,
          starterAllowance: 3,
          initialStarter: 3,
          initialWallet: 4,
          topUps: 0,
          refunds: 0,
          expiredForfeited: 0,
          settledDebits: 0,
          frontierStarterDebits: 0,
          spentAfterExpiry: 0,
          req1Settled: 0,
          req2Settled: 0,
          req1Refunded: false,
        },
      ];
    },

    transitions(s) {
      const next = [];
      const walletTotal = s.paidBalance + s.promoBalance;

      // Action 1: Promo grant expires (forfeits unspent promo balance)
      if (!s.promoExpired) {
        if (spendExpiredPromo) {
          // Buggy mutant: marks expired flag without zeroing promoBalance
          next.push({
            action: "PROMO_EXPIRE",
            next: {
              ...s,
              promoExpired: true,
            },
          });
        } else {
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
      }

      // Action 2: Settle frontier request req1 (cost = 2)
      // Must be idempotent on req1 and must NEVER touch starterAllowance
      const canSettleReq1 = allowDuplicateSettlement
        ? s.req1Settled < 2
        : s.req1Settled === 0;
      if (canSettleReq1) {
        const spendablePromo = s.promoExpired
          ? (spendExpiredPromo ? s.promoBalance : 0)
          : s.promoBalance;
        const spendableWallet = s.paidBalance + spendablePromo;

        if (spendableWallet >= 2) {
          const fromPromo = Math.min(spendablePromo, 2);
          const fromPaid = 2 - fromPromo;
          next.push({
            action: "SETTLE_FRONTIER_REQ1",
            next: {
              ...s,
              promoBalance: s.promoBalance - fromPromo,
              paidBalance: s.paidBalance - fromPaid,
              settledDebits: s.settledDebits + 2,
              spentAfterExpiry: s.spentAfterExpiry + (s.promoExpired ? fromPromo : 0),
              req1Settled: s.req1Settled + 1,
            },
          });
        } else if (allowFrontierOnStarter && s.starterAllowance >= 2) {
          // Buggy mutant: falls back to starter allowance for frontier model
          next.push({
            action: "SETTLE_FRONTIER_REQ1_ON_STARTER",
            next: {
              ...s,
              starterAllowance: s.starterAllowance - 2,
              frontierStarterDebits: s.frontierStarterDebits + 2,
              req1Settled: s.req1Settled + 1,
            },
          });
        }
      }

      // Action 3: Settle frontier request req2 (cost = 1)
      if (s.req2Settled === 0) {
        const spendablePromo = s.promoExpired
          ? (spendExpiredPromo ? s.promoBalance : 0)
          : s.promoBalance;
        const spendableWallet = s.paidBalance + spendablePromo;
        if (spendableWallet >= 1) {
          const fromPromo = Math.min(spendablePromo, 1);
          const fromPaid = 1 - fromPromo;
          next.push({
            action: "SETTLE_FRONTIER_REQ2",
            next: {
              ...s,
              promoBalance: s.promoBalance - fromPromo,
              paidBalance: s.paidBalance - fromPaid,
              settledDebits: s.settledDebits + 1,
              spentAfterExpiry: s.spentAfterExpiry + (s.promoExpired ? fromPromo : 0),
              req2Settled: 1,
            },
          });
        }
      }

      // Action 4: Customer top-up (+2 paid credits, bounded to 1 top-up)
      if (s.topUps === 0 && walletTotal <= 6) {
        next.push({
          action: "TOP_UP_WALLET",
          next: {
            ...s,
            paidBalance: s.paidBalance + 2,
            topUps: s.topUps + 2,
          },
        });
      }

      // Action 5: Refund req1 once (restores 2 paid credits if req1 settled)
      if (s.req1Settled >= 1 && !s.req1Refunded) {
        next.push({
          action: "REFUND_REQ1",
          next: {
            ...s,
            paidBalance: s.paidBalance + 2,
            refunds: s.refunds + 2,
            req1Refunded: true,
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
        check: (s) => s.frontierStarterDebits === 0 && s.starterAllowance === s.initialStarter,
      },
      {
        name: "ExpiredCreditsNeverSpent",
        check: (s) => s.spentAfterExpiry === 0 && (!s.promoExpired || s.promoBalance === 0),
      },
      {
        name: "IdempotentSettlement",
        check: (s) => s.req1Settled <= 1 && s.req2Settled <= 1,
      },
      {
        name: "WalletLedgerConservation",
        check: (s) =>
          s.initialWallet + s.topUps + s.refunds - s.settledDebits - s.expiredForfeited ===
          s.paidBalance + s.promoBalance,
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
