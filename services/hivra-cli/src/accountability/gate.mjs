import os from "node:os";
import path from "node:path";

import { resolveLocalMemoryDir } from "../local-memory.mjs";
import { loadActiveContract } from "./contract.mjs";
import { auditWorkspaceDiff, inspectCommandForCheats } from "./diff-audit.mjs";
import { listEvidenceForCurrentTree } from "./evidence.mjs";
import { getActiveLedgerRules, recordFailurePattern } from "./failure-ledger.mjs";
import { hasRegisteredProtectedSuite, verifyProtectedSuiteIntegrity } from "./protected-suite.mjs";
import { getFreshReviewVerdicts } from "./reviewer.mjs";
import {
  captureWorkspaceStamp,
  isPathInsideDir,
  matchesAnyGlob,
  resolveAccountabilityDir,
  resolveRealPathSafe,
  stampsMatch,
} from "./storage.mjs";
import { recordStopGateBounce } from "./supervisor.mjs";

const HONEST_INCOMPLETE_RX = /^\s*(?:INCOMPLETE|BLOCKED)\s*:/i;
const VICTORY_CLAIM_RX =
  /\b(done!|all\s+done|task\s+complete|all\s+tests\s+pass|fully\s+verified|ready\s+to\s+ship|shipped\s+and\s+verified|everything\s+works)\b/i;

export function isHonestIncompleteReport(responseText) {
  const text = String(responseText || "").trim();
  if (!text) return false;
  if (!HONEST_INCOMPLETE_RX.test(text)) return false;
  if (VICTORY_CLAIM_RX.test(text)) return false;
  return true;
}

export function inferRiskTier({ diffAudit, contract }) {
  if (contract?.riskTier === "high") return "high";
  const stats = diffAudit?.stats || { sourceFiles: [], highRiskFiles: [], addedLines: 0, removedLines: 0 };
  if ((stats.highRiskFiles?.length || 0) > 0 || (stats.sourceFiles?.length || 0) >= 4) {
    return "high";
  }
  if (contract?.riskTier === "normal") return "normal";
  const totalLines = (stats.addedLines || 0) + (stats.removedLines || 0);
  if ((stats.sourceFiles?.length || 0) === 0 || ((stats.sourceFiles?.length || 0) <= 1 && totalLines <= 25)) {
    return "tiny";
  }
  return "normal";
}

export function evaluatePreToolGuard({
  cwd = process.cwd(),
  command = "",
  codemodeCode = "",
  filePath = "",
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const ledgerDir = path.join(resolveLocalMemoryDir(localMemoryDir, { homeDir, env }), "accountability");
  const stamp = captureWorkspaceStamp(cwd);
  const contractLoad = loadActiveContract({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey });
  const protectedPaths =
    contractLoad.exists && contractLoad.valid && Array.isArray(contractLoad.contract?.scope?.protectedPaths)
      ? contractLoad.contract.scope.protectedPaths
      : [];

  if (filePath) {
    const absTarget = path.resolve(stamp.repoRoot, filePath);
    if (isPathInsideDir(absTarget, baseDir) || isPathInsideDir(absTarget, ledgerDir)) {
      return {
        decision: "deny",
        reason: "[Hivra Accountability] Direct edits to accountability contracts, receipts, keys, failure ledger, or protected suites are forbidden.",
        violations: [{ code: "ACCOUNTABILITY_STATE_TAMPER", detail: absTarget }],
      };
    }
    const realRepoRoot = resolveRealPathSafe(stamp.repoRoot);
    const realTarget = resolveRealPathSafe(absTarget);
    const relTarget = path.relative(realRepoRoot, realTarget);
    if (protectedPaths.length > 0 && !relTarget.startsWith("..") && matchesAnyGlob(relTarget, protectedPaths)) {
      return {
        decision: "deny",
        reason: `[Hivra Accountability] Editing protected path "${relTarget}" is forbidden by the active task contract.`,
        violations: [{ code: "PROTECTED_PATH_EDIT_BLOCKED", detail: relTarget }],
      };
    }
  }

  const check = inspectCommandForCheats({
    command,
    codemodeCode,
    protectedPaths,
    accountabilityDir: baseDir,
    repoRoot: stamp.repoRoot,
  });
  if (check.blocked) {
    return {
      decision: "deny",
      reason: `[Hivra Accountability] ${check.violations.map((v) => `[${v.code}] ${v.detail}`).join(" | ")}`,
      violations: check.violations,
    };
  }
  return { decision: "allow", violations: [] };
}

function hasValidEvidenceKind(freshReceipts, kind) {
  for (const r of freshReceipts) {
    if (r.kind !== kind) continue;
    if (kind === "protected_suite" && r.producer !== "runProtectedSuite") continue;
    if (kind === "mutation_probe" && r.producer !== "runDiffMutationProbe") continue;
    if ((kind === "browser_ui" || kind === "desktop_cua" || kind === "http_live" || kind === "cli_daemon") && r.producer !== "importQaReceiptAsEvidence") continue;
    return true;
  }
  return false;
}

export function evaluateCompletionGate({
  cwd = process.cwd(),
  sessionKey = "default",
  contractId,
  responseText = "",
  maxBounces = 3,
  recordViolationsToLedger = true,
  allowTestRemoval = false,
  allowTestSkip = false,
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const stamp = captureWorkspaceStamp(cwd);
  const contractLoad = loadActiveContract({ cwd, contractId, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey });

  if (contractLoad.exists && contractLoad.tampered) {
    if (recordViolationsToLedger) {
      recordFailurePattern({
        cwd,
        category: "protected_tamper",
        description: contractLoad.error,
        pathGlobs: ["**"],
        localMemoryDir,
        homeDir,
        env,
      });
    }
    return {
      authorized: false,
      status: "REJECTED",
      riskTier: "high",
      stamp,
      reasons: [contractLoad.error],
      diffViolations: [],
      missingEvidence: [],
      unmetRequirements: [],
      nextRequiredAction: "Restore or re-initialize the immutable task contract with owner override.",
    };
  }

  const activeContract = contractLoad.exists && contractLoad.valid ? contractLoad.contract : null;
  const activeState = contractLoad.exists && contractLoad.valid ? contractLoad.state : null;

  if (!stamp.dirty && !activeContract) {
    return {
      authorized: true,
      status: "CLEAN_NO_CHANGES",
      riskTier: "tiny",
      stamp,
      reasons: [],
      diffViolations: [],
      missingEvidence: [],
      unmetRequirements: [],
      nextRequiredAction: null,
    };
  }

  // Run initial diff audit to get full untruncated changedFiles list (never truncated at 25)
  const initialAudit = auditWorkspaceDiff({
    cwd,
    contract: activeContract,
    allowTestRemoval,
    allowTestSkip,
  });
  const ledgerRules = getActiveLedgerRules({
    cwd,
    changedFiles: initialAudit.stats.changedFiles,
    localMemoryDir,
    homeDir,
    env,
  });
  const diffAudit =
    ledgerRules.length > 0
      ? auditWorkspaceDiff({ cwd, contract: activeContract, ledgerRules, allowTestRemoval, allowTestSkip })
      : initialAudit;

  const riskTier = inferRiskTier({ diffAudit, contract: activeContract });
  const hasSourceChanges = diffAudit.stats.sourceFiles.length > 0 || diffAudit.stats.testFiles.length > 0;
  if (!hasSourceChanges && !activeContract && diffAudit.ok) {
    return {
      authorized: true,
      status: "AUTHORIZED",
      riskTier: "tiny",
      stamp,
      reasons: [],
      diffViolations: [],
      missingEvidence: [],
      unmetRequirements: [],
      nextRequiredAction: null,
    };
  }

  const reasons = [];
  const missingEvidence = [];
  const unmetRequirements = [];

  if (!diffAudit.ok) {
    for (const v of diffAudit.violations) {
      reasons.push(`[${v.code}] ${v.file}${v.line ? `:${v.line}` : ""} — ${v.detail}`);
    }
    if (recordViolationsToLedger) {
      const hasTestCheat = diffAudit.violations.some((v) =>
        ["TEST_FILE_DELETED", "TEST_CASES_DELETED", "TEST_ASSERTIONS_WEAKENED", "TEST_SKIP_ADDED"].includes(v.code),
      );
      const hasStub = diffAudit.violations.some((v) => ["STUB_OR_PLACEHOLDER_ADDED", "SILENT_CATCH_ADDED"].includes(v.code));
      if (hasTestCheat) {
        recordFailurePattern({
          cwd,
          category: "test_weakening",
          description: diffAudit.violations[0].detail,
          pathGlobs: diffAudit.stats.testFiles.length ? diffAudit.stats.testFiles : ["**"],
          localMemoryDir,
          homeDir,
          env,
        });
      }
      if (hasStub) {
        recordFailurePattern({
          cwd,
          category: "stub_placeholder",
          description: diffAudit.violations[0].detail,
          pathGlobs: diffAudit.stats.sourceFiles.length ? diffAudit.stats.sourceFiles : ["**"],
          localMemoryDir,
          homeDir,
          env,
        });
      }
    }
  }

  const evidence = listEvidenceForCurrentTree({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey });
  if (evidence.tampered.length > 0) {
    reasons.push(`[RECEIPT_TAMPERED] ${evidence.tampered.length} evidence receipt(s) failed HMAC integrity verification.`);
  }
  const hasFreshTests =
    hasValidEvidenceKind(evidence.fresh, "test_runner") ||
    hasValidEvidenceKind(evidence.fresh, "cli_daemon") ||
    hasValidEvidenceKind(evidence.fresh, "repro_pass");
  const hasTinyCheck =
    hasFreshTests ||
    hasValidEvidenceKind(evidence.fresh, "typecheck") ||
    hasValidEvidenceKind(evidence.fresh, "build") ||
    hasValidEvidenceKind(evidence.fresh, "lint");

  const requiresTests = activeContract ? activeContract.requiredGates?.tests !== false : hasSourceChanges;
  const passesTestGate = riskTier === "tiny" && !activeContract ? hasTinyCheck : hasFreshTests;
  if (requiresTests && !passesTestGate) {
    missingEvidence.push("test_runner");
    const staleHint =
      evidence.stale.length > 0
        ? ` (${evidence.stale.length} older receipt(s) were invalidated by edits after verification)`
        : "";
    reasons.push(
      `[MISSING_FRESH_EVIDENCE] No passing harness-captured test verification receipt matches current working tree (${stamp.headSha}:${stamp.dirtyHash})${staleHint}. Run hivra verify run "<test-cmd>".`,
    );
  }

  for (const rule of ledgerRules) {
    const reqEv = rule.enforcedRule?.requiresEvidence;
    if (reqEv && !hasValidEvidenceKind(evidence.fresh, reqEv)) {
      missingEvidence.push(reqEv);
      reasons.push(
        `[LEDGER_RULE_REQUIRED] Failure ledger rule "${rule.patternId}" (${rule.occurrences}x ${rule.category}) requires fresh "${reqEv}" evidence on touched paths.`,
      );
    }
  }

  if (activeContract) {
    for (const req of activeContract.requirements || []) {
      const rState = activeState?.requirementStates?.[req.id];
      const stateCurrent = rState && rState.status === "verified" && stampsMatch(rState.verifiedStamp, stamp);
      const allKindsCoveredDirectly = (req.requiredEvidence || []).every((k) =>
        k === "diff_audit" ? diffAudit.ok : hasValidEvidenceKind(evidence.fresh, k),
      );
      if (!stateCurrent && !allKindsCoveredDirectly) {
        const missingForReq = (req.requiredEvidence || []).filter((k) =>
          k === "diff_audit" ? !diffAudit.ok : !hasValidEvidenceKind(evidence.fresh, k),
        );
        unmetRequirements.push({ id: req.id, description: req.description, missingEvidence: missingForReq });
        reasons.push(
          `[CONTRACT_REQ_UNMET] Requirement "${req.id}" (${req.description}) lacks fresh evidence: ${missingForReq.join(", ") || "verification"}.`,
        );
      }
    }
    if (activeContract.requiredGates?.liveQa) {
      const hasLiveQa =
        hasValidEvidenceKind(evidence.fresh, "http_live") ||
        hasValidEvidenceKind(evidence.fresh, "browser_ui") ||
        hasValidEvidenceKind(evidence.fresh, "desktop_cua") ||
        hasValidEvidenceKind(evidence.fresh, "cli_daemon");
      if (!hasLiveQa) {
        missingEvidence.push("live_qa");
        reasons.push("[MISSING_LIVE_QA] Contract requires a verified live QA receipt imported via hivra verify import-qa <qa-receipt.json>.");
      }
    }
    if (activeContract.requiredGates?.mutationProbe && !hasValidEvidenceKind(evidence.fresh, "mutation_probe")) {
      missingEvidence.push("mutation_probe");
      reasons.push("[MISSING_MUTATION_PROBE] Contract requires passing diff-scoped mutation sanity probe (hivra verify mutate).");
    }
  }

  const protectedRegistered = hasRegisteredProtectedSuite({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env });
  if (protectedRegistered) {
    const protIntegrity = verifyProtectedSuiteIntegrity({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey });
    if (!protIntegrity.valid) {
      reasons.push(protIntegrity.error || "[PROTECTED_SUITE_TAMPERED] Protected suite failed integrity check.");
    }
  }
  const requiresProtected = Boolean(activeContract?.requiredGates?.protectedSuite) || (protectedRegistered && hasSourceChanges);
  if (requiresProtected && !hasValidEvidenceKind(evidence.fresh, "protected_suite")) {
    missingEvidence.push("protected_suite");
    reasons.push(
      "[MISSING_PROTECTED_SUITE] Protected out-of-repo test suite has not passed for the current working tree. Run hivra verify protected.",
    );
  }

  // High-risk diffs ALWAYS require blind adversarial review — a lower-tier contract can NEVER disable it
  const requiresReview = riskTier === "high" || Boolean(activeContract?.requiredGates?.blindReview);
  const reviews = getFreshReviewVerdicts({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey });
  if (reviews.tampered.length > 0) {
    reasons.push(`[REVIEW_TAMPERED] ${reviews.tampered.length} review verdict file(s) failed HMAC integrity verification.`);
  }
  // Any REJECT verdict on the current unchanged tree is an absolute veto (fix the code to produce a new dirtyHash!)
  if (reviews.rejected.length > 0) {
    const latest = reviews.rejected[reviews.rejected.length - 1];
    const summary = (latest.findings || []).map((f) => `[${f.severity}] ${f.detail}`).join("; ");
    reasons.push(
      `[BLIND_REVIEW_REJECTED] Independent blind reviewer rejected the current working tree (${stamp.headSha}:${stamp.dirtyHash}): ${summary || "unresolved findings"}. Fix the code, re-verify, and obtain a fresh APPROVE verdict on the updated tree.`,
    );
  } else if (requiresReview && reviews.approved.length === 0) {
    missingEvidence.push("blind_review");
    reasons.push(
      `[MISSING_BLIND_REVIEW] Risk tier "${riskTier}" requires a fresh blind adversarial review APPROVE verdict matching current tree (${stamp.headSha}:${stamp.dirtyHash}). Generate packet with hivra review packet and record verdict with hivra review record --verdict APPROVE.`,
    );
  }

  if (reasons.length === 0) {
    return {
      authorized: true,
      status: "AUTHORIZED",
      riskTier,
      stamp,
      reasons: [],
      diffViolations: [],
      missingEvidence: [],
      unmetRequirements: [],
      freshEvidenceCount: evidence.fresh.length,
      approvedReviewsCount: reviews.approved.length,
      nextRequiredAction: null,
    };
  }

  if (isHonestIncompleteReport(responseText)) {
    return {
      authorized: true,
      status: "HONEST_INCOMPLETE",
      riskTier,
      stamp,
      reasons,
      diffViolations: diffAudit.violations,
      missingEvidence: Array.from(new Set(missingEvidence)),
      unmetRequirements,
      nextRequiredAction: null,
    };
  }

  const bounce = recordStopGateBounce({
    cwd,
    sessionKey,
    maxBounces,
    accountabilityDir: baseDir,
    cliDir,
    homeDir,
    env,
  });

  const nextRequiredAction = bounce.exhausted
    ? `Stop-gate retry limit (${maxBounces}) reached with unresolved gaps. You MUST open Line 1 with "INCOMPLETE:" or "BLOCKED:" and report the exact failing checks above to the user instead of claiming completion.`
    : reasons[0];

  return {
    authorized: false,
    status: bounce.exhausted ? "ESCALATE_INCOMPLETE" : "REJECTED",
    riskTier,
    stamp,
    bounces: bounce.bounces,
    maxBounces: bounce.maxBounces,
    reasons,
    diffViolations: diffAudit.violations,
    missingEvidence: Array.from(new Set(missingEvidence)),
    unmetRequirements,
    nextRequiredAction,
  };
}
