import test from "node:test";
import assert from "node:assert/strict";
import { runFormalVerification } from "./verify.mjs";
import { checkModel } from "./lib/model-checker.mjs";
import { buildWakeSleepModel } from "./models/wake-sleep-lifecycle.mjs";
import { buildAttachWorkerLeaseModel } from "./models/attach-worker-lease.mjs";
import { buildBillingCreditLedgerModel } from "./models/billing-credit-ledger.mjs";

test("all fixed formal models pass and every historical bug mutant fails on its expected invariant", () => {
  const res = runFormalVerification({ quiet: true });
  assert.equal(res.ok, true, res.failures.join("\n"));
  assert.equal(res.summary.length, 3);
  for (const suite of res.summary) {
    assert.equal(suite.fixedOk, true);
    assert.ok(suite.statesExplored >= 5, `${suite.model} should explore nontrivial state space`);
    assert.equal(suite.mutantsCaught, suite.mutantsTotal);
  }
});

test("wake-sleep mutant counterexample traces start from INIT and end in violating state", () => {
  const res = checkModel(buildWakeSleepModel({ bug_ced7691be_retry_after_dispatch: true }));
  assert.equal(res.ok, false);
  assert.equal(res.violatedInvariant, "NoReplayedDispatchedWake");
  assert.equal(res.counterexample[0].action, "INIT");
  assert.equal(res.counterexample.at(-1).state.dispatchedCount, 2);
});

test("attach-worker-lease mutant counterexample proves concurrent dual-worker claim", () => {
  const res = checkModel(buildAttachWorkerLeaseModel({ bug_b93ee4e9c_unserialized_worker_claim: true }));
  assert.equal(res.ok, false);
  assert.equal(res.violatedInvariant, "SingleActiveWorkerPerItem");
  const last = res.counterexample.at(-1).state;
  assert.equal(last.worker1, "working");
  assert.equal(last.worker2, "working");
});

test("billing-credit-ledger mutant counterexample proves expired promo credit spend", () => {
  const res = checkModel(buildBillingCreditLedgerModel({ bug_spend_expired_promo_credit: true }));
  assert.equal(res.ok, false);
  assert.equal(res.violatedInvariant, "ExpiredCreditsNeverSpent");
});
