#!/usr/bin/env node
import { checkModel, formatCounterexample } from "./lib/model-checker.mjs";
import {
  buildWakeSleepModel,
  WAKE_SLEEP_HISTORICAL_MUTANTS,
} from "./models/wake-sleep-lifecycle.mjs";
import {
  buildAttachWorkerLeaseModel,
  ATTACH_LEASE_HISTORICAL_MUTANTS,
} from "./models/attach-worker-lease.mjs";
import {
  buildBillingCreditLedgerModel,
  BILLING_CREDIT_HISTORICAL_MUTANTS,
} from "./models/billing-credit-ledger.mjs";

const SUITES = [
  {
    name: "wake-sleep-lifecycle",
    build: buildWakeSleepModel,
    mutants: WAKE_SLEEP_HISTORICAL_MUTANTS,
  },
  {
    name: "attach-worker-lease",
    build: buildAttachWorkerLeaseModel,
    mutants: ATTACH_LEASE_HISTORICAL_MUTANTS,
  },
  {
    name: "billing-credit-ledger",
    build: buildBillingCreditLedgerModel,
    mutants: BILLING_CREDIT_HISTORICAL_MUTANTS,
  },
];

export function runFormalVerification({ quiet = false } = {}) {
  const failures = [];
  const summary = [];

  for (const suite of SUITES) {
    const fixedResult = checkModel(suite.build());
    if (!fixedResult.ok) {
      failures.push(`Fixed model "${suite.name}" violated invariant:
${formatCounterexample(fixedResult)}`);
    } else if (!quiet) {
      console.log(formatCounterexample(fixedResult));
    }

    const mutantResults = [];
    for (const mutant of suite.mutants) {
      const result = checkModel(suite.build({ [mutant.id]: true }));
      if (result.ok) {
        failures.push(
          `Historical bug mutant "${mutant.id}" (${mutant.commit}) unexpectedly PASSED — model no longer catches past bug!`
        );
      } else if (result.violatedInvariant !== mutant.expectedInvariant) {
        failures.push(
          `Historical bug mutant "${mutant.id}" violated "${result.violatedInvariant}" instead of expected "${mutant.expectedInvariant}".`
        );
      } else if (!quiet) {
        console.log(
          `  REPLAY CAUGHT [${mutant.commit}] ${mutant.id} -> violated ${result.violatedInvariant} (${result.counterexample.length - 1} steps)`
        );
      }
      mutantResults.push({
        id: mutant.id,
        commit: mutant.commit,
        caught: !result.ok && result.violatedInvariant === mutant.expectedInvariant,
        violatedInvariant: result.violatedInvariant ?? null,
        traceLength: result.counterexample ? result.counterexample.length : 0,
      });
    }

    summary.push({
      model: suite.name,
      fixedOk: fixedResult.ok,
      statesExplored: fixedResult.statesExplored,
      transitionsExplored: fixedResult.transitionsExplored,
      mutantsCaught: mutantResults.filter((m) => m.caught).length,
      mutantsTotal: mutantResults.length,
      mutantResults,
    });
  }

  return { ok: failures.length === 0, failures, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = runFormalVerification();
  if (!res.ok) {
    for (const f of res.failures) console.error(f);
    process.exit(1);
  }
  console.log("PASS formal verification: all fixed models verified and all historical bug replays caught.");
}
