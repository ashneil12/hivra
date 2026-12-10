import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getActiveLedgerRules } from "./failure-ledger.mjs";
import {
  captureWorkspaceStamp,
  generateRecordId,
  loadOrCreateIntegrityKey,
  lockFileReadOnly,
  resolveAccountabilityDir,
  sanitizeIdSegment,
  signRecord,
  verifySignedRecord,
  writeFileAtomic,
} from "./storage.mjs";

export const VALID_RISK_TIERS = ["tiny", "normal", "high"];

function contractDirForRepo(baseDir, repoSlug) {
  return path.join(baseDir, "contracts", sanitizeIdSegment(repoSlug, "workspace"));
}

function activePointerPath(baseDir, repoSlug) {
  return path.join(contractDirForRepo(baseDir, repoSlug), "active.json");
}

function contractFilePath(baseDir, repoSlug, contractId) {
  return path.join(contractDirForRepo(baseDir, repoSlug), `${sanitizeIdSegment(contractId, "contract")}.json`);
}

function contractStatePath(baseDir, repoSlug, contractId) {
  return path.join(contractDirForRepo(baseDir, repoSlug), `${sanitizeIdSegment(contractId, "contract")}.state.json`);
}

function normalizeRequirement(raw, idx) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const parts = trimmed.split("::").map((p) => p.trim());
    const id = parts.length >= 2 && parts[0] ? sanitizeIdSegment(parts[0], `req-${idx + 1}`) : `req-${idx + 1}`;
    const description = parts.length >= 2 ? parts[1] : trimmed;
    const requiredEvidence =
      parts.length >= 3 && parts[2]
        ? parts[2].split(",").map((s) => s.trim()).filter(Boolean)
        : ["test_runner"];
    return { id, description, requiredEvidence };
  }
  const id = sanitizeIdSegment(raw?.id || `req-${idx + 1}`, `req-${idx + 1}`);
  const description = String(raw?.description || "").trim();
  const requiredEvidence = Array.isArray(raw?.requiredEvidence) && raw.requiredEvidence.length > 0
    ? raw.requiredEvidence.map((e) => String(e).trim()).filter(Boolean)
    : ["test_runner"];
  return { id, description, requiredEvidence };
}

export function createTaskContract({
  cwd = process.cwd(),
  goal = "",
  requirements = [],
  allowedPaths = [],
  protectedPaths = [],
  riskTier = "normal",
  expectedOutcomeCount = null,
  requiredGates = {},
  allowReplace = false,
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const cleanGoal = String(goal || "").trim();
  if (!cleanGoal) {
    throw new Error("Task contract requires a non-empty 'goal'.");
  }
  const tier = VALID_RISK_TIERS.includes(riskTier) ? riskTier : "normal";
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const existing = loadActiveContract({ cwd, accountabilityDir: baseDir, cliDir, homeDir, env, hmacKey: key });
  if (existing.exists && existing.tampered && !allowReplace && env?.HIVRA_OWNER_CONTRACT_OVERRIDE !== "1") {
    throw new Error("CONTRACT_LOCKED: existing active contract is tampered. Owner override (HIVRA_OWNER_CONTRACT_OVERRIDE=1) is required to replace it.");
  }
  if (existing.exists && existing.valid && existing.state?.status === "active" && !allowReplace && env?.HIVRA_OWNER_CONTRACT_OVERRIDE !== "1") {
    throw new Error(`CONTRACT_LOCKED: active contract "${existing.contract.id}" is already locked for this repo. Complete it or use owner override (HIVRA_OWNER_CONTRACT_OVERRIDE=1) to replace.`);
  }
  const id = generateRecordId("ctr");

  const normReqs = (Array.isArray(requirements) ? requirements : [requirements])
    .filter(Boolean)
    .map((r, i) => normalizeRequirement(r, i))
    .filter((r) => r.description.length > 0);
  if (normReqs.length === 0) {
    normReqs.push({
      id: "req-1",
      description: cleanGoal,
      requiredEvidence: ["test_runner"],
    });
  }

  // Merge active failure-ledger requirements automatically
  const ledgerRules = getActiveLedgerRules({ cwd, localMemoryDir, homeDir, env });
  const ledgerEvidence = Array.from(
    new Set(ledgerRules.map((r) => r.enforcedRule?.requiresEvidence).filter(Boolean)),
  );
  if (ledgerEvidence.length > 0) {
    for (const req of normReqs) {
      for (const ev of ledgerEvidence) {
        if (!req.requiredEvidence.includes(ev)) req.requiredEvidence.push(ev);
      }
    }
  }

  const expectedCount =
    expectedOutcomeCount !== null && expectedOutcomeCount !== undefined && Number.isInteger(Number(expectedOutcomeCount)) && Number(expectedOutcomeCount) > 0
      ? Number(expectedOutcomeCount)
      : null;

  const gates = {
    diffAudit: requiredGates.diffAudit !== false,
    tests: requiredGates.tests !== false,
    liveQa: Boolean(requiredGates.liveQa),
    blindReview: requiredGates.blindReview !== undefined ? Boolean(requiredGates.blindReview) : tier === "high",
    protectedSuite: Boolean(requiredGates.protectedSuite),
    mutationProbe: Boolean(requiredGates.mutationProbe),
  };

  const payload = {
    schemaVersion: 1,
    id,
    repoSlug: stamp.repoSlug,
    repoRoot: stamp.repoRoot,
    createdAt: new Date().toISOString(),
    locked: true,
    riskTier: tier,
    goal: cleanGoal,
    expectedOutcomeCount: expectedCount,
    scope: {
      allowedPaths: (Array.isArray(allowedPaths) ? allowedPaths : [allowedPaths]).map((p) => String(p || "").trim()).filter(Boolean),
      protectedPaths: (Array.isArray(protectedPaths) ? protectedPaths : [protectedPaths]).map((p) => String(p || "").trim()).filter(Boolean),
    },
    requirements: normReqs,
    requiredGates: gates,
    baselineStamp: {
      headSha: stamp.headSha,
      dirtyHash: stamp.dirtyHash,
    },
  };

  const signedContract = signRecord(payload, key);
  const cPath = contractFilePath(baseDir, stamp.repoSlug, id);
  writeFileAtomic(cPath, `${JSON.stringify(signedContract, null, 2)}\n`, { mode: 0o600 });
  lockFileReadOnly(cPath);

  const initialState = signRecord(
    {
      schemaVersion: 1,
      contractId: id,
      repoSlug: stamp.repoSlug,
      status: "active",
      updatedAt: new Date().toISOString(),
      requirementStates: Object.fromEntries(
        normReqs.map((r) => [r.id, { status: "unverified", verifiedByReceipts: [], verifiedStamp: null }]),
      ),
    },
    key,
  );
  const sPath = contractStatePath(baseDir, stamp.repoSlug, id);
  writeFileAtomic(sPath, `${JSON.stringify(initialState, null, 2)}\n`, { mode: 0o600 });

  const ptr = signRecord(
    {
      schemaVersion: 1,
      activeContractId: id,
      repoSlug: stamp.repoSlug,
      updatedAt: new Date().toISOString(),
    },
    key,
  );
  writeFileAtomic(activePointerPath(baseDir, stamp.repoSlug), `${JSON.stringify(ptr, null, 2)}\n`, { mode: 0o600 });

  return {
    contract: signedContract,
    state: initialState,
    contractPath: cPath,
    statePath: sPath,
  };
}

export function loadActiveContract({
  cwd = process.cwd(),
  contractId,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);

  let targetId = contractId ? sanitizeIdSegment(contractId, "") : "";
  if (!targetId) {
    const ptrFile = activePointerPath(baseDir, stamp.repoSlug);
    if (!fs.existsSync(ptrFile)) return { exists: false, valid: true, tampered: false, contract: null, state: null };
    try {
      const ptr = JSON.parse(fs.readFileSync(ptrFile, "utf8"));
      const ptrCheck = verifySignedRecord(ptr, key);
      if (!ptrCheck.valid) {
        return {
          exists: true,
          valid: false,
          tampered: true,
          error: `CONTRACT_TAMPERED: active contract pointer failed integrity check (${ptrCheck.reason}).`,
          contract: null,
          state: null,
        };
      }
      targetId = ptr.activeContractId || "";
    } catch {
      return {
        exists: true,
        valid: false,
        tampered: true,
        error: "CONTRACT_TAMPERED: active contract pointer is unreadable JSON.",
        contract: null,
        state: null,
      };
    }
  }
  if (!targetId) return { exists: false, valid: true, tampered: false, contract: null, state: null };

  const cPath = contractFilePath(baseDir, stamp.repoSlug, targetId);
  if (!fs.existsSync(cPath)) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: `CONTRACT_TAMPERED: referenced contract "${targetId}" was deleted or moved.`,
      contract: null,
      state: null,
    };
  }

  let contract;
  try {
    contract = JSON.parse(fs.readFileSync(cPath, "utf8"));
  } catch {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: `CONTRACT_TAMPERED: contract "${targetId}" is malformed JSON.`,
      contract: null,
      state: null,
    };
  }
  const cCheck = verifySignedRecord(contract, key);
  if (!cCheck.valid) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: `CONTRACT_TAMPERED: locked contract "${targetId}" failed HMAC verification (${cCheck.reason}).`,
      contract: null,
      state: null,
    };
  }

  const sPath = contractStatePath(baseDir, stamp.repoSlug, targetId);
  let state = null;
  if (!fs.existsSync(sPath)) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: `CONTRACT_TAMPERED: verifier state for "${targetId}" was deleted.`,
      contract,
      state: null,
    };
  }
  {
    try {
      state = JSON.parse(fs.readFileSync(sPath, "utf8"));
      const sCheck = verifySignedRecord(state, key);
      if (!sCheck.valid) {
        return {
          exists: true,
          valid: false,
          tampered: true,
          error: `CONTRACT_TAMPERED: verifier state for "${targetId}" failed HMAC verification (${sCheck.reason}).`,
          contract,
          state: null,
        };
      }
    } catch {
      return {
        exists: true,
        valid: false,
        tampered: true,
        error: `CONTRACT_TAMPERED: verifier state for "${targetId}" is malformed.`,
        contract,
        state: null,
      };
    }
  }

  return {
    exists: true,
    valid: true,
    tampered: false,
    contract,
    state,
    contractPath: cPath,
    statePath: sPath,
  };
}

export function markContractRequirementVerified({
  cwd = process.cwd(),
  contractId,
  requirementId,
  receipt,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const loaded = loadActiveContract({ cwd, contractId, accountabilityDir, cliDir, homeDir, env, hmacKey });
  if (!loaded.exists || !loaded.valid || !loaded.contract || !loaded.state) {
    throw new Error(loaded.error || "No valid active task contract found.");
  }
  const req = loaded.contract.requirements.find((r) => r.id === requirementId);
  if (!req) {
    throw new Error(`Requirement "${requirementId}" does not exist in locked contract "${loaded.contract.id}".`);
  }
  if (!receipt || receipt.status !== "passed") {
    throw new Error("Cannot verify requirement without a passing harness-captured evidence receipt.");
  }
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const receiptCheck = verifySignedRecord(receipt, key);
  if (!receiptCheck.valid) {
    throw new Error(`Receipt failed HMAC integrity verification (${receiptCheck.reason}).`);
  }

  const { integrity: _old, ...statePayload } = loaded.state;
  const reqState = statePayload.requirementStates[req.id] || {
    status: "unverified",
    verifiedByReceipts: [],
    verifiedStamp: null,
  };

  // Accumulate receipts for current tree stamp; reset if tree changed since prior receipt
  const prevStamp = reqState.verifiedStamp;
  const sameStamp =
    prevStamp &&
    prevStamp.headSha === receipt.buildStamp?.headSha &&
    prevStamp.dirtyHash === receipt.buildStamp?.dirtyHash;
  const receipts = sameStamp ? [...(reqState.verifiedByReceipts || [])] : [];
  if (!receipts.some((r) => r.id === receipt.id)) {
    receipts.push({ id: receipt.id, kind: receipt.kind });
  }
  const coveredKinds = new Set(receipts.map((r) => r.kind));
  const allMet = (req.requiredEvidence || []).every((k) => coveredKinds.has(k));

  statePayload.requirementStates[req.id] = {
    status: allMet ? "verified" : "partial",
    verifiedByReceipts: receipts,
    verifiedStamp: {
      headSha: receipt.buildStamp?.headSha || "",
      dirtyHash: receipt.buildStamp?.dirtyHash || "",
    },
  };
  statePayload.updatedAt = new Date().toISOString();

  const signedState = signRecord(statePayload, key);
  writeFileAtomic(loaded.statePath, `${JSON.stringify(signedState, null, 2)}\n`, { mode: 0o600 });
  return { state: signedState, requirementStatus: statePayload.requirementStates[req.id] };
}

export function closeTaskContract({
  cwd = process.cwd(),
  contractId,
  status = "completed",
  reason = "",
  ownerAuthorized = false,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const normStatus = String(status || "completed").trim().toLowerCase();
  if (!["completed", "incomplete", "abandoned"].includes(normStatus)) {
    return { ok: false, error: `Invalid contract close status "${status}". Expected completed, incomplete, or abandoned.` };
  }
  if (normStatus !== "completed" && !ownerAuthorized && env?.HIVRA_OWNER_CONTRACT_OVERRIDE !== "1") {
    return {
      ok: false,
      error: `CONTRACT_LOCKED: closing a locked contract as "${normStatus}" requires explicit owner authorization (HIVRA_OWNER_CONTRACT_OVERRIDE=1).`,
    };
  }
  const loaded = loadActiveContract({ cwd, contractId, accountabilityDir, cliDir, homeDir, env, hmacKey });
  if (!loaded.exists || !loaded.valid || !loaded.contract || !loaded.state) {
    return { ok: false, error: loaded.error || "No active task contract found." };
  }
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const { integrity: _old, ...statePayload } = loaded.state;
  statePayload.status = normStatus;
  statePayload.closedAt = new Date().toISOString();
  statePayload.closeReason = String(reason || "").trim() || null;
  statePayload.updatedAt = statePayload.closedAt;
  const signedState = signRecord(statePayload, key);
  writeFileAtomic(loaded.statePath, `${JSON.stringify(signedState, null, 2)}\n`, { mode: 0o600 });

  const ptrFile = activePointerPath(baseDir, loaded.contract.repoSlug);
  const clearPtr = signRecord(
    {
      schemaVersion: 1,
      activeContractId: null,
      lastContractId: loaded.contract.id,
      repoSlug: loaded.contract.repoSlug,
      updatedAt: statePayload.closedAt,
    },
    key,
  );
  writeFileAtomic(ptrFile, `${JSON.stringify(clearPtr, null, 2)}\n`, { mode: 0o600 });
  return { ok: true, contractId: loaded.contract.id, status: normStatus };
}
