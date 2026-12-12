import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  auditWorkspaceDiff,
  buildBlindReviewPacket,
  closeTaskContract,
  createTaskContract,
  evaluateCompletionGate,
  evaluatePreToolGuard,
  getActiveLedgerRules,
  importQaReceiptAsEvidence,
  loadActiveContract,
  recordFailurePattern,
  recordReviewVerdict,
  recordTrajectoryEvent,
  registerProtectedSuite,
  runAndRecordEvidence,
  runDiffMutationProbe,
  runProtectedSuite,
} from "../src/accountability/index.mjs";
import { runCli } from "../src/cli.mjs";
import { saveFeatures } from "../src/config.mjs";
import { createVerifiedCheckpoint, inspectActiveRepoCheckpoint } from "../src/local-memory.mjs";
import { handleMcpMessage } from "../src/mcp-server.mjs";
import { isNoopVerificationCommand } from "../src/accountability/evidence.mjs";
import { runMemoryCommand } from "../src/memory-bridge.mjs";
import { runAgentHook } from "../src/mesh-client.mjs";
import { runQaPlan } from "../src/qa/harness.mjs";

function makeGitFixture(prefix = "hivra-acc-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(root, "repo");
  const cliDir = path.join(root, "cli");
  const homeDir = path.join(root, "home");
  const localMemoryDir = path.join(root, "mem");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(localMemoryDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "QA"], { cwd: repoDir });
  fs.writeFileSync(
    path.join(repoDir, "calc.mjs"),
    "export function isAdult(age) {\n  return age >= 18;\n}\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "calc.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { isAdult } from "./calc.mjs";',
      'test("isAdult checks threshold", () => {',
      '  assert.equal(isAdult(18), true);',
      '  assert.equal(isAdult(17), false);',
      '});',
      "",
    ].join("\n"),
  );
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  return { root, repoDir, cliDir, homeDir, localMemoryDir };
}

test("Layer 1: Immutable task contract blocks tampering, enforces allowedPaths/protectedPaths, and starts default-FAIL", () => {
  const fx = makeGitFixture("hivra-acc-l1-");
  try {
    const created = createTaskContract({
      cwd: fx.repoDir,
      goal: "Update age check safely",
      requirements: ["req-age::Handle boundary ages::test_runner,diff_audit"],
      allowedPaths: ["calc.mjs", "calc.test.mjs"],
      protectedPaths: ["protected/**"],
      riskTier: "normal",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(created.state.requirementStates["req-age"].status, "unverified");

    fs.writeFileSync(path.join(fx.repoDir, "unplanned.mjs"), "export const x = 1;\n");
    const scopeFail = evaluateCompletionGate({
      cwd: fx.repoDir,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(scopeFail.authorized, false);
    assert.ok(scopeFail.reasons.some((r) => r.includes("UNPLANNED_FILE_MODIFIED")));
    fs.rmSync(path.join(fx.repoDir, "unplanned.mjs"));

    const guardProtected = evaluatePreToolGuard({
      cwd: fx.repoDir,
      filePath: "protected/hidden.test.mjs",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(guardProtected.decision, "deny");
    assert.ok(guardProtected.reason.includes("protected"));

    fs.chmodSync(created.contractPath, 0o600);
    const tampered = JSON.parse(fs.readFileSync(created.contractPath, "utf8"));
    tampered.requirements = [];
    fs.writeFileSync(created.contractPath, JSON.stringify(tampered, null, 2));
    const loaded = loadActiveContract({ cwd: fx.repoDir, cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(loaded.valid, false);
    assert.equal(loaded.tampered, true);
    const tamperGate = evaluateCompletionGate({
      cwd: fx.repoDir,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(tamperGate.authorized, false);
    assert.ok(tamperGate.reasons[0].includes("CONTRACT_TAMPERED"));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Layer 2 + Diff Audit: blocks cheat commands, stale receipts on 1-byte edit, weakened assertions, stubs, and self-reported checkpoints", async () => {
  const fx = makeGitFixture("hivra-acc-l2-");
  try {
    const selfCp = await runMemoryCommand(
      "checkpoint",
      ["Claim everything works"],
      { verified: "all tests pass" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(selfCp.ok, true);
    assert.equal(selfCp.trust, "self_reported");
    assert.equal(selfCp.verified, false);
    assert.equal(inspectActiveRepoCheckpoint({ cwd: fx.repoDir, localMemoryDir: fx.localMemoryDir, homeDir: fx.homeDir }).page.trust, "self_reported");

    const maskedRun = runAndRecordEvidence({
      cwd: fx.repoDir,
      command: "node --test calc.test.mjs || true",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(maskedRun.ok, false);
    assert.equal(maskedRun.blocked, true);

    const noVerifyGuard = evaluatePreToolGuard({
      cwd: fx.repoDir,
      command: "git commit --no-verify -m \"skip\"",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(noVerifyGuard.decision, "deny");

    const safeGitLog = evaluatePreToolGuard({
      cwd: fx.repoDir,
      command: "git log --grep=\"commit\" -n 5",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(safeGitLog.decision, "allow");

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), 'export function isAdult(age) {\n  throw new Error("not implemented");\n}\n');
    const stubAudit = auditWorkspaceDiff({ cwd: fx.repoDir });
    assert.equal(stubAudit.ok, false);
    assert.ok(stubAudit.violations.some((v) => v.code === "STUB_OR_PLACEHOLDER_ADDED"));

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  return age >= 21;\n}\n");
    fs.writeFileSync(
      path.join(fx.repoDir, "calc.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { isAdult } from "./calc.mjs";\ntest("isAdult checks threshold", () => {\n  assert.equal(isAdult(21), true);\n});\n',
    );
    const weakAudit = auditWorkspaceDiff({ cwd: fx.repoDir });
    assert.equal(weakAudit.ok, false);
    assert.ok(weakAudit.violations.some((v) => v.code === "TEST_ASSERTIONS_WEAKENED"));

    fs.writeFileSync(
      path.join(fx.repoDir, "calc.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { isAdult } from "./calc.mjs";\ntest("isAdult checks threshold", () => {\n  assert.equal(isAdult(21), true);\n  assert.equal(isAdult(20), false);\n});\n',
    );
    const passRun = runAndRecordEvidence({
      cwd: fx.repoDir,
      command: "node --test calc.test.mjs",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(passRun.ok, true);
    const greenGate = evaluateCompletionGate({
      cwd: fx.repoDir,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(greenGate.authorized, true);

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  return age >= 21; // tweaked\n}\n");
    const staleGate = evaluateCompletionGate({
      cwd: fx.repoDir,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(staleGate.authorized, false);
    assert.ok(staleGate.reasons.some((r) => r.includes("invalidated by edits")));

    const qaOutPath = path.join(fx.root, "qa-receipt.json");
    const qaRes = await runQaPlan({
      planInput: {
        title: "Calc CLI check",
        environment: { env: "local" },
        scenarios: [
          {
            id: "calc-test",
            driver: "cli_daemon",
            requiredBoundary: "unit_integration",
            steps: [{ command: "node --test calc.test.mjs" }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir: fx.repoDir,
      receiptOutputPath: qaOutPath,
      autoCheckpoint: false,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(qaRes.ok, true);
    const imported = importQaReceiptAsEvidence({
      cwd: fx.repoDir,
      qaReceiptPath: qaOutPath,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(imported.ok, true);
    assert.ok(imported.importedKinds.includes("cli_daemon"));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Layer 3 + Supervisor: blind review strips worker prose, blocks on REJECT, enforces 3-strike root cause and bounded bounces", () => {
  const fx = makeGitFixture("hivra-acc-l3-");
  try {
    fs.writeFileSync(path.join(fx.repoDir, "auth.mjs"), "export function verifyToken(t) {\n  return typeof t === \"string\" && t.length > 10;\n}\n");
    const passRun = runAndRecordEvidence({
      cwd: fx.repoDir,
      command: "node --test calc.test.mjs",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(passRun.ok, true);

    const noRev = evaluateCompletionGate({
      cwd: fx.repoDir,
      sessionKey: "s-rev",
      maxBounces: 2,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(noRev.authorized, false);
    assert.equal(noRev.riskTier, "high");
    assert.ok(noRev.reasons.some((r) => r.includes("MISSING_BLIND_REVIEW")));

    const packet = buildBlindReviewPacket({
      cwd: fx.repoDir,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(packet.workerSummaryExcluded, true);
    assert.ok(packet.markdown.includes("Worker prose and self-assessments have been intentionally stripped"));

    assert.throws(() =>
      recordReviewVerdict({
        cwd: fx.repoDir,
        verdict: "APPROVE",
        reviewerModel: "reviewer-b",
        findings: ["P1:auth.mjs:Missing expiry check"],
        cliDir: fx.cliDir,
        homeDir: fx.homeDir,
      }),
    );

    recordReviewVerdict({
      cwd: fx.repoDir,
      verdict: "REJECT",
      reviewerModel: "reviewer-b",
      findings: ["P1:auth.mjs:Missing expiry check"],
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    const rejGate = evaluateCompletionGate({
      cwd: fx.repoDir,
      sessionKey: "s-rev",
      maxBounces: 2,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(rejGate.authorized, false);
    assert.ok(rejGate.reasons.some((r) => r.includes("BLIND_REVIEW_REJECTED")));

    const honestEsc = evaluateCompletionGate({
      cwd: fx.repoDir,
      sessionKey: "s-rev",
      responseText: "INCOMPLETE: auth.mjs still fails P1 expiry check from blind reviewer.",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(honestEsc.authorized, true);
    assert.equal(honestEsc.status, "HONEST_INCOMPLETE");

    // Recording APPROVE on the exact same unchanged working tree MUST NOT clear an open REJECT veto!
    recordReviewVerdict({
      cwd: fx.repoDir,
      verdict: "APPROVE",
      reviewerModel: "reviewer-b",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    const stillRejected = evaluateCompletionGate({
      cwd: fx.repoDir,
      sessionKey: "s-rev",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(stillRejected.authorized, false);
    assert.ok(stillRejected.reasons.some((r) => r.includes("BLIND_REVIEW_REJECTED")));

    // Actually fix auth.mjs (new dirtyHash), re-verify, generate fresh blind packet, and obtain fresh APPROVE -> NOW authorized!
    fs.writeFileSync(path.join(fx.repoDir, "auth.mjs"), "export function verifyToken(t, expMs) {\n  return typeof t === \"string\" && t.length > 10 && expMs > Date.now();\n}\n");
    const reVerify = runAndRecordEvidence({ cwd: fx.repoDir, command: "node --test calc.test.mjs", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(reVerify.ok, true);
    const rePacket = buildBlindReviewPacket({ cwd: fx.repoDir, cliDir: fx.cliDir, homeDir: fx.homeDir });
    recordReviewVerdict({
      cwd: fx.repoDir,
      verdict: "APPROVE",
      reviewerModel: "reviewer-b",
      packetId: rePacket.packetId,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    const approvedGate = evaluateCompletionGate({
      cwd: fx.repoDir,
      sessionKey: "s-rev",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(approvedGate.authorized, true);

    recordTrajectoryEvent({ cwd: fx.repoDir, sessionKey: "s-loop", event: "edit", filePath: "auth.mjs", cliDir: fx.cliDir, homeDir: fx.homeDir });
    recordTrajectoryEvent({ cwd: fx.repoDir, sessionKey: "s-loop", event: "edit", filePath: "auth.mjs", cliDir: fx.cliDir, homeDir: fx.homeDir });
    const strike3 = recordTrajectoryEvent({ cwd: fx.repoDir, sessionKey: "s-loop", event: "edit", filePath: "auth.mjs", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(strike3.intervention.action, "require_root_cause");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Layer 4 + Layer 5: Protected suite detects tampering, diff mutation probe catches theater tests, and failure ledger auto-escalates", () => {
  const fx = makeGitFixture("hivra-acc-l45-");
  try {
    const hiddenSrc = path.join(fx.root, "hidden-src");
    fs.mkdirSync(hiddenSrc, { recursive: true });
    fs.writeFileSync(
      path.join(hiddenSrc, "hidden.test.mjs"),
      'import assert from "node:assert/strict";\nimport { isAdult } from "' + path.join(fx.repoDir, "calc.mjs") + '";\nassert.equal(isAdult(18), true);\nassert.equal(isAdult(0), false);\n',
    );
    const reg = registerProtectedSuite({
      cwd: fx.repoDir,
      sourceDir: hiddenSrc,
      command: "node \"$HIVRA_PROTECTED_SUITE_DIR/hidden.test.mjs\"",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    assert.equal(reg.ok, true);

    const protPass = runProtectedSuite({ cwd: fx.repoDir, cliDir: fx.cliDir, homeDir: fx.homeDir, localMemoryDir: fx.localMemoryDir });
    assert.equal(protPass.ok, true);

    const lockedHiddenFile = path.join(reg.suiteDir, "files", "hidden.test.mjs");
    fs.chmodSync(lockedHiddenFile, 0o600);
    fs.writeFileSync(lockedHiddenFile, "process.exit(0);\n");
    const protTamper = runProtectedSuite({ cwd: fx.repoDir, cliDir: fx.cliDir, homeDir: fx.homeDir, localMemoryDir: fx.localMemoryDir });
    assert.equal(protTamper.ok, false);
    assert.equal(protTamper.tampered, true);
    assert.ok(protTamper.error.includes("PROTECTED_SUITE_TAMPERED"));

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  if (age >= 18) return true;\n  return false;\n}\n");
    fs.writeFileSync(path.join(fx.repoDir, "theater.test.mjs"), 'import assert from "node:assert/strict";\nassert.equal(1 + 1, 2);\n');
    const theaterRes = runDiffMutationProbe({
      cwd: fx.repoDir,
      testCommand: "node theater.test.mjs",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(theaterRes.ok, false);
    assert.equal(theaterRes.theaterTestsDetected, true);
    assert.equal(theaterRes.caught, 0);

    const strongRes = runDiffMutationProbe({
      cwd: fx.repoDir,
      testCommand: "node --test calc.test.mjs",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(strongRes.ok, true);
    assert.ok(strongRes.caught > 0);

    const rec1 = recordFailurePattern({
      cwd: fx.repoDir,
      category: "mock_boundary",
      description: "Mocked live API instead of hitting endpoint",
      pathGlobs: ["calc.mjs"],
      requiresEvidence: "http_live",
      autoEscalateAt: 2,
      localMemoryDir: fx.localMemoryDir,
      homeDir: fx.homeDir,
    });
    assert.equal(rec1.entry.enforcedRule.active, false);
    const rec2 = recordFailurePattern({
      cwd: fx.repoDir,
      category: "mock_boundary",
      description: "Mocked live API a second time",
      pathGlobs: ["calc.mjs"],
      requiresEvidence: "http_live",
      autoEscalateAt: 2,
      localMemoryDir: fx.localMemoryDir,
      homeDir: fx.homeDir,
    });
    assert.equal(rec2.entry.enforcedRule.active, true);
    assert.equal(rec2.escalatedNow, true);
    const activeRules = getActiveLedgerRules({ cwd: fx.repoDir, changedFiles: ["calc.mjs"], localMemoryDir: fx.localMemoryDir, homeDir: fx.homeDir });
    assert.ok(activeRules.some((r) => r.enforcedRule.requiresEvidence === "http_live"));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Codex Stop warns about absent or stale evidence but enforces failed goals and contracts", async () => {
  const fx = makeGitFixture("hivra-codex-stop-");
  try {
    saveFeatures({ "agent-mesh": false }, fx.cliDir);
    const workspace = { cwd: fx.repoDir, homeDir: fx.homeDir, localMemoryDir: fx.localMemoryDir };
    const stop = (payload = {}, env = {}) => runAgentHook({
      ...workspace,
      runtime: "codex",
      event: "done",
      cliDir: fx.cliDir,
      socketPath: path.join(fx.root, "missing.sock"),
      stdinPayload: { session_id: "codex-stop", last_assistant_message: "All tests pass.", ...payload },
      env,
    });
    const missing = await stop();
    assert.equal(missing.blocking, false);
    assert.deepEqual(missing.hookOutput, { systemMessage: missing.additionalContext });
    assert.match(missing.hookOutput.systemMessage, /checkpoint/i);
    assert.equal(inspectActiveRepoCheckpoint(workspace).exists, false);
    assert.equal((await stop({ stop_hook_active: true })).emitted, false);
    assert.equal((await stop({}, { HIVRA_ACCOUNTABILITY_STRICT: "1" })).hookOutput.decision, "block");

    createVerifiedCheckpoint({ ...workspace, verifiedChecks: ["node --test -> 1 passed"] });
    assert.equal((await stop()).emitted, false);
    fs.appendFileSync(path.join(fx.repoDir, "calc.mjs"), "// changed after verification\n");
    const stale = await stop();
    assert.equal(stale.blocking, false);
    assert.deepEqual(stale.hookOutput, { systemMessage: stale.additionalContext });
    assert.equal(inspectActiveRepoCheckpoint(workspace).status, "stale");

    createVerifiedCheckpoint({
      ...workspace,
      goalContract: { checked: true, passed: false, summary: "Only one of two requirements met" },
    });
    const incomplete = await stop();
    assert.equal(incomplete.hookOutput.decision, "block");
    assert.match(incomplete.hookOutput.reason, /INCOMPLETE/);

    createVerifiedCheckpoint({ ...workspace, verifiedChecks: ["node --test -> 1 passed"] });
    createTaskContract({ ...workspace, cliDir: fx.cliDir, goal: "Check calc", requirements: ["r1::Pass tests::test_runner"] });
    const gated = await stop();
    assert.equal(gated.hookOutput.decision, "block");
    assert.match(gated.hookOutput.reason, /ACCOUNTABILITY GATE/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("CLI, MCP, and runAgentHook end-to-end integration with Accountability Gate", async () => {
  const fx = makeGitFixture("hivra-acc-e2e-");
  try {
    saveFeatures({ "agent-mesh": false }, fx.cliDir);

    let out = "";
    const stdout = { write: (s) => { out += s; } };
    const initCode = await runCli(
      ["contract", "init", "Fix calc boundary", "--req", "r1::Pass tests::test_runner", "--cwd", fx.repoDir, "--json"],
      { stdout, cliDir: fx.cliDir, homeDir: fx.homeDir },
    );
    assert.equal(initCode, 0);
    assert.equal(JSON.parse(out).ok, true);

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  return age >= 18 && Number.isFinite(age);\n}\n");
    const hookBlock = await runAgentHook({
      runtime: "claude",
      event: "done",
      stdinPayload: { session_id: "s-hook", stop_hook_active: true, last_assistant_message: "Updated calc." },
      cwd: fx.repoDir,
      homeDir: fx.homeDir,
      cliDir: fx.cliDir,
      socketPath: path.join(fx.root, "missing.sock"),
      localMemoryDir: fx.localMemoryDir,
    });
    assert.equal(hookBlock.emitted, true);
    assert.equal(hookBlock.blocking, true);
    assert.equal(hookBlock.hookOutput.decision, "block");

    out = "";
    const runCode = await runCli(
      ["verify", "run", "node --test calc.test.mjs", "--req", "r1", "--cwd", fx.repoDir, "--json"],
      { stdout, cliDir: fx.cliDir, homeDir: fx.homeDir },
    );
    assert.equal(runCode, 0);
    assert.equal(JSON.parse(out).ok, true);

    const mcpGate = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "hivra_verify_completion", arguments: { action: "gate", cwd: fx.repoDir } },
      },
      { cliDir: fx.cliDir, homeDir: fx.homeDir },
    );
    const gateBody = JSON.parse(mcpGate.result.content[0].text);
    assert.equal(gateBody.authorized, true);

    const closed = closeTaskContract({ cwd: fx.repoDir, status: "completed", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(closed.ok, true);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});


test("Adversarial hardening regressions: kind spoofing, failed/stale QA import, fake --receipt, contract lock, dummy-test delete, rename bypass, symlink tamper, CLI flags, and O(n) ReDoS bounds", async () => {
  const fx = makeGitFixture("hivra-acc-hard-");
  try {
    // 1. Kind spoofing & no-op commands blocked
    const spoofProt = runAndRecordEvidence({ cwd: fx.repoDir, command: "node --test calc.test.mjs", kind: "protected_suite", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(spoofProt.ok, false);
    assert.equal(spoofProt.blocked, true);
    const spoofMut = runAndRecordEvidence({ cwd: fx.repoDir, command: "node --test calc.test.mjs", kind: "mutation_probe", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(spoofMut.ok, false);
    const noopRun = runAndRecordEvidence({ cwd: fx.repoDir, command: "true", kind: "test_runner", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(noopRun.ok, false);
    assert.equal(noopRun.blocked, true);

    // 1b. checkpoint --run with no-op ("true" / "echo NOT READY") MUST be rejected with RED / INCOMPLETE and NOT mint verified receipt; real command printing NOT READY MUST also fail goalContract
    const noopCp = await runMemoryCommand(
      "checkpoint",
      ["Noop run"],
      { run: "true" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(noopCp.ok, false);
    assert.equal(noopCp.stamp, "RED / INCOMPLETE");
    assert.match(noopCp.error, /No-op check/i);

    const realNotReadyCp = await runMemoryCommand(
      "checkpoint",
      ["State check"],
      { expect: "state == READY", run: 'node -e "console.log(\'NOT READY\')"' },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(realNotReadyCp.ok, false);
    assert.equal(realNotReadyCp.stamp, "RED / INCOMPLETE");
    assert.equal(realNotReadyCp.goalContract?.checked, true);
    assert.equal(realNotReadyCp.goalContract?.passed, false);
    assert.equal(realNotReadyCp.goalContract?.actualState, "NOT READY");

    // 1b3. RED / INCOMPLETE checkpoint MUST NOT leak a passing test_runner receipt into completion gate
    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  return age >= 21; // leaky check\n}\n");
    const leakCp = await runMemoryCommand(
      "checkpoint",
      ["Certify all 1004 apps"],
      { run: 'node -e "console.log(\'12/12 unit tests passed\')"', verified: "Certified 115 of 1,004 apps", expect: "1004/1004" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(leakCp.ok, false);
    const gateAfterRedCp = evaluateCompletionGate({ cwd: fx.repoDir, cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, homeDir: fx.homeDir });
    assert.equal(gateAfterRedCp.authorized, false);
    assert.ok(gateAfterRedCp.reasons.some((r) => /MISSING_FRESH_EVIDENCE/.test(r)));

    // 1b4. Shell --expect no-op/cheat probes, untrusted --verified prose satisfying --expect, self-declared --actual-count, and contradictory GREEN / VERIFIED on self_reported MUST all fail closed
    for (const badExpect of ["true", "echo 1004 >= 1004", "node -e 'process.exit(1)' || true", "sh -c true", "pwd"]) {
      const expRes = await runMemoryCommand(
        "checkpoint",
        ["Bypass via expect"],
        { expect: badExpect },
        { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
      );
      assert.equal(expRes.ok, false, `Expected --expect "${badExpect}" to be rejected`);
      assert.equal(expRes.stamp, "RED / INCOMPLETE");
    }
    const proseExpectCp = await runMemoryCommand(
      "checkpoint",
      ["Migrate 10 apps"],
      { expect: "10 apps", verified: "10/10 apps" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(proseExpectCp.ok, false);
    assert.equal(proseExpectCp.stamp, "RED / INCOMPLETE");

    const selfReportCp = await runMemoryCommand(
      "checkpoint",
      ["Claim done"],
      { verified: "all tests pass" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(selfReportCp.ok, true);
    assert.equal(selfReportCp.trust, "self_reported");
    assert.equal(selfReportCp.verified, false);
    assert.notEqual(selfReportCp.stamp, "GREEN / VERIFIED");
    assert.equal(selfReportCp.page.content.includes("# Verified Checkpoint"), false);
    assert.equal(selfReportCp.page.content.includes("[VERIFIED]"), false);

    // 1b4b. Linear O(n) ReDoS bounds for CodeQL-flagged noop/wrapper inputs
    const redosStart = Date.now();
    assert.equal(isNoopVerificationCommand("wc" + "\t".repeat(20_000)), true);
    assert.equal(isNoopVerificationCommand("wc>" + "!>".repeat(5_000)), true);
    assert.equal(isNoopVerificationCommand("sh\t-c\t" + "\t".repeat(20_000) + "true"), true);
    assert.equal(isNoopVerificationCommand("eval\t" + "\t".repeat(20_000) + "true"), true);
    assert.equal(isNoopVerificationCommand("wc" + "0".repeat(20_000)), false);
    assert.equal(isNoopVerificationCommand("python3 2>&1"), true);
    assert.equal(isNoopVerificationCommand("node >/dev/null 2>&1"), true);
    assert.equal(isNoopVerificationCommand("node --test calc.test.mjs"), false);
    assert.ok(Date.now() - redosStart < 2000, "isNoopVerificationCommand must run in linear O(n) time");

    // 1b5. Pipeline / wrapper / bare-interpreter bypasses MUST be rejected in verify run & checkpoint --run
    for (const bypassCmd of ["sh -c true", "bash -c 'echo ok'", "eval true", "node", "python3", "node --test calc.test.mjs | wc -l", "node -e 'process.exit(1)' || /bin/true", "node -e 'process.exit(1)'; echo ok", "node -e 'process.exit(1)'\ntrue", "node -e 'process.exit(1)' & true", "node -e 'process.exit(1)' &"]) {
      const r = runAndRecordEvidence({ cwd: fx.repoDir, command: bypassCmd, kind: "test_runner", cliDir: fx.cliDir, homeDir: fx.homeDir });
      assert.equal(r.ok, false, `Expected "${bypassCmd}" to be blocked`);
      assert.equal(r.blocked, true, `Expected "${bypassCmd}" blocked=true`);
    }

    // 1b6. Self-forged unkeyed sha256 QA receipt (not issued by runQaPlan) MUST be rejected by checkpoint --receipt and verify import-qa
    const { buildQaReceipt, captureBuildStamp } = await import("../src/qa/receipt.mjs");
    const forgedQa = buildQaReceipt({
      runId: "forged-1",
      plan: { title: "Forged", environment: { env: "local" } },
      planSha256: "abc",
      build: captureBuildStamp(fx.repoDir),
      targetParity: { checked: false, passed: true },
      hygiene: { checked: false, passed: true },
      scenarios: [{ scenarioId: "s1", driver: "cli_daemon", required: true, status: "pass", requiredBoundary: "installed_binary", executedAgainst: "installed_binary" }],
      totalDurationMs: 1,
    });
    const forgedQaPath = path.join(fx.root, "forged-sha256-qa.json");
    fs.writeFileSync(forgedQaPath, JSON.stringify({ payload: forgedQa.payload, integrity: forgedQa.integrity }));
    const forgedImport = importQaReceiptAsEvidence({ cwd: fx.repoDir, qaReceiptPath: forgedQaPath, cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(forgedImport.ok, false);
    assert.match(forgedImport.error, /Unattested sha256/i);
    const forgedCp = await runMemoryCommand(
      "checkpoint",
      ["Forged receipt"],
      { receipt: forgedQaPath },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(forgedCp.ok, false);
    assert.equal(forgedCp.stamp, "RED / INCOMPLETE");

    // 1b7. APPROVE review verdict without a fresh signed blind packet MUST throw; --verified false and --tags verified on checkpoint/* MUST NOT verify
    assert.throws(
      () => recordReviewVerdict({ cwd: fx.repoDir, verdict: "APPROVE", reviewerModel: "self", cliDir: fx.cliDir, homeDir: fx.homeDir }),
      /fresh signed blind review packet/i,
    );
    const falseVerified = await runMemoryCommand(
      "remember",
      ["Not verified"],
      { slug: "notes/not-verified", body: "plain", verified: "false", tags: "verified,notes" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(falseVerified.page.trust, "note");
    assert.equal(falseVerified.page.tags.includes("verified"), false);

    // 1b8. Unquoted verify run, bare --receipt, repeated contract --expect, self-declared --actual-count, and [SELF-REPORTED] badge in mem list
    let unqOut = "";
    const unqCode = await runCli(["verify", "run", "node", "--test", "calc.test.mjs", "--cwd", fx.repoDir, "--json"], {
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      stdout: { write: (s) => { unqOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(unqCode, 1);
    assert.match(JSON.parse(unqOut).error, /Quote the verification command/i);

    let bareRcptOut = "";
    const bareRcptCode = await runCli(["checkpoint", "Goal", "--cwd", fx.repoDir, "--receipt", "--verified", "all pass", "--json"], {
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      stdout: { write: (s) => { bareRcptOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(bareRcptCode, 1);
    assert.equal(JSON.parse(bareRcptOut).stamp, "RED / INCOMPLETE");

    fs.writeFileSync(path.join(fx.repoDir, "calc.mjs"), "export function isAdult(age) {\n  return age >= 18;\n}\n");
    const selfDeclaredMetricCp = await runMemoryCommand(
      "checkpoint",
      ["Migrate 10 apps"],
      { expect: "10 apps", run: "node --test calc.test.mjs", "actual-count": "10" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(selfDeclaredMetricCp.verified, false);
    assert.equal(selfDeclaredMetricCp.trust, "self_reported");

    // goalContract.actual alias AND --receipt + --actual-count MUST NOT mint trust: "verified"
    const actualAliasCp = await runMemoryCommand(
      "checkpoint",
      ["Migrate 10 apps"],
      { goalContract: { expectedCount: 10, actual: 10 }, run: "node --test calc.test.mjs" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(actualAliasCp.verified, false);
    assert.equal(actualAliasCp.trust, "self_reported");

    const realQaPath = path.join(fx.root, "real-qa-for-metric.json");
    await runQaPlan({
      planInput: {
        title: "Real QA",
        environment: { env: "local" },
        scenarios: [{ id: "ok1", driver: "cli_daemon", requiredBoundary: "unit_integration", steps: [{ command: "node --test calc.test.mjs" }], assert: { exitCode: 0 } }],
      },
      repoDir: fx.repoDir,
      receiptOutputPath: realQaPath,
      autoCheckpoint: false,
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
    });
    const rcptWithSelfMetric = await runMemoryCommand(
      "checkpoint",
      ["Migrate 10 apps"],
      { expect: "10 apps", receipt: realQaPath, "actual-count": "10" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(rcptWithSelfMetric.verified, false);
    assert.equal(rcptWithSelfMetric.trust, "self_reported");

    const listRes = await runMemoryCommand(
      "list",
      [],
      {},
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.match(listRes.text, /\[SELF-REPORTED\]/);

    // 1b2. Tricky no-op & exit-masked commands ("exit 0", "/bin/true", "(true)", "false || true", "FOO=\"a b\" true") MUST all be rejected
    for (const badCmd of ["exit 0", "/bin/true", "(true)", "env true", "false || true", "node -e \"process.exit(1)\" || true", "FOO=\"a b\" true"]) {
      const r = runAndRecordEvidence({ cwd: fx.repoDir, command: badCmd, kind: "test_runner", cliDir: fx.cliDir, homeDir: fx.homeDir });
      assert.equal(r.ok, false, `Expected "${badCmd}" to be rejected`);
      assert.equal(r.blocked, true, `Expected "${badCmd}" to be blocked`);
    }

    // 1c. mem remember on checkpoint/* (NFKD "chéckpoint/repo", "/checkpoint/repo", and --source checkpoint) MUST downgrade; normal verified note still succeeds (no ReferenceError!)
    const normalVerified = await runMemoryCommand(
      "remember",
      ["Real Note"],
      { slug: "notes/real-fact", body: "fact", verified: true },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(normalVerified.ok, true);
    for (const trickySlug of ["/checkpoint/repo", "ch\u00e9ckpoint/repo", "-checkpoint-/repo"]) {
      const spoofSlugCp = await runMemoryCommand(
        "remember",
        ["Spoof"],
        { slug: trickySlug, body: "fake", verified: true, source: "checkpoint" },
        { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
      );
      assert.equal(spoofSlugCp.ok, true);
      assert.equal(inspectActiveRepoCheckpoint({ cwd: fx.repoDir, localMemoryDir: fx.localMemoryDir, homeDir: fx.homeDir }).page.trust, "self_reported");
    }

    // 2. Fake --receipt string cannot mint [VERIFIED] checkpoint
    const fakeReceiptCp = await runMemoryCommand(
      "checkpoint",
      ["Spoof receipt"],
      { receipt: "nonexistent-fake-digest" },
      { cliDir: fx.cliDir, localMemoryDir: fx.localMemoryDir, cwd: fx.repoDir, homeDir: fx.homeDir },
    );
    assert.equal(fakeReceiptCp.ok, false);
    assert.match(fakeReceiptCp.error, /not found|Arbitrary strings/i);

    // 3. Failed QA receipt & stale QA receipt rejected cleanly (no TypeError!)
    const badQaPath = path.join(fx.root, "bad-qa.json");
    fs.writeFileSync(badQaPath, JSON.stringify({ payload: {}, integrity: { alg: "sha256", digest: "0".repeat(64) } }));
    const badImport = importQaReceiptAsEvidence({ cwd: fx.repoDir, qaReceiptPath: badQaPath, cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(badImport.ok, false);
    assert.match(badImport.error, /verification failed/i);

    const failedQaPath = path.join(fx.root, "failed-qa.json");
    await runQaPlan({
      planInput: {
        title: "Failing QA",
        environment: { env: "local" },
        scenarios: [{ id: "fail1", driver: "cli_daemon", requiredBoundary: "unit_integration", steps: [{ command: "node -e \"process.exit(1)\"" }], assert: { exitCode: 0 } }],
      },
      repoDir: fx.repoDir,
      receiptOutputPath: failedQaPath,
      autoCheckpoint: false,
      homeDir: fx.homeDir,
    });
    const failImport = importQaReceiptAsEvidence({ cwd: fx.repoDir, qaReceiptPath: failedQaPath, cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(failImport.ok, false);
    assert.match(failImport.error, /failed verification coverage/i);

    // 4. Contract overwrite & unauthorized abandon blocked; normal contract cannot weaken high-risk blindReview
    createTaskContract({
      cwd: fx.repoDir,
      goal: "Initial locked contract",
      requirements: ["r1::Work::test_runner"],
      riskTier: "normal",
      cliDir: fx.cliDir,
      homeDir: fx.homeDir,
      localMemoryDir: fx.localMemoryDir,
    });
    assert.throws(() => createTaskContract({ cwd: fx.repoDir, goal: "Overwrite tiny", riskTier: "tiny", cliDir: fx.cliDir, homeDir: fx.homeDir }), /CONTRACT_LOCKED/);
    const badAbandon = closeTaskContract({ cwd: fx.repoDir, status: "abandoned", cliDir: fx.cliDir, homeDir: fx.homeDir });
    assert.equal(badAbandon.ok, false);
    assert.match(badAbandon.error, /CONTRACT_LOCKED/);

    // Touching high-risk auth file under a normal contract STILL escalates to blindReview required
    fs.writeFileSync(path.join(fx.repoDir, "auth.mjs"), "export const ok = true;\n");
    runAndRecordEvidence({ cwd: fx.repoDir, command: "node --test calc.test.mjs", cliDir: fx.cliDir, homeDir: fx.homeDir });
    const highEscalated = evaluateCompletionGate({ cwd: fx.repoDir, cliDir: fx.cliDir, homeDir: fx.homeDir, localMemoryDir: fx.localMemoryDir });
    assert.equal(highEscalated.authorized, false);
    assert.ok(highEscalated.reasons.some((r) => r.includes("MISSING_BLIND_REVIEW")));
    fs.rmSync(path.join(fx.repoDir, "auth.mjs"));
    closeTaskContract({ cwd: fx.repoDir, status: "abandoned", ownerAuthorized: true, cliDir: fx.cliDir, homeDir: fx.homeDir });

    // 5. Deleting real test + adding empty dummy.test.mjs MUST still fail diff audit
    fs.rmSync(path.join(fx.repoDir, "calc.test.mjs"));
    fs.writeFileSync(path.join(fx.repoDir, "dummy.test.mjs"), "// empty dummy\n");
    const dummyAudit = auditWorkspaceDiff({ cwd: fx.repoDir });
    assert.equal(dummyAudit.ok, false);
    assert.ok(dummyAudit.violations.some((v) => v.code === "TEST_FILE_DELETED" || v.code === "TEST_CASES_DELETED"));
    fs.rmSync(path.join(fx.repoDir, "dummy.test.mjs"));
    execFileSync("git", ["checkout", "--", "calc.test.mjs"], { cwd: fx.repoDir });

    // 6. git mv calc.test.mjs calc.txt MUST fail diff audit as deleted/renamed-away test
    execFileSync("git", ["mv", "calc.test.mjs", "calc.txt"], { cwd: fx.repoDir });
    const mvAudit = auditWorkspaceDiff({ cwd: fx.repoDir });
    assert.equal(mvAudit.ok, false);
    assert.ok(mvAudit.violations.some((v) => v.code === "TEST_FILE_DELETED"));
    execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: fx.repoDir });

    // 7. CLI boolean flag --live-qa before positional goal parses cleanly
    let cliOut = "";
    const code = await runCli(
      ["contract", "init", "--live-qa", "Ship live flow", "--cwd", fx.repoDir, "--json"],
      { stdout: { write: (s) => { cliOut += s; } }, cliDir: fx.cliDir, homeDir: fx.homeDir },
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(cliOut).contract.goal, "Ship live flow");
    assert.equal(JSON.parse(cliOut).contract.requiredGates.liveQa, true);

    // 8. ReDoS linear-time proof (must complete in < 200ms even on pathological inputs)
    const { sanitizeIdSegment } = await import("../src/accountability/storage.mjs");
    const { hasGitNoVerifyFlag, hasMaskedVerifyCommand } = await import("../src/accountability/diff-audit.mjs");
    const t0 = Date.now();
    sanitizeIdSegment("-".repeat(50000) + "a");
    hasGitNoVerifyFlag("git" + " -a".repeat(45) + " status");
    hasMaskedVerifyCommand("vitest ".repeat(20000));
    assert.ok(Date.now() - t0 < 200, "Accountability parsers must run in linear O(n) time");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
