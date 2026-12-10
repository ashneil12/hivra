import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { rememberLocalMemory, resolveLocalMemoryDir } from "../local-memory.mjs";
import { captureWorkspaceStamp, matchesAnyGlob, sanitizeIdSegment, sha256Hex, writeFileAtomic } from "./storage.mjs";

export const FAILURE_CATEGORIES = [
  "mock_boundary",
  "scope_shrink",
  "test_weakening",
  "unverified_claim",
  "symptom_patch",
  "stub_placeholder",
  "theater_tests",
  "protected_tamper",
  "review_rejection",
  "other",
];

function ledgerFilePath(memDir) {
  return path.join(memDir, "accountability", "ledger.json");
}

function loadRawLedger(memDir) {
  const file = ledgerFilePath(memDir);
  if (!fs.existsSync(file)) return { schemaVersion: 1, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    // Rebuild cleanly if corrupt.
  }
  return { schemaVersion: 1, entries: [] };
}

function syncLedgerToLocalMemory(entries, { localMemoryDir, homeDir, env }) {
  const active = entries.filter((e) => e.enforcedRule?.active);
  const lines = [
    "# Accountability Failure Ledger",
    "",
    "Recurring agent failure patterns recorded across sessions. Patterns occurring at or above threshold auto-escalate into mandatory verification gates.",
    "",
  ];
  if (active.length > 0) {
    lines.push("## Active Enforced Rules");
    for (const e of active.slice(0, 25)) {
      const globs = e.pathGlobs?.length ? e.pathGlobs.join(", ") : "**";
      const req = e.enforcedRule.requiresEvidence ? `require evidence: \`${e.enforcedRule.requiresEvidence}\`` : "";
      const ban = e.enforcedRule.diffBanPattern ? `ban diff pattern: \`${e.enforcedRule.diffBanPattern}\`` : "";
      const enforcement = [req, ban].filter(Boolean).join("; ") || "elevated review";
      lines.push(`- [${e.repoSlug}] **${e.category}** (${e.occurrences}x on \`${globs}\`): ${e.description} -> ${enforcement}`);
    }
    lines.push("");
  }
  const tracked = entries.filter((e) => !e.enforcedRule?.active);
  if (tracked.length > 0) {
    lines.push("## Tracked Patterns (Watchlist)");
    for (const e of tracked.slice(0, 25)) {
      lines.push(`- [${e.repoSlug}] **${e.category}** (${e.occurrences}x): ${e.description}`);
    }
  }
  try {
    rememberLocalMemory({
      title: "Accountability Failure Ledger",
      slug: "accountability/failure-ledger",
      content: lines.join("\n"),
      mode: "replace",
      pinned: active.length > 0,
      source: "accountability",
      trust: "verified",
      tags: ["accountability", "failure-ledger", ...Array.from(new Set(entries.map((e) => e.repoSlug))).slice(0, 10)],
      localMemoryDir,
      homeDir,
      env,
    });
  } catch {
    // Never fail ledger recording if markdown mirror write fails.
  }
}

export function recordFailurePattern({
  cwd = process.cwd(),
  repoSlug: explicitRepoSlug,
  category = "other",
  description = "",
  pathGlobs = ["**"],
  requiresEvidence = null,
  diffBanPattern = null,
  autoEscalateAt = 2,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const memDir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const stamp = explicitRepoSlug ? { repoSlug: sanitizeIdSegment(explicitRepoSlug, "workspace") } : captureWorkspaceStamp(cwd);
  const repoSlug = stamp.repoSlug;
  const normCat = FAILURE_CATEGORIES.includes(category) ? category : "other";
  const normGlobs = (Array.isArray(pathGlobs) ? pathGlobs : [pathGlobs])
    .map((g) => String(g || "").trim())
    .filter(Boolean);
  const globs = normGlobs.length > 0 ? Array.from(new Set(normGlobs)).sort() : ["**"];
  const desc = String(description || "").trim() || `Repeated ${normCat} failure`;
  const threshold = Number.isInteger(Number(autoEscalateAt)) && Number(autoEscalateAt) >= 1 ? Number(autoEscalateAt) : 2;

  const globHash = sha256Hex(globs.join("|")).slice(0, 10);
  const patternId = sanitizeIdSegment(`${repoSlug}-${normCat}-${globHash}`, "pattern");
  const ledger = loadRawLedger(memDir);
  const now = new Date().toISOString();

  let entry = ledger.entries.find((e) => e.patternId === patternId);
  if (!entry) {
    entry = {
      patternId,
      category: normCat,
      repoSlug,
      pathGlobs: globs,
      description: desc,
      occurrences: 0,
      autoEscalateAt: threshold,
      firstSeenAt: now,
      lastSeenAt: now,
      enforcedRule: {
        active: false,
        requiresEvidence: requiresEvidence ? String(requiresEvidence).trim() : null,
        diffBanPattern: diffBanPattern ? String(diffBanPattern) : null,
      },
    };
    ledger.entries.push(entry);
  }

  entry.occurrences += 1;
  entry.lastSeenAt = now;
  if (description && String(description).trim()) entry.description = desc;
  if (requiresEvidence) entry.enforcedRule.requiresEvidence = String(requiresEvidence).trim();
  if (diffBanPattern) entry.enforcedRule.diffBanPattern = String(diffBanPattern);
  entry.autoEscalateAt = Math.min(entry.autoEscalateAt || threshold, threshold);
  if (entry.occurrences >= entry.autoEscalateAt) {
    entry.enforcedRule.active = true;
  }

  ledger.entries = ledger.entries.slice(-200);
  writeFileAtomic(ledgerFilePath(memDir), `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  syncLedgerToLocalMemory(ledger.entries, { localMemoryDir: memDir, homeDir, env });

  return {
    entry,
    escalatedNow: entry.enforcedRule.active && entry.occurrences === entry.autoEscalateAt,
    ledgerPath: ledgerFilePath(memDir),
  };
}

export function listFailurePatterns({
  cwd,
  repoSlug: explicitRepoSlug,
  activeOnly = false,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const memDir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const ledger = loadRawLedger(memDir);
  let repoSlug = explicitRepoSlug ? sanitizeIdSegment(explicitRepoSlug, "") : null;
  if (!repoSlug && cwd) {
    repoSlug = captureWorkspaceStamp(cwd).repoSlug;
  }
  return ledger.entries.filter((e) => {
    if (repoSlug && e.repoSlug !== repoSlug && e.repoSlug !== "*") return false;
    if (activeOnly && !e.enforcedRule?.active) return false;
    return true;
  });
}

export function getActiveLedgerRules({
  cwd = process.cwd(),
  changedFiles = [],
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const activeEntries = listFailurePatterns({ cwd, activeOnly: true, localMemoryDir, homeDir, env });
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return activeEntries;
  }
  return activeEntries.filter((entry) => {
    const globs = Array.isArray(entry.pathGlobs) && entry.pathGlobs.length > 0 ? entry.pathGlobs : ["**"];
    return changedFiles.some((file) => matchesAnyGlob(file, globs));
  });
}
