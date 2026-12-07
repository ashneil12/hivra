import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { targetBoundarySatisfies } from "./plan.mjs";

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function captureBuildStamp(repoDir = process.cwd()) {
  try {
    const resolved = path.resolve(repoDir);
    const opts = { cwd: resolved, encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] };
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], opts).trim();
    const treeHash = execFileSync("git", ["rev-parse", "HEAD^{tree}"], opts).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain=v1"], opts);
    const dirtyLines = porcelain
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    const dirty = dirtyLines.length > 0;
    const dirtyHash = dirty
      ? createHash("sha256").update(dirtyLines.join("\n"), "utf8").digest("hex").slice(0, 16)
      : null;
    return { headSha, treeHash, dirty, dirtyHash };
  } catch {
    return { headSha: "non-git", treeHash: "non-git", dirty: false, dirtyHash: null };
  }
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
  const scenarios = Array.isArray(payload?.scenarios) ? payload.scenarios : [];
  let passed = 0;
  let failed = 0;
  let blockedEnv = 0;
  let requiredFailed = 0;
  let requiredBlockedEnv = 0;
  let boundaryViolations = 0;

  for (const s of scenarios) {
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

  const parityPassed = payload?.targetParity ? Boolean(payload.targetParity.passed) : true;
  const hygienePassed = payload?.hygiene ? Boolean(payload.hygiene.passed) : true;
  const overallPassed =
    scenarios.length > 0 &&
    requiredFailed === 0 &&
    requiredBlockedEnv === 0 &&
    boundaryViolations === 0 &&
    parityPassed &&
    hygienePassed;

  return {
    passed: overallPassed,
    parityPassed,
    hygienePassed,
    boundaryViolations,
    summary: {
      total: scenarios.length,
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
    scenarios,
  };
  const coverage = evaluateQaReceiptCoverage(provisional);
  const payload = {
    ...provisional,
    passed: coverage.passed,
    summary: coverage.summary,
  };
  const integrity = computeReceiptIntegrity(payload, hmacKey);
  return { payload, integrity, coverage };
}

export function verifyQaReceipt(receipt, { hmacKey } = {}) {
  if (!receipt || typeof receipt !== "object" || !receipt.payload || !receipt.integrity) {
    return { valid: false, reason: "Malformed receipt: missing payload or integrity block." };
  }
  const { alg, digest } = receipt.integrity;
  if (alg !== "sha256" && alg !== "hmac-sha256") {
    return { valid: false, reason: `Unsupported integrity algorithm "${alg}".` };
  }
  if (alg === "hmac-sha256" && !hmacKey) {
    return { valid: false, reason: "HMAC-signed receipt requires hmacKey for verification." };
  }
  const expected = computeReceiptIntegrity(receipt.payload, alg === "hmac-sha256" ? hmacKey : undefined);
  const a = Buffer.from(String(digest || ""), "utf8");
  const b = Buffer.from(expected.digest, "utf8");
  const digestMatch = a.length === b.length && timingSafeEqual(a, b);
  if (!digestMatch) {
    return { valid: false, reason: "Integrity digest mismatch: receipt payload was modified." };
  }
  const coverage = evaluateQaReceiptCoverage(receipt.payload);
  return {
    valid: true,
    alg,
    digest,
    passed: coverage.passed && Boolean(receipt.payload.passed),
    coverage,
  };
}

export function writeQaReceiptFile(filePath, receipt) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  fs.writeFileSync(resolved, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return resolved;
}
