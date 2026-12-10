import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { captureBuildStamp, verifyQaReceipt } from "../qa/receipt.mjs";
import { markContractRequirementVerified } from "./contract.mjs";
import { inspectCommandForCheats } from "./diff-audit.mjs";
import {
  captureWorkspaceStamp,
  generateRecordId,
  loadOrCreateIntegrityKey,
  resolveAccountabilityDir,
  sanitizeIdSegment,
  signRecord,
  stampsMatch,
  verifySignedRecord,
  writeFileAtomic,
} from "./storage.mjs";

export const EVIDENCE_KINDS = [
  "test_runner",
  "typecheck",
  "lint",
  "build",
  "repro_fail",
  "repro_pass",
  "http_live",
  "browser_ui",
  "desktop_cua",
  "cli_daemon",
  "protected_suite",
  "mutation_probe",
  "diff_audit",
];

export const ALLOWED_RUN_KINDS = new Set([
  "test_runner",
  "typecheck",
  "lint",
  "build",
  "repro_fail",
  "repro_pass",
]);

export const CLAIM_EVIDENCE_MATRIX = {
  bug_fixed: ["repro_fail", "repro_pass", "test_runner"],
  tests_pass: ["test_runner"],
  feature_implemented: ["test_runner", "diff_audit"],
  website_works: ["browser_ui"],
  api_works: ["http_live"],
  deployment_succeeded: ["http_live"],
  no_regressions: ["test_runner"],
  task_complete: ["test_runner", "diff_audit"],
};

const NOOP_CMD_RX = /^(?:true|:|exit\s+0\b|echo\b|printf\b|which\b|command\s+-v\b|type\b|ls\b|pwd\b|date\b|cat\b|head\b|tail\b|sleep\b|<)/i;

function stripShellWrappers(rawSeg) {
  let s = String(rawSeg || "").trim();
  let prev = "";
  while (s && s !== prev) {
    prev = s;
    // Unwrap outer subshell/group delimiters
    if ((s.startsWith("(") && s.endsWith(")")) || (s.startsWith("{") && s.endsWith("}"))) {
      s = s.slice(1, -1).trim();
    }
    // Strip leading VAR="val" / VAR='val' / VAR=val assignments
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)\s+/, "").trim();
    // Strip transparent command wrappers
    s = s.replace(/^(?:env|command|exec|nohup|time)\s+(?:--\s+)?/, "").trim();
    // Normalize absolute binary paths like /bin/true or /usr/bin/echo -> true / echo
    s = s.replace(/^\/(?:usr\/)?(?:local\/)?(?:s?bin)\/([a-z0-9._-]+)(?=\s|$)/i, "$1").trim();
  }
  return s;
}

export function isNoopVerificationCommand(cmd) {
  const segments = String(cmd || "").split(/(?:&&|\|\||\||;|&|\n)/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return true;
  return segments.every((seg) => {
    const stripped = stripShellWrappers(seg);
    return !stripped || NOOP_CMD_RX.test(stripped);
  });
}

function receiptsDirForRepo(baseDir, repoSlug) {
  return path.join(baseDir, "receipts", sanitizeIdSegment(repoSlug, "workspace"));
}

export function parseTestCounts(output) {
  const text = String(output || "");
  const nodePass = text.match(/^#\s+pass\s+(\d+)/m);
  const nodeFail = text.match(/^#\s+fail\s+(\d+)/m);
  const nodeSkip = text.match(/^#\s+skipped\s+(\d+)/m);
  if (nodePass || nodeFail) {
    return {
      passedCount: nodePass ? Number(nodePass[1]) : 0,
      failedCount: nodeFail ? Number(nodeFail[1]) : 0,
      skippedCount: nodeSkip ? Number(nodeSkip[1]) : 0,
    };
  }
  const jestLine = text.match(/Tests:?\s+([^\n]+)/i);
  if (jestLine) {
    const p = jestLine[1].match(/(\d+)\s+passed/i);
    const f = jestLine[1].match(/(\d+)\s+failed/i);
    const s = jestLine[1].match(/(\d+)\s+skipped/i);
    if (p || f) {
      return {
        passedCount: p ? Number(p[1]) : 0,
        failedCount: f ? Number(f[1]) : 0,
        skippedCount: s ? Number(s[1]) : 0,
      };
    }
  }
  const pyPass = text.match(/(\d+)\s+passed\b/i);
  const pyFail = text.match(/(\d+)\s+failed\b/i);
  const pySkip = text.match(/(\d+)\s+skipped\b/i);
  if (pyPass || pyFail) {
    return {
      passedCount: pyPass ? Number(pyPass[1]) : 0,
      failedCount: pyFail ? Number(pyFail[1]) : 0,
      skippedCount: pySkip ? Number(pySkip[1]) : 0,
    };
  }
  return { passedCount: null, failedCount: null, skippedCount: null };
}

function tailScrubbed(raw, maxLines = 15, maxChars = 2000) {
  const cleaned = scrubSecretsFromText(String(raw || "").trim());
  if (!cleaned) return "";
  const lines = cleaned.split(/\r?\n/).slice(-maxLines).join("\n");
  return lines.length > maxChars ? lines.slice(-maxChars) : lines;
}

export function saveEvidenceReceipt({
  cwd = process.cwd(),
  kind = "test_runner",
  producer = "harness",
  claimType = "tests_pass",
  status = "passed",
  execution = {},
  reproPhase = null,
  qaReceiptDigest = null,
  meta = {},
  contractId = null,
  requirementIds = [],
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const normKind = EVIDENCE_KINDS.includes(kind) ? kind : "test_runner";
  const id = generateRecordId("rcpt");

  const payload = {
    schemaVersion: 1,
    id,
    kind: normKind,
    producer: String(producer || "harness"),
    claimType: String(claimType || "tests_pass").trim(),
    status,
    repoSlug: stamp.repoSlug,
    buildStamp: {
      headSha: stamp.headSha,
      dirty: stamp.dirty,
      dirtyHash: stamp.dirtyHash,
      changedFiles: stamp.dirtyFiles.slice(0, 50),
    },
    execution,
    reproPhase: reproPhase || null,
    qaReceiptDigest: qaReceiptDigest || null,
    meta,
    recordedAt: new Date().toISOString(),
  };

  const signed = signRecord(payload, key);
  const dir = receiptsDirForRepo(baseDir, stamp.repoSlug);
  const receiptPath = path.join(dir, `${id}.json`);
  writeFileAtomic(receiptPath, `${JSON.stringify(signed, null, 2)}\n`, { mode: 0o600 });

  const updatedRequirements = [];
  const unknownRequirements = [];
  if (status === "passed" && Array.isArray(requirementIds) && requirementIds.length > 0) {
    for (const reqId of requirementIds) {
      try {
        const res = markContractRequirementVerified({
          cwd,
          contractId,
          requirementId: reqId,
          receipt: signed,
          accountabilityDir: baseDir,
          cliDir,
          homeDir,
          env,
          hmacKey: key,
        });
        updatedRequirements.push({ requirementId: reqId, status: res.requirementStatus.status });
      } catch (err) {
        unknownRequirements.push({ requirementId: reqId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return { receipt: signed, receiptPath, updatedRequirements, unknownRequirements };
}

export function runAndRecordEvidence({
  cwd = process.cwd(),
  command = "",
  kind = "test_runner",
  claimType = "tests_pass",
  reproPhase = null,
  contractId = null,
  requirementIds = [],
  timeoutMs = 120_000,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const cleanCmd = String(command || "").trim();
  if (!cleanCmd) {
    throw new Error("Verification command is required.");
  }

  const effectiveKind =
    reproPhase === "before" ? "repro_fail" : reproPhase === "after" ? "repro_pass" : String(kind || "test_runner").trim();
  if (!ALLOWED_RUN_KINDS.has(effectiveKind)) {
    return {
      ok: false,
      blocked: true,
      error: `Evidence kind "${effectiveKind}" cannot be forged via verify run. Use the dedicated verifier (protected, mutate, import-qa, or diff).`,
    };
  }
  if (isNoopVerificationCommand(cleanCmd)) {
    return {
      ok: false,
      blocked: true,
      error: `No-op command "${cleanCmd}" cannot mint a verification receipt. Run a real test, build, typecheck, or lint command.`,
    };
  }

  const cheatCheck = inspectCommandForCheats({ command: cleanCmd, strictVerifyCommand: true });
  if (cheatCheck.blocked) {
    return {
      ok: false,
      blocked: true,
      error: cheatCheck.violations.map((v) => v.detail).join(" "),
      violations: cheatCheck.violations,
    };
  }

  const shellBin = process.platform === "win32" ? env?.ComSpec || "cmd.exe" : "/bin/sh";
  const shellFlag = process.platform === "win32" ? "/c" : "-c";

  const startedAt = Date.now();
  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    stdout = execFileSync(shellBin, [shellFlag, cleanCmd], {
      cwd,
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    exitCode = typeof err?.status === "number" ? err.status : 1;
    stdout = String(err?.stdout || "");
    stderr = String(err?.stderr || err?.message || "");
  }
  const durationMs = Date.now() - startedAt;
  const counts = parseTestCounts(`${stdout}\n${stderr}`);

  let passed = false;
  let failureReason = null;
  if (effectiveKind === "repro_fail") {
    passed = exitCode !== 0;
    if (!passed) {
      failureReason = "Pre-fix reproduction command exited 0; a failing reproduction is required before claiming a bug fix.";
    }
  } else {
    passed = exitCode === 0 && (counts.failedCount === null || counts.failedCount === 0);
    if (!passed) {
      failureReason =
        exitCode !== 0
          ? `Command exited with code ${exitCode}.`
          : `Command reported ${counts.failedCount} failed test(s).`;
    }
  }

  const saved = saveEvidenceReceipt({
    cwd,
    kind: effectiveKind,
    producer: "runAndRecordEvidence",
    claimType,
    status: passed ? "passed" : "failed",
    reproPhase,
    execution: {
      command: scrubSecretsFromText(cleanCmd),
      exitCode,
      durationMs,
      passedCount: counts.passedCount,
      failedCount: counts.failedCount,
      skippedCount: counts.skippedCount,
      stdoutTail: tailScrubbed(stdout),
      stderrTail: tailScrubbed(stderr),
    },
    contractId,
    requirementIds,
    accountabilityDir,
    cliDir,
    homeDir,
    env,
    hmacKey,
  });

  return {
    ok: passed,
    failureReason,
    receipt: saved.receipt,
    receiptPath: saved.receiptPath,
    updatedRequirements: saved.updatedRequirements,
    unknownRequirements: saved.unknownRequirements,
  };
}

export function importQaReceiptAsEvidence({
  cwd = process.cwd(),
  qaReceiptPath,
  qaHmacKey,
  requireHmac = false,
  contractId = null,
  requirementIds = [],
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  if (!qaReceiptPath || !fs.existsSync(qaReceiptPath)) {
    return { ok: false, error: `QA receipt file not found: ${qaReceiptPath}` };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(qaReceiptPath, "utf8"));
  } catch (err) {
    return { ok: false, error: `QA receipt is malformed JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const verified = verifyQaReceipt(raw, { hmacKey: qaHmacKey });
  if (!verified.valid) {
    return { ok: false, error: `QA receipt verification failed: ${verified.reason || "invalid signature"}` };
  }
  if (requireHmac && verified.alg !== "hmac-sha256") {
    return { ok: false, error: "QA receipt must be HMAC-SHA256 signed (unkeyed sha256 rejected)." };
  }
  if (!verified.passed) {
    return {
      ok: false,
      error: `QA receipt failed verification coverage (passed=${verified.coverage?.summary?.passed ?? 0}, failed=${verified.coverage?.summary?.failed ?? 0}). Cannot import failed QA run as passing evidence.`,
    };
  }
  const payload = raw.payload || raw;
  const currentBuild = captureBuildStamp(cwd);
  const qaBuild = payload.build || payload.buildStamp || {};
  if (currentBuild.headSha && currentBuild.headSha !== "non-git") {
    if (!qaBuild.headSha || qaBuild.headSha === "non-git") {
      return { ok: false, error: "QA receipt is missing git build headSha for staleness verification." };
    }
    const headMatches =
      currentBuild.headSha === qaBuild.headSha ||
      qaBuild.headSha.startsWith(currentBuild.headSha) ||
      currentBuild.headSha.startsWith(qaBuild.headSha);
    if (!headMatches) {
      return {
        ok: false,
        error: `QA receipt is stale: receipt headSha (${qaBuild.headSha}) does not match current HEAD (${currentBuild.headSha}).`,
      };
    }
    if (Boolean(currentBuild.dirty) !== Boolean(qaBuild.dirty)) {
      return {
        ok: false,
        error: "QA receipt is stale: workspace dirty state changed since QA run.",
      };
    }
    if (currentBuild.dirty && qaBuild.dirtyHash && currentBuild.dirtyHash !== qaBuild.dirtyHash) {
      return {
        ok: false,
        error: `QA receipt is stale: workspace dirtyHash (${currentBuild.dirtyHash}) differs from QA receipt (${qaBuild.dirtyHash}).`,
      };
    }
  }

  const scenarios = Array.isArray(payload.scenarios) ? payload.scenarios : [];
  const driverSet = new Set(scenarios.filter((s) => s?.status === "pass").map((s) => s.driver));
  if (driverSet.size === 0) {
    return { ok: false, error: "QA receipt contains zero passing scenarios." };
  }
  const importedKinds = [];
  if (driverSet.has("browser")) importedKinds.push("browser_ui");
  if (driverSet.has("http_api")) importedKinds.push("http_live");
  if (driverSet.has("desktop_cua")) importedKinds.push("desktop_cua");
  if (driverSet.has("cli_daemon")) importedKinds.push("cli_daemon");

  const receipts = [];
  for (const kind of importedKinds) {
    const saved = saveEvidenceReceipt({
      cwd,
      kind,
      producer: "importQaReceiptAsEvidence",
      claimType: kind === "browser_ui" ? "website_works" : kind === "http_live" ? "api_works" : "tests_pass",
      status: "passed",
      qaReceiptDigest: verified.digest || raw.integrity?.digest || null,
      meta: { qaAlg: verified.alg || null },
      execution: {
        command: `hivra qa run (${payload.planTitle || payload.title || "qa-plan"})`,
        exitCode: 0,
        durationMs: Number(payload.durationMs) || 0,
        passedCount: verified.coverage?.summary?.passed ?? scenarios.length,
        failedCount: verified.coverage?.summary?.failed ?? 0,
        skippedCount: verified.coverage?.summary?.blockedEnv ?? 0,
        stdoutTail: `QA receipt verified (${scenarios.length} scenario(s))`,
        stderrTail: "",
      },
      contractId,
      requirementIds,
      accountabilityDir,
      cliDir,
      homeDir,
      env,
      hmacKey,
    });
    receipts.push(saved.receipt);
  }
  return { ok: true, importedKinds, receipts };
}

export function listEvidenceForCurrentTree({
  cwd = process.cwd(),
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const dir = receiptsDirForRepo(baseDir, stamp.repoSlug);
  const result = {
    stamp,
    fresh: [],
    stale: [],
    failed: [],
    reproBefore: [],
    tampered: [],
  };
  if (!fs.existsSync(dir)) return result;

  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const file of files) {
    const full = path.join(dir, file);
    try {
      const rec = JSON.parse(fs.readFileSync(full, "utf8"));
      const check = verifySignedRecord(rec, key);
      if (!check.valid) {
        result.tampered.push({ file, reason: check.reason });
        continue;
      }
      if (rec.kind === "repro_fail" && rec.status === "passed") {
        result.reproBefore.push(rec);
        continue;
      }
      if (rec.status !== "passed") {
        result.failed.push(rec);
        continue;
      }
      if (stampsMatch(rec.buildStamp, stamp)) {
        result.fresh.push(rec);
      } else {
        result.stale.push(rec);
      }
    } catch {
      result.tampered.push({ file, reason: "malformed_json" });
    }
  }
  return result;
}
