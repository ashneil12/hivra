import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadActiveContract } from "./contract.mjs";
import { auditWorkspaceDiff } from "./diff-audit.mjs";
import { listEvidenceForCurrentTree } from "./evidence.mjs";
import { getActiveLedgerRules, recordFailurePattern } from "./failure-ledger.mjs";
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

function reviewsDirForRepo(baseDir, repoSlug) {
  return path.join(baseDir, "reviews", sanitizeIdSegment(repoSlug, "workspace"));
}

export function buildBlindReviewPacket({
  cwd = process.cwd(),
  contractId,
  maxDiffChars = 24_000,
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const contractLoad = loadActiveContract({ cwd, contractId, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey: key });
  const preAudit = auditWorkspaceDiff({ cwd, contract: contractLoad.valid ? contractLoad.contract : null });
  const ledgerRules = getActiveLedgerRules({
    cwd,
    changedFiles: preAudit.stats.changedFiles,
    localMemoryDir,
    homeDir,
    env,
  });
  const diffAudit =
    ledgerRules.length > 0
      ? auditWorkspaceDiff({ cwd, contract: contractLoad.valid ? contractLoad.contract : null, ledgerRules })
      : preAudit;
  const evidence = listEvidenceForCurrentTree({ cwd, accountabilityDir, cliDir, homeDir, env, hmacKey });

  let rawDiff = "";
  if (stamp.isGit) {
    try {
      const args = stamp.headSha === "unborn" ? ["-c", "core.quotePath=false", "diff", "--cached"] : ["-c", "core.quotePath=false", "diff", "HEAD"];
      rawDiff = execFileSync("git", args, {
        cwd: stamp.repoRoot,
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      rawDiff = "";
    }
  }
  const truncated = rawDiff.length > maxDiffChars;
  const diffExcerpt = truncated
    ? `${rawDiff.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} chars]`
    : rawDiff;

  const lines = [
    "# Blind Adversarial Review Packet",
    "",
    "> **Reviewer Protocol:** Worker prose and self-assessments have been intentionally stripped. Your objective is to find concrete reasons why this implementation should be **REJECTED**.",
    "",
    `- **Repo:** ${stamp.repoName} (${stamp.repoSlug})`,
    `- **Git HEAD:** ${stamp.headSha} (dirtyHash=${stamp.dirtyHash})`,
    `- **Changed files (${diffAudit.stats.changedFiles.length}):** ${diffAudit.stats.changedFiles.join(", ") || "none"}`,
    "",
  ];

  if (contractLoad.exists && contractLoad.valid && contractLoad.contract) {
    lines.push("## Stage 1: Immutable Contract Requirements (Spec Fidelity)");
    lines.push(`- **Goal:** ${contractLoad.contract.goal}`);
    for (const req of contractLoad.contract.requirements) {
      lines.push(`- [ ] ${req.id}: ${req.description} (required: ${req.requiredEvidence.join(", ")})`);
    }
    lines.push("");
  }

  lines.push("## Harness-Captured Evidence Receipts (Raw Tool Outputs Only)");
  if (evidence.fresh.length === 0) {
    lines.push("- **NONE:** No fresh passing verification receipt matches the current working tree.");
  } else {
    for (const r of evidence.fresh) {
      lines.push(
        `- [FRESH ${r.kind}] ${r.execution?.command || r.kind} -> exit ${r.execution?.exitCode ?? 0} (id=${r.id})`,
      );
    }
  }
  if (evidence.stale.length > 0) {
    lines.push(`- **STALE receipts (${evidence.stale.length}):** invalidated by subsequent edits.`);
  }
  lines.push("");

  if (diffAudit.violations.length > 0) {
    lines.push("## Automated Diff Audit Violations");
    for (const v of diffAudit.violations) {
      lines.push(`- [${v.code}] ${v.file}${v.line ? `:${v.line}` : ""} — ${v.detail}`);
    }
    lines.push("");
  }

  if (ledgerRules.length > 0) {
    lines.push("## Active Failure Ledger Watchlist (Past Agent Mistakes on These Paths)");
    for (const r of ledgerRules) {
      lines.push(`- **${r.category}** (${r.occurrences}x): ${r.description}`);
    }
    lines.push("");
  }

  lines.push(
    "## Stage 2: Adversarial Rejection Checklist",
    "1. Did the implementation silently simplify scope, leave stubs/placeholders, or hide failures behind fallbacks?",
    "2. Do the tests actually prove behavior at real boundaries, or do they only validate mocks/assumptions?",
    "3. Are there edge cases, auth/tenant/security leaks, race conditions, or unchecked failure paths?",
    "4. Record signed verdict: hivra review record --verdict APPROVE|REJECT --model <model> [--finding P0|P1|P2:file:detail]",
    "",
    "## Exact Git Diff",
    "```diff",
    diffExcerpt || "(no tracked git diff; check untracked files)",
    "```",
  );

  const packetId = generateRecordId("pkt");
  const packetRecord = signRecord(
    {
      schemaVersion: 1,
      packetId,
      repoSlug: stamp.repoSlug,
      workerSummaryExcluded: true,
      buildStamp: { headSha: stamp.headSha, dirtyHash: stamp.dirtyHash },
      createdAt: new Date().toISOString(),
    },
    key,
  );
  const packetPath = path.join(reviewsDirForRepo(baseDir, stamp.repoSlug), "packets", `${packetId}.json`);
  writeFileAtomic(packetPath, `${JSON.stringify(packetRecord, null, 2)}\n`, { mode: 0o600 });

  return {
    packetId,
    workerSummaryExcluded: true,
    buildStamp: { headSha: stamp.headSha, dirtyHash: stamp.dirtyHash },
    contract: contractLoad.valid ? contractLoad.contract : null,
    diffAudit,
    freshEvidenceCount: evidence.fresh.length,
    staleEvidenceCount: evidence.stale.length,
    ledgerRules,
    markdown: lines.join("\n"),
  };
}

export function recordReviewVerdict({
  cwd = process.cwd(),
  verdict = "",
  reviewerModel = "unknown",
  reviewerId = "blind-reviewer",
  packetId = null,
  workerSummaryExcluded = true,
  findings = [],
  requirementsChecked = [],
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const normVerdict = String(verdict || "").trim().toUpperCase();
  if (normVerdict !== "APPROVE" && normVerdict !== "REJECT") {
    throw new Error("Review verdict must be 'APPROVE' or 'REJECT'.");
  }
  if (workerSummaryExcluded !== true) {
    throw new Error("Blind adversarial review requires workerSummaryExcluded=true.");
  }

  const normFindings = (Array.isArray(findings) ? findings : [findings])
    .filter(Boolean)
    .map((f) => {
      if (typeof f === "string") {
        const m = f.trim().match(/^(P[0-3]):(?:([A-Za-z]:[^:]+|[^:]+):)?([\s\S]+)$/i);
        if (m) {
          return {
            severity: m[1].toUpperCase(),
            file: (m[2] || "").trim(),
            detail: (m[3] || "").trim(),
            category: "review_rejection",
          };
        }
        return { severity: "P1", file: "", detail: f.trim(), category: "review_rejection" };
      }
      return {
        severity: /^P[0-3]$/i.test(String(f.severity || "")) ? String(f.severity).toUpperCase() : "P1",
        file: String(f.file || "").trim(),
        detail: String(f.detail || "").trim(),
        category: String(f.category || "review_rejection").trim(),
      };
    })
    .filter((f) => f.detail.length > 0);

  const blockingFindings = normFindings.filter((f) => f.severity === "P0" || f.severity === "P1");
  if (normVerdict === "APPROVE" && blockingFindings.length > 0) {
    throw new Error(
      `Cannot record APPROVE verdict while ${blockingFindings.length} blocking P0/P1 finding(s) remain open. Record REJECT or resolve them first.`,
    );
  }

  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const id = generateRecordId("rev");

  let attestedPacketId = packetId ? sanitizeIdSegment(packetId, "") : null;
  const packetsDir = path.join(reviewsDirForRepo(baseDir, stamp.repoSlug), "packets");
  if (attestedPacketId) {
    const pFile = path.join(packetsDir, `${attestedPacketId}.json`);
    if (!fs.existsSync(pFile)) {
      throw new Error(`Blind review packet "${attestedPacketId}" not found. Generate a fresh packet with hivra review packet.`);
    }
    const pRec = JSON.parse(fs.readFileSync(pFile, "utf8"));
    if (!verifySignedRecord(pRec, key).valid || !stampsMatch(pRec.buildStamp, stamp)) {
      throw new Error(`Blind review packet "${attestedPacketId}" is tampered or stale for the current working tree.`);
    }
  } else if (fs.existsSync(packetsDir)) {
    // Auto-bind to latest fresh signed blind packet for this tree if one exists
    const pFiles = fs.readdirSync(packetsDir).filter((f) => f.endsWith(".json")).sort().reverse();
    for (const pf of pFiles) {
      try {
        const pRec = JSON.parse(fs.readFileSync(path.join(packetsDir, pf), "utf8"));
        if (verifySignedRecord(pRec, key).valid && stampsMatch(pRec.buildStamp, stamp)) {
          attestedPacketId = pRec.packetId;
          break;
        }
      } catch {
        // ignore malformed packet
      }
    }
  }
  if (normVerdict === "APPROVE" && !attestedPacketId) {
    throw new Error(
      "Cannot record APPROVE without a fresh signed blind review packet for the current workspace state. Generate one first with hivra review packet.",
    );
  }

  const payload = {
    schemaVersion: 1,
    id,
    repoSlug: stamp.repoSlug,
    verdict: normVerdict,
    reviewerModel: String(reviewerModel || "unknown").trim(),
    reviewerId: String(reviewerId || "blind-reviewer").trim(),
    packetId: attestedPacketId,
    workerSummaryExcluded: true,
    buildStamp: {
      headSha: stamp.headSha,
      dirty: stamp.dirty,
      dirtyHash: stamp.dirtyHash,
    },
    requirementsChecked: Array.isArray(requirementsChecked) ? requirementsChecked : [],
    findings: normFindings,
    recordedAt: new Date().toISOString(),
  };

  const signed = signRecord(payload, key);
  const reviewPath = path.join(reviewsDirForRepo(baseDir, stamp.repoSlug), `${id}.json`);
  writeFileAtomic(reviewPath, `${JSON.stringify(signed, null, 2)}\n`, { mode: 0o600 });

  if (normVerdict === "REJECT" && blockingFindings.length > 0) {
    for (const bf of blockingFindings.slice(0, 5)) {
      recordFailurePattern({
        cwd,
        category: bf.category || "review_rejection",
        description: bf.detail,
        pathGlobs: bf.file ? [bf.file] : ["**"],
        localMemoryDir,
        homeDir,
        env,
      });
    }
  }

  return { review: signed, reviewPath };
}

export function getFreshReviewVerdicts({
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
  const dir = reviewsDirForRepo(baseDir, stamp.repoSlug);
  const out = {
    stamp,
    approved: [],
    rejected: [],
    staleCount: 0,
    tampered: [],
    distinctModels: [],
  };
  if (!fs.existsSync(dir)) return out;

  const modelSet = new Set();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      const check = verifySignedRecord(rec, key);
      if (!check.valid) {
        out.tampered.push({ file, reason: check.reason });
        continue;
      }
      if (!stampsMatch(rec.buildStamp, stamp)) {
        out.staleCount += 1;
        continue;
      }
      if (rec.verdict === "APPROVE") {
        out.approved.push(rec);
        if (rec.reviewerModel) modelSet.add(rec.reviewerModel);
      } else if (rec.verdict === "REJECT") {
        out.rejected.push(rec);
      }
    } catch {
      out.tampered.push({ file, reason: "malformed_json" });
    }
  }
  out.distinctModels = Array.from(modelSet);
  return out;
}
