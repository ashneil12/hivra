import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { compareValues } from "../goal-contract.mjs";
import { targetBoundarySatisfies } from "./plan.mjs";

function stableStringify(value) {
  if (value && typeof value === "object" && typeof value.toJSON === "function") {
    return stableStringify(value.toJSON());
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined || typeof v === "function" || typeof v === "symbol" ? "null" : stableStringify(v))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== "function" && typeof value[k] !== "symbol")
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function captureBuildStamp(repoDir = process.cwd(), { execFileSyncImpl = execFileSync } = {}) {
  const resolved = path.resolve(repoDir);
  const opts = { cwd: resolved, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] };
  let headSha = "non-git";
  let treeHash = "non-git";
  try {
    headSha = String(execFileSyncImpl("git", ["rev-parse", "HEAD"], opts) || "").trim() || "non-git";
  } catch {
    return { headSha: "non-git", treeHash: "non-git", dirty: false, dirtyHash: null };
  }
  try {
    treeHash = String(execFileSyncImpl("git", ["rev-parse", "HEAD^{tree}"], opts) || "").trim() || "non-git";
  } catch {
    treeHash = "non-git";
  }
  let dirty = false;
  let dirtyHash = null;
  try {
    const porcelain = String(execFileSyncImpl("git", ["status", "--porcelain=v1"], opts) || "");
    const dirtyLines = porcelain
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    dirty = dirtyLines.length > 0;
    dirtyHash = dirty
      ? createHash("sha256").update(dirtyLines.join("\n"), "utf8").digest("hex").slice(0, 16)
      : null;
  } catch {
    // Preserve captured headSha and treeHash if git status fails or times out.
  }
  return { headSha, treeHash, dirty, dirtyHash };
}

export function computeReceiptIntegrity(payload, hmacKey) {
  const canonical = stableStringify(payload);
  if (typeof hmacKey === "string" && hmacKey.length > 0) {
    return {
      alg: "hmac-sha256",
      digest: createHmac("sha256", hmacKey).update(canonical, "utf8").digest("hex"),
    };
  }
  return {
    alg: "sha256",
    digest: createHash("sha256").update(canonical, "utf8").digest("hex"),
  };
}

export function evaluateQaReceiptCoverage(payload) {
  const rawScenarios = Array.isArray(payload?.scenarios) ? payload.scenarios : [];
  let passed = 0;
  let failed = 0;
  let blockedEnv = 0;
  let requiredFailed = 0;
  let requiredBlockedEnv = 0;
  let boundaryViolations = 0;
  let malformedScenario = false;

  for (const s of rawScenarios) {
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      malformedScenario = true;
      failed += 1;
      requiredFailed += 1;
      continue;
    }
    const boundaryOk = targetBoundarySatisfies(s.executedAgainst, s.requiredBoundary);
    if (!boundaryOk) boundaryViolations += 1;
    if (s.status === "pass" && boundaryOk) {
      passed += 1;
    } else if (s.status === "blocked_env") {
      blockedEnv += 1;
      if (s.required !== false) requiredBlockedEnv += 1;
    } else {
      failed += 1;
      if (s.required !== false) requiredFailed += 1;
    }
  }

  const parityPassed = payload?.targetParity ? payload.targetParity.passed === true : true;
  const hygienePassed = payload?.hygiene ? payload.hygiene.passed === true : true;
  const gc = payload?.goalContract && typeof payload.goalContract === "object" ? payload.goalContract : null;
  let goalContractPassed = true;
  if (gc) {
    if (gc.checked === false) {
      if (
        gc.passed === false ||
        gc.status === "RED" ||
        gc.verdict === "INCOMPLETE" ||
        (Array.isArray(gc.failures) && gc.failures.length > 0)
      ) {
        goalContractPassed = false;
      }
    } else {
      goalContractPassed =
        gc.passed === true &&
        gc.status === "GREEN" &&
        gc.verdict === "VERIFIED" &&
        (!Array.isArray(gc.failures) || gc.failures.length === 0) &&
        (!Array.isArray(gc.assertions) ||
          gc.assertions.every(
            (a) =>
              a &&
              a.passed === true &&
              !(a.kind === "command" && typeof a.exitCode === "number" && a.exitCode !== 0),
          ));

      if (goalContractPassed && gc.expectedCount !== null && gc.expectedCount !== undefined) {
        const expOk = typeof gc.expectedCount === "number" && Number.isFinite(gc.expectedCount);
        const achOk = typeof gc.achievedCount === "number" && Number.isFinite(gc.achievedCount);
        const op = typeof gc.countOperator === "string" && gc.countOperator.trim() ? gc.countOperator.trim() : ">=";
        if (!expOk || !achOk || !compareValues(gc.achievedCount, op, String(gc.expectedCount))) {
          goalContractPassed = false;
        }
      }

      if (goalContractPassed && gc.expectedState !== null && gc.expectedState !== undefined) {
        const stateOp = typeof gc.stateOperator === "string" && gc.stateOperator.trim() ? gc.stateOperator.trim() : "==";
        if (typeof gc.actualState !== "string" || !gc.actualState || !compareValues(gc.actualState, stateOp, String(gc.expectedState))) {
          goalContractPassed = false;
        }
      }
    }
  }
  const overallPassed =
    !malformedScenario &&
    rawScenarios.length > 0 &&
    passed > 0 &&
    requiredFailed === 0 &&
    requiredBlockedEnv === 0 &&
    boundaryViolations === 0 &&
    parityPassed &&
    hygienePassed &&
    goalContractPassed;

  return {
    passed: overallPassed,
    malformedScenario,
    parityPassed,
    hygienePassed,
    goalContractPassed,
    boundaryViolations,
    summary: {
      total: rawScenarios.length,
      passed,
      failed,
      blockedEnv,
      requiredFailed,
      requiredBlockedEnv,
    },
  };
}

export function buildQaReceipt({
  runId,
  plan,
  planSha256,
  build,
  targetParity,
  hygiene,
  goalContract,
  scenarios,
  totalDurationMs,
  hmacKey,
}) {
  const provisional = {
    version: 1,
    runId,
    planTitle: plan.title,
    planSha256,
    timestamp: new Date().toISOString(),
    totalDurationMs: Math.max(0, Math.round(Number(totalDurationMs) || 0)),
    build,
    targetParity,
    hygiene,
    ...(goalContract?.checked ? { goalContract } : {}),
    scenarios,
  };
  const coverage = evaluateQaReceiptCoverage(provisional);
  const verdict = coverage.passed
    ? "PASS"
    : goalContract?.checked && !coverage.goalContractPassed
      ? "RED / INCOMPLETE"
      : "FAIL";
  const payload = {
    ...provisional,
    passed: coverage.passed,
    verdict,
    summary: coverage.summary,
  };
  const integrity = computeReceiptIntegrity(payload, hmacKey);
  return { payload, integrity, coverage };
}

function summaryMatches(actual, expected) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  for (const key of ["total", "passed", "failed", "blockedEnv", "requiredFailed", "requiredBlockedEnv"]) {
    if (actual[key] !== expected[key]) return false;
  }
  return true;
}

export function verifyQaReceipt(receipt, { hmacKey } = {}) {
  if (!receipt || typeof receipt !== "object" || !receipt.payload || typeof receipt.payload !== "object" || !receipt.integrity) {
    return { valid: false, reason: "Malformed receipt: missing payload or integrity block." };
  }
  const { alg, digest } = receipt.integrity;
  if (alg !== "sha256" && alg !== "hmac-sha256") {
    return { valid: false, reason: `Unsupported integrity algorithm "${alg}".` };
  }
  const hasHmacKey = typeof hmacKey === "string" && hmacKey.length > 0;
  if (hasHmacKey && alg !== "hmac-sha256") {
    return { valid: false, reason: `Receipt algorithm "${alg}" cannot satisfy required HMAC-SHA256 verification.` };
  }
  if (alg === "hmac-sha256" && !hasHmacKey) {
    return { valid: false, reason: "HMAC-signed receipt requires hmacKey for verification." };
  }
  if (typeof digest !== "string" || !digest) {
    return { valid: false, reason: "Malformed receipt: integrity digest must be a non-empty string." };
  }
  const expected = computeReceiptIntegrity(receipt.payload, alg === "hmac-sha256" ? hmacKey : undefined);
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(expected.digest, "utf8");
  const digestMatch = a.length === b.length && timingSafeEqual(a, b);
  if (!digestMatch) {
    return { valid: false, reason: "Integrity digest mismatch: receipt payload was modified." };
  }
  const coverage = evaluateQaReceiptCoverage(receipt.payload);
  if (coverage.malformedScenario) {
    return { valid: false, reason: "Malformed receipt: scenario list contains invalid entries." };
  }
  if (typeof receipt.payload.passed !== "boolean" || receipt.payload.passed !== coverage.passed) {
    return { valid: false, reason: "Receipt payload verdict contradicts evaluated scenario/coverage results." };
  }
  if (!receipt.payload.summary || !summaryMatches(receipt.payload.summary, coverage.summary)) {
    return { valid: false, reason: "Receipt payload summary is missing or contradicts evaluated scenario counts." };
  }
  if (receipt.payload.verdict !== undefined) {
    const v = String(receipt.payload.verdict);
    if (!coverage.passed && !["FAIL", "RED / INCOMPLETE", "RED", "INCOMPLETE", "BLOCKED", "BLOCKED_ENV"].includes(v)) {
      return { valid: false, reason: "Receipt payload verdict contradicts evaluated goal-contract/coverage results." };
    }
    if (coverage.passed && v !== "PASS") {
      return { valid: false, reason: "Receipt payload verdict contradicts passing coverage results." };
    }
  }
  return {
    valid: true,
    alg,
    digest,
    passed: coverage.passed,
    verdict: receipt.payload.verdict || (coverage.passed ? "PASS" : coverage.goalContractPassed ? "FAIL" : "RED / INCOMPLETE"),
    goalContract: receipt.payload.goalContract || null,
    runId: receipt.payload.runId || null,
    planTitle: receipt.payload.planTitle || null,
    timestamp: receipt.payload.timestamp || null,
    build: receipt.payload.build || null,
    coverage,
  };
}

export function writeQaReceiptFile(filePath, receipt) {
  const resolved = path.resolve(filePath);
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Refusing to write QA receipt to non-regular or symlinked path: ${resolved}`);
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const tmp = `${resolved}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    fs.renameSync(tmp, resolved);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return resolved;
}
