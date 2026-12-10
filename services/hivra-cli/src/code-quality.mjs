// Code Quality Superpower for @hivra/cli
// Autonomous playbook routing, verification gates, anti-test-cheat checks,
// suppression hygiene, and stop enforcement adapted from cursor/plugins (pstack v0.15.51)
// under the MIT License (Copyright (c) 2026 Lauren Tan; see THIRD_PARTY_LICENSES/pstack-quality.txt),
// combined with Hivra Coexistence Mode and Anti-Scope-Drift outcome receipts.

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveCliDir, stripTrailingSlashes } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";

const ENGINE_CONFIG_FILENAME = "quality-engine.json";
const QUALITY_STATE_DIRNAME = "quality-state";

export const QUALITY_MODES = ["auto", "primary", "coexist", "off"];

export const QUALITY_GATES = [
  {
    id: "playbook-routing",
    name: "Task Playbook Routing",
    description: "Route bug fixes, architecture, refactors, security changes, and shipping work to matched workflows on prompt submission.",
    defaultEnabled: true,
  },
  {
    id: "verify-before-stop",
    name: "Verify Before Stop",
    description: "Block session stop when code changes lack a passing verification run after the latest edit.",
    defaultEnabled: true,
  },
  {
    id: "pre-commit-gate",
    name: "Pre-Commit Verification Gate",
    description: "Require verification after the last edit before git commit proceeds.",
    defaultEnabled: true,
  },
  {
    id: "anti-test-cheat",
    name: "Anti-Test-Cheating Guard",
    description: "Block deleted test files without replacement, net removed test cases, and .skip/.only/xit/pytest.mark.skip additions.",
    defaultEnabled: true,
  },
  {
    id: "suppression-guard",
    name: "Suppression & Bypass Guard",
    description: "Block bare @ts-ignore, @ts-nocheck, bare eslint-disable, bare # type: ignore, and bare # noqa.",
    defaultEnabled: true,
  },
  {
    id: "static-checks",
    name: "Fast Static Checks",
    description: "Run fast syntax/lint checks on staged files (node --check, plus ruff/ty when installed) before commit.",
    defaultEnabled: true,
  },
  {
    id: "blast-radius",
    name: "Blast-Radius & Comment-Slop Check",
    description: "Detect narration step banners, large commented-out code blocks, and unverified shared-module blast radius.",
    defaultEnabled: true,
  },
  {
    id: "high-risk-review",
    name: "High-Risk Adversarial Review Gate",
    description: "Require independent adversarial review before commit or stop when 4+ source files or auth/API/privacy/billing/migrations change.",
    defaultEnabled: true,
  },
  {
    id: "outcome-receipts",
    name: "Anti-Scope-Drift Outcome Receipts",
    description: "Enforce declared scope contracts, exact batch counts, INCOMPLETE reporting, and concrete live outcome receipts.",
    defaultEnabled: true,
  },
];

export const QUALITY_GATE_IDS = QUALITY_GATES.map((g) => g.id);

export const DEFAULT_GATES_MAP = Object.freeze(
  Object.fromEntries(QUALITY_GATES.map((g) => [g.id, g.defaultEnabled])),
);

const GATE_ALIASES = {
  routing: "playbook-routing",
  playbook: "playbook-routing",
  playbooks: "playbook-routing",
  playbook_routing: "playbook-routing",
  stop: "verify-before-stop",
  "stop-gate": "verify-before-stop",
  verify: "verify-before-stop",
  verify_before_stop: "verify-before-stop",
  "pre-commit": "pre-commit-gate",
  precommit: "pre-commit-gate",
  commit: "pre-commit-gate",
  pre_commit_gate: "pre-commit-gate",
  "test-cheat": "anti-test-cheat",
  "anti-cheat": "anti-test-cheat",
  cheat: "anti-test-cheat",
  tests: "anti-test-cheat",
  anti_test_cheat: "anti-test-cheat",
  suppressions: "suppression-guard",
  suppression: "suppression-guard",
  "ts-ignore": "suppression-guard",
  suppression_guard: "suppression-guard",
  static: "static-checks",
  lint: "static-checks",
  static_checks: "static-checks",
  comments: "blast-radius",
  "anti-slop": "blast-radius",
  slop: "blast-radius",
  blast_radius: "blast-radius",
  review: "high-risk-review",
  "adversarial-review": "high-risk-review",
  interrogate: "high-risk-review",
  "high-risk": "high-risk-review",
  high_risk_review: "high-risk-review",
  receipts: "outcome-receipts",
  receipt: "outcome-receipts",
  "scope-drift": "outcome-receipts",
  "anti-scope-drift": "outcome-receipts",
  outcome_receipts: "outcome-receipts",
};

export function normalizeQualityGateName(raw) {
  const key = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (QUALITY_GATE_IDS.includes(key)) return key;
  const underscoreKey = key.replace(/-/g, "_");
  if (GATE_ALIASES[key]) return GATE_ALIASES[key];
  if (GATE_ALIASES[underscoreKey]) return GATE_ALIASES[underscoreKey];
  throw new Error(`Unknown quality gate '${raw}'. Available gates: ${QUALITY_GATE_IDS.join(", ")}`);
}

export function qualityEngineConfigPath(cliDir) {
  return path.join(resolveCliDir(cliDir), ENGINE_CONFIG_FILENAME);
}

export function loadQualityEngineConfig(cliDir) {
  const file = qualityEngineConfigPath(cliDir);
  const defaults = {
    qualityMode: "auto",
    gates: { ...DEFAULT_GATES_MAP },
    updatedAt: null,
  };
  if (!fs.existsSync(file)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const parsedGates =
      parsed?.gates && typeof parsed.gates === "object" && !Array.isArray(parsed.gates)
        ? parsed.gates
        : {};
    const mergedGates = { ...DEFAULT_GATES_MAP };
    for (const id of QUALITY_GATE_IDS) {
      if (typeof parsedGates[id] === "boolean") {
        mergedGates[id] = parsedGates[id];
      }
    }
    return {
      qualityMode: QUALITY_MODES.includes(parsed?.qualityMode) ? parsed.qualityMode : "auto",
      gates: mergedGates,
      updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return defaults;
  }
}

export function saveQualityEngineConfig(patch, cliDir) {
  const file = qualityEngineConfigPath(cliDir);
  const current = loadQualityEngineConfig(cliDir);
  const nextGates = {
    ...current.gates,
    ...(patch?.gates && typeof patch.gates === "object" ? patch.gates : {}),
  };
  const next = {
    qualityMode: QUALITY_MODES.includes(patch?.qualityMode) ? patch.qualityMode : current.qualityMode,
    gates: nextGates,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // POSIX chmod unavailable on Windows.
  }
  fs.renameSync(tmp, file);
  return next;
}

function isHivraCommandText(cmd) {
  const text = String(cmd || "").trim();
  return (
    text.startsWith("hivra ") ||
    text.includes("/hivra ") ||
    /\bhivra\.mjs\s+hook\b/.test(text) ||
    text.includes("hivra-ask-hook")
  );
}

const MEMORY_COMMAND_RX = /\b(?:gbrain|memtrace|mem0|openmemory|basic-memory|codebase-memory-mcp)\b/i;
const QUALITY_COMMAND_RX =
  /\b(?:pstack|route[-_]?playbook|track[-_]?evidence|pre[-_]?commit[-_]?gate|verify[-_]?before[-_]?stop|quality[-_]?gate|lint[-_]?gate|stop[-_]?gate|test[-_]?guard|eslint|ruff|tsc\b|vitest|pytest|jest)\b/i;

function extractHookEntryCommands(node, out = []) {
  if (!node) return out;
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractHookEntryCommands(item, out);
    return out;
  }
  if (typeof node === "object") {
    const raw = typeof node.command === "string" ? node.command : typeof node.cmd === "string" ? node.cmd : null;
    if (raw) out.push(raw);
    if (Array.isArray(node.hooks)) extractHookEntryCommands(node.hooks, out);
  }
  return out;
}

function isHookContainerObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  return Object.entries(obj).some(([k, v]) => normalizeHookBucket(k) !== null && Array.isArray(v));
}

function applyPstackEventGates(coveredGates, eventNames) {
  let matchedAny = false;
  for (const ev of eventNames) {
    const bucket = normalizeHookBucket(ev);
    if (bucket === "prompt") {
      coveredGates.add("playbook-routing");
      matchedAny = true;
    } else if (bucket === "pre-commit") {
      for (const g of ["pre-commit-gate", "anti-test-cheat", "suppression-guard", "static-checks", "blast-radius", "high-risk-review"]) {
        coveredGates.add(g);
      }
      matchedAny = true;
    } else if (bucket === "stop") {
      coveredGates.add("verify-before-stop");
      matchedAny = true;
    } else if (bucket === "post-tool") {
      matchedAny = true;
    }
  }
  if (!matchedAny) {
    for (const g of PSTACK_COVERED_GATES) coveredGates.add(g);
  }
}

function normalizeHookBucket(eventName) {
  const e = String(eventName || "").trim().toLowerCase();
  if (e === "preinvocation" || e === "userpromptsubmit" || e === "beforesubmitprompt") return "prompt";
  if (e === "pretooluse") return "pre-commit";
  if (e === "posttooluse" || e === "afterfileedit" || e === "aftershellexecution") return "post-tool";
  if (e === "stop") return "stop";
  return null;
}

const PSTACK_COVERED_GATES = [
  "playbook-routing",
  "verify-before-stop",
  "pre-commit-gate",
  "anti-test-cheat",
  "suppression-guard",
  "static-checks",
  "blast-radius",
  "high-risk-review",
];

/**
 * Auto-detect external autonomous quality plugins (e.g. pstack-quality) and custom user lifecycle quality hooks.
 * Deliberately ignores Hivra's own hooks and external memory hooks (gbrain, memtrace, mem0).
 */
export function detectExternalQualitySystems({ homeDir = os.homedir(), cwd } = {}) {
  const systems = new Map();

  const pluginDirs = [
    { source: "gemini-pstack-plugin", dir: path.join(homeDir, ".gemini", "config", "plugins", "pstack-quality") },
    { source: "gemini-antigravity-pstack", dir: path.join(homeDir, ".gemini", "antigravity", "plugins", "pstack-quality") },
    { source: "cursor-pstack-plugin", dir: path.join(homeDir, ".cursor", "plugins", "pstack-quality") },
    { source: "claude-pstack-plugin", dir: path.join(homeDir, ".claude", "plugins", "pstack-quality") },
  ];

  for (const item of pluginDirs) {
    const hooksFile = path.join(item.dir, "hooks.json");
    const pluginFile = path.join(item.dir, "plugin.json");
    if (fs.existsSync(hooksFile) || fs.existsSync(pluginFile)) {
      const entry = systems.get("pstack-quality") || {
        id: "pstack-quality",
        label: "pstack-quality plugin",
        sources: [],
        coveredGates: new Set(),
      };
      if (!entry.sources.includes(item.source)) entry.sources.push(item.source);
      let pluginEvents = [];
      if (fs.existsSync(hooksFile)) {
        try {
          const parsedHooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
          if (parsedHooks && typeof parsedHooks === "object") {
            const containers = isHookContainerObject(parsedHooks.hooks)
              ? [parsedHooks.hooks]
              : isHookContainerObject(parsedHooks)
                ? [parsedHooks]
                : Object.values(parsedHooks).filter(isHookContainerObject);
            for (const c of containers) pluginEvents.push(...Object.keys(c));
          }
        } catch {
          // Malformed plugin hooks.json fallback.
        }
      }
      applyPstackEventGates(entry.coveredGates, pluginEvents);
      systems.set("pstack-quality", entry);
    }
  }

  const hookFiles = [
    { source: "claude-hooks", file: path.join(homeDir, ".claude", "settings.json"), standardOnly: true },
    { source: "codex-hooks", file: path.join(homeDir, ".codex", "hooks.json"), standardOnly: true },
    { source: "cursor-hooks", file: path.join(homeDir, ".cursor", "hooks.json"), standardOnly: true },
    { source: "gemini-hooks", file: path.join(homeDir, ".gemini", "config", "hooks.json"), standardOnly: false },
    { source: "gemini-settings", file: path.join(homeDir, ".gemini", "settings.json"), standardOnly: true },
    { source: "antigravity-hooks", file: path.join(homeDir, ".gemini", "antigravity", "hooks.json"), standardOnly: false },
    { source: "grok-hooks", file: path.join(homeDir, ".grok", "hooks.json"), standardOnly: true },
  ];
  if (cwd) {
    hookFiles.push(
      { source: "repo-claude-hooks", file: path.join(cwd, ".claude", "settings.json"), standardOnly: true },
      { source: "repo-claude-local-hooks", file: path.join(cwd, ".claude", "settings.local.json"), standardOnly: true },
      { source: "repo-cursor-hooks", file: path.join(cwd, ".cursor", "hooks.json"), standardOnly: true },
      { source: "repo-gemini-hooks", file: path.join(cwd, ".gemini", "hooks.json"), standardOnly: false },
    );
  }

  for (const hf of hookFiles) {
    if (!fs.existsSync(hf.file)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(hf.file, "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

    const containers = [];
    if (isHookContainerObject(parsed.hooks)) {
      containers.push(parsed.hooks);
    } else if (!hf.standardOnly) {
      if (isHookContainerObject(parsed)) containers.push(parsed);
      for (const val of Object.values(parsed)) {
        if (isHookContainerObject(val)) containers.push(val);
      }
    }

    for (const container of containers) {
      for (const [eventName, entries] of Object.entries(container)) {
        const bucket = normalizeHookBucket(eventName);
        if (!bucket || !Array.isArray(entries)) continue;
        for (const hookEntry of entries) {
          const entryBlob = JSON.stringify(hookEntry || "");
          if (MEMORY_COMMAND_RX.test(entryBlob)) continue;
          const cmds = extractHookEntryCommands(hookEntry);
          for (const cmd of cmds) {
            if (isHivraCommandText(cmd) || MEMORY_COMMAND_RX.test(cmd)) continue;
            if (/pstack|route-playbook|track-evidence|pre-commit-gate|verify-before-stop/i.test(cmd)) {
              const entry = systems.get("pstack-quality") || {
                id: "pstack-quality",
                label: "pstack-quality plugin",
                sources: [],
                coveredGates: new Set(),
              };
              if (!entry.sources.includes(hf.source)) entry.sources.push(hf.source);
              applyPstackEventGates(entry.coveredGates, [eventName]);
              systems.set("pstack-quality", entry);
              continue;
            }
            if (QUALITY_COMMAND_RX.test(cmd)) {
              const entry = systems.get("custom-quality-hooks") || {
                id: "custom-quality-hooks",
                label: "Custom quality hooks",
                sources: [],
                coveredGates: new Set(),
              };
              if (!entry.sources.includes(hf.source)) entry.sources.push(hf.source);
              if (bucket === "prompt") entry.coveredGates.add("playbook-routing");
              if (bucket === "pre-commit") {
                if (/\b(?:eslint|ruff|ty\b|tsc\b|lint)/i.test(cmd)) entry.coveredGates.add("static-checks");
                if (/\b(?:pre[-_]?commit|gate|test|vitest|pytest|jest|verify)/i.test(cmd)) entry.coveredGates.add("pre-commit-gate");
              }
              if (bucket === "stop") entry.coveredGates.add("verify-before-stop");
              systems.set("custom-quality-hooks", entry);
            }
          }
        }
      }
    }
  }

  return Array.from(systems.values()).map((s) => ({
    id: s.id,
    label: s.label,
    sources: s.sources,
    coveredGates: Array.from(s.coveredGates),
  }));
}

export function resolveEffectiveQualityMode({ cliDir, homeDir = os.homedir(), cwd, env = process.env } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const cfg = loadQualityEngineConfig(effectiveCliDir);
  const featureFile = path.join(effectiveCliDir, "features.json");
  let featureEnabled = true;
  if (fs.existsSync(featureFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(featureFile, "utf8"));
      const map = parsed?.features && typeof parsed.features === "object" ? parsed.features : parsed;
      if (map?.["code-quality"] === false) featureEnabled = false;
    } catch {
      // Ignore malformed features.json.
    }
  }
  const externalSystems = detectExternalQualitySystems({ homeDir, cwd });
  const configuredMode = cfg.qualityMode || "auto";
  const effectiveMode = !featureEnabled
    ? "off"
    : configuredMode === "auto"
      ? externalSystems.length > 0
        ? "coexist"
        : "primary"
      : configuredMode;

  const coveredGates = new Map();
  if (effectiveMode === "coexist") {
    for (const sys of externalSystems) {
      for (const gateId of sys.coveredGates || []) {
        if (!coveredGates.has(gateId)) {
          coveredGates.set(gateId, sys.label);
        }
      }
    }
  }

  return {
    featureEnabled,
    configuredMode,
    effectiveMode,
    externalSystems,
    gates: cfg.gates,
    coveredGatesByExternal: Object.fromEntries(coveredGates),
  };
}

export function setQualityMode({ mode, cliDir, homeDir = os.homedir(), cwd, env = process.env } = {}) {
  const normalized = String(mode || "").trim().toLowerCase();
  if (!QUALITY_MODES.includes(normalized)) {
    return {
      ok: false,
      error: "Usage: hivra quality mode <auto|primary|coexist|off>",
    };
  }
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const config = saveQualityEngineConfig({ qualityMode: normalized }, effectiveCliDir);
  const resolved = resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  return { ok: true, config, ...resolved };
}

export function setQualityGateEnabled({ gate, enabled, cliDir, homeDir = os.homedir(), cwd, env = process.env } = {}) {
  const canonical = normalizeQualityGateName(gate);
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const config = saveQualityEngineConfig(
    { gates: { [canonical]: Boolean(enabled) } },
    effectiveCliDir,
  );
  const resolved = resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  return { ok: true, gate: canonical, enabled: Boolean(enabled), config, ...resolved };
}

function resolveGitRootSafe(cwd) {
  const target = cwd ? path.resolve(cwd) : process.cwd();
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: target,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out || target;
  } catch {
    return target;
  }
}

function qualityStatePathForRepo({ cwd, cliDir, homeDir = os.homedir(), env = process.env }) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const repoRoot = resolveGitRootSafe(cwd);
  let realRoot = repoRoot;
  try {
    realRoot = fs.realpathSync(repoRoot);
  } catch {
    realRoot = repoRoot;
  }
  const digest = crypto.createHash("sha256").update(realRoot).digest("hex").slice(0, 16);
  return {
    repoRoot: realRoot,
    statePath: path.join(effectiveCliDir, QUALITY_STATE_DIRNAME, `${digest}.json`),
  };
}

function emptyRepoQualityState(repoRoot) {
  return {
    version: 1,
    repoRoot,
    lastEditAt: 0,
    lastVerifyAt: 0,
    lastFailedVerifyAt: 0,
    lastHeadSha: null,
    lastReviewAt: 0,
    lastBlastRadiusAt: 0,
    lastStopReviewBlockAt: 0,
    lastPromptAt: 0,
    lastPrompt: "",
    reviewCount: 0,
    reviewCountSinceEdit: 0,
    touchedHighRisk: false,
    newHighRiskSinceReview: false,
    editedPaths: [],
    reviewedPaths: [],
    editedSinceReview: [],
    verifiedCommands: [],
    lastVerifiedDirtyHash: null,
    scopeContract: null,
    goalContract: null,
    lastReceipt: null,
    updatedAt: null,
  };
}

export function loadRepoQualityState({ cwd, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const { repoRoot, statePath } = qualityStatePathForRepo({ cwd, cliDir, homeDir, env });
  const defaults = emptyRepoQualityState(repoRoot);
  if (!fs.existsSync(statePath)) return { ...defaults, statePath };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      ...defaults,
      ...(parsed && typeof parsed === "object" ? parsed : {}),
      editedPaths: Array.isArray(parsed?.editedPaths) ? parsed.editedPaths : [],
      reviewedPaths: Array.isArray(parsed?.reviewedPaths) ? parsed.reviewedPaths : [],
      editedSinceReview: Array.isArray(parsed?.editedSinceReview) ? parsed.editedSinceReview : [],
      verifiedCommands: Array.isArray(parsed?.verifiedCommands) ? parsed.verifiedCommands : [],
      statePath,
    };
  } catch {
    return { ...defaults, statePath };
  }
}

export function saveRepoQualityState(state, { cwd, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const { repoRoot, statePath } = qualityStatePathForRepo({ cwd, cliDir, homeDir, env });
  const payload = {
    ...emptyRepoQualityState(repoRoot),
    ...state,
    updatedAt: new Date().toISOString(),
  };
  delete payload.statePath;
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Non-POSIX fallback.
  }
  fs.renameSync(tmp, statePath);
  return { ...payload, statePath };
}

function runGitText(repoRoot, args, { allowFail = true } = {}) {
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 4000,
    });
  } catch {
    if (!allowFail) throw new Error(`git ${args.join(" ")} failed in ${repoRoot}`);
    return "";
  }
}

const EMPTY_GIT_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function resolveHeadOrEmptyTree(repoRoot) {
  const sha = runGitText(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]).trim();
  return { headSha: sha || null, diffBase: sha || EMPTY_GIT_TREE_SHA };
}

function nextStateTimestamp(state) {
  return Math.max(
    Date.now(),
    (state?.lastEditAt || 0) + 1,
    (state?.lastVerifyAt || 0) + 1,
    (state?.lastFailedVerifyAt || 0) + 1,
    (state?.lastReviewAt || 0) + 1,
  );
}

function clearEpochProgress(state) {
  state.editedSinceReview = [];
  state.newHighRiskSinceReview = false;
  state.lastStopReviewBlockAt = 0;
  state.lastEditAt = 0;
  state.lastVerifyAt = 0;
  state.lastFailedVerifyAt = 0;
  state.reviewCountSinceEdit = 0;
  state.lastReviewAt = 0;
  state.touchedHighRisk = false;
  state.editedPaths = [];
  state.reviewedPaths = [];
  state.lastVerifiedDirtyHash = null;
}

function reconcileHeadEpoch(state, headSha, opts) {
  const epochKey = headSha || "__UNBORN__";
  if (!state.lastHeadSha) {
    state.lastHeadSha = epochKey;
    const hadPriorActivity =
      (state.lastReviewAt || 0) > 0 ||
      (state.reviewCountSinceEdit || 0) > 0 ||
      (state.lastEditAt || 0) > 0 ||
      (Array.isArray(state.reviewedPaths) && state.reviewedPaths.length > 0);
    if (headSha && hadPriorActivity) {
      clearEpochProgress(state);
    }
    return opts ? saveRepoQualityState(state, opts) : state;
  }
  if (state.lastHeadSha !== epochKey) {
    state.lastHeadSha = epochKey;
    clearEpochProgress(state);
    return opts ? saveRepoQualityState(state, opts) : state;
  }
  return state;
}

export function inspectGitDirtyState(cwd) {
  const repoRoot = resolveGitRootSafe(cwd);
  const inside = runGitText(repoRoot, ["rev-parse", "--is-inside-work-tree"]).trim();
  if (inside !== "true") {
    return { isGitRepo: false, repoRoot, headSha: null, dirtyFiles: [], dirtyHash: null };
  }
  const { headSha, diffBase } = resolveHeadOrEmptyTree(repoRoot);
  // Content-only diff against HEAD/empty-tree so staging (`git add`) alone never invalidates verified state.
  const workingDiff = runGitText(repoRoot, ["diff", diffBase]);
  const untrackedRaw = runGitText(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
  const untrackedHasher = crypto.createHash("sha256");
  for (const rel of untrackedFiles) {
    untrackedHasher.update(`\0${rel}\0`);
    const full = path.join(repoRoot, rel);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        untrackedHasher.update(fs.readFileSync(full));
      }
    } catch {
      // Ignore unreadable/dangling untracked entry.
    }
  }
  const trackedNameOnly = runGitText(repoRoot, ["diff", "--name-only", diffBase])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const dirtyFiles = Array.from(new Set([...trackedNameOnly, ...untrackedFiles]));
  const dirtyHash = crypto
    .createHash("sha256")
    .update(`\0${headSha || "UNBORN_HEAD"}\0${workingDiff}\0${untrackedHasher.digest("hex")}`)
    .digest("hex");
  return { isGitRepo: true, repoRoot, headSha, diffBase, dirtyFiles, dirtyHash };
}

const DOC_OR_BINARY_RX = /\.(?:md|txt|png|jpg|jpeg|webp|gif|svg|pdf|ico|lock|sum)$/i;
const TEST_FILE_RX =
  /(?:^|\/)(?:__tests__|tests?|spec|specs)(?:\/|$)|\.(?:test|spec|e2e)\.[A-Za-z0-9]+$|_test\.(?:go|py|rs)$|(?:^|\/)test_[^/]+\.py$/i;
const SOURCE_EXT_RX =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|swift|java|kt|rb|php|cs|c|cpp|h|hpp|sql|sh|bash|zsh|css|scss|html|svelte|vue|astro|toml|ya?ml|json)$/i;
const HIGH_RISK_PATH_RX =
  /(?:^|[/_-])(auth|security|privacy|billing|payment|stripe|migration|schema|middleware|webhook|crypto|token|secret|permission|rls|policy|wallet)(?:[._/-]|$)|(?:^|\/)migrations(?:\/|$)|(?:^|\/)api(?:\/|$)|(?:^|\/)routes?(?:\.|\/|$)|server\.(?:ts|js|mjs|py)$/i;

export function isSourcePath(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").trim();
  if (
    !norm ||
    DOC_OR_BINARY_RX.test(norm) ||
    norm.includes("/.gemini/antigravity/brain/") ||
    norm.startsWith(".gemini/antigravity/brain/") ||
    norm.includes("/.hivra/") ||
    norm.startsWith(".hivra/")
  ) {
    return false;
  }
  return SOURCE_EXT_RX.test(norm) || !path.basename(norm).includes(".");
}

export function isTestFilePath(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").trim();
  return Boolean(norm && TEST_FILE_RX.test(norm));
}

export function isHighRiskFilePath(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").trim();
  return Boolean(norm && HIGH_RISK_PATH_RX.test(norm));
}

const NON_VERIFY_PREFIX_RX = /^(?:git|rg|grep|echo|cat|head|tail|sed|awk|ls|find|printf|mkdir|rm|mv|cp|cd|which|command|type)$/i;
const NOOP_VERIFY_FLAG_RX = /(?:^|\s)(?:--version|--help|-V|-h)(?:\s|$)|\b(?:node\s+(?:-e|--eval|-p|--print)|python3?\s+-c)\b/;
const DIRECT_VERIFY_RUNNERS = new Set([
  "vitest",
  "jest",
  "pytest",
  "py.test",
  "mocha",
  "ava",
  "tap",
  "tsc",
  "typecheck",
  "eslint",
  "oxlint",
  "pyright",
  "basedpyright",
  "mypy",
]);
const PKG_MANAGER_BINS = new Set(["npm", "pnpm", "yarn", "bun"]);
const WRAPPER_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function extractShellCommandSubstitutions(cmd) {
  const s = String(cmd || "");
  const out = [];
  let quote = null;
  let escape = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\"" && (quote === null || quote === "\"")) {
      quote = quote === "\"" ? null : "\"";
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === "$" && s[i + 1] === "(" && s[i + 2] !== "(") {
      let j = i + 2;
      let parens = 1;
      let q = null;
      let esc = false;
      for (; j < s.length; j += 1) {
        const c = s[j];
        if (esc) {
          esc = false;
          continue;
        }
        if (c === "\\" && q !== "'") {
          esc = true;
          continue;
        }
        if (q) {
          if (c === q) q = null;
          continue;
        }
        if (c === "'" || c === "\"") {
          q = c;
          continue;
        }
        if (c === "(") parens += 1;
        else if (c === ")") {
          parens -= 1;
          if (parens === 0) {
            const inner = s.slice(i + 2, j).trim();
            if (inner) out.push(inner);
            i = j;
            break;
          }
        }
      }
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let esc = false;
      for (; j < s.length; j += 1) {
        const c = s[j];
        if (esc) {
          esc = false;
          continue;
        }
        if (c === "\\") {
          esc = true;
          continue;
        }
        if (c === "`") {
          const inner = s.slice(i + 1, j).trim();
          if (inner) out.push(inner);
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

function splitShellSegmentsWithMeta(cmd, depth = 0, meta = { truncated: false }) {
  if (depth >= 12) {
    meta.truncated = true;
    return [String(cmd || "")];
  }
  const rawSegments = [];
  let cur = "";
  let quote = null;
  let escape = false;
  let subParenDepth = 0;
  let subQuote = null;
  let inBacktick = false;
  const s = String(cmd || "");
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'" && subQuote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (subParenDepth > 0) {
      cur += ch;
      if (subQuote) {
        if (ch === subQuote) subQuote = null;
        continue;
      }
      if (ch === "'" || ch === "\"") {
        subQuote = ch;
        continue;
      }
      if (ch === "(") subParenDepth += 1;
      else if (ch === ")") subParenDepth -= 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "$" && s[i + 1] === "(" && s[i + 2] !== "(") {
      subParenDepth = 1;
      subQuote = null;
      cur += "$(";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (cur.trim()) rawSegments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      if (cur.trim()) rawSegments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) rawSegments.push(cur.trim());

  const out = [];
  for (const seg of rawSegments) {
    const tokens = stripCommandPrefixes(tokenizeSegment(seg));
    let unwrappedBody = null;
    if (tokens.length >= 3) {
      const bin = path.posix.basename(tokens[0].replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
      if (WRAPPER_SHELLS.has(bin)) {
        let j = 1;
        let sawDashC = false;
        while (j < tokens.length) {
          const tok = tokens[j];
          if (tok === "--") {
            j += 1;
            break;
          }
          if ((tok === "-o" || tok === "+o") && j + 1 < tokens.length) {
            j += 2;
            continue;
          }
          if (tok.startsWith("-") && tok.length > 1) {
            if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
              sawDashC = true;
            }
            j += 1;
            continue;
          }
          break;
        }
        if (sawDashC && j < tokens.length && tokens[j].trim() && tokens[j] !== s) {
          unwrappedBody = tokens[j];
          out.push(...splitShellSegmentsWithMeta(unwrappedBody, depth + 1, meta));
        }
      }
    }
    if (!unwrappedBody) {
      out.push(seg);
    }
    for (const subCmd of extractShellCommandSubstitutions(seg)) {
      if (subCmd !== s && subCmd !== unwrappedBody) {
        out.push(...splitShellSegmentsWithMeta(subCmd, depth + 1, meta));
      }
    }
  }
  return out;
}

function splitShellSegments(cmd) {
  return splitShellSegmentsWithMeta(cmd);
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = "";
  let hasToken = false;
  let quote = null;
  let escape = false;
  let s = String(seg || "").trim();
  while (/^[({]/.test(s)) s = s.slice(1).trim();
  while (/[)}]$/.test(s)) s = s.slice(0, -1).trim();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escape) {
      cur += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function stripCommandPrefixes(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = path.posix.basename(tok.replace(/\\/g, "/"));
    if (base === "env" || base === "command" || base === "nohup" || base === "exec") {
      if (base === "command") {
        let probe = idx + 1;
        let inspectOnly = false;
        while (probe < tokens.length && tokens[probe].startsWith("-") && tokens[probe] !== "--") {
          if (/^-[^-]*[vV]/.test(tokens[probe])) {
            inspectOnly = true;
            break;
          }
          probe += 1;
        }
        if (inspectOnly) break;
      }
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if (tokens[idx] === "-u" || tokens[idx] === "-C") idx += 2;
        else idx += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

const CODEMODE_EDIT_FNS = new Set(["edit", "multiEdit", "write", "rm"]);
const CODEMODE_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
]);

function skipCodemodeTrivia(src, startIdx) {
  let j = startIdx;
  while (j < src.length) {
    if (/\s/.test(src[j])) {
      j += 1;
      continue;
    }
    if (src[j] === "/" && src[j + 1] === "/") {
      const nl = src.indexOf("\n", j + 2);
      j = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (src[j] === "/" && src[j + 1] === "*") {
      const close = src.indexOf("*/", j + 2);
      j = close === -1 ? src.length : close + 2;
      continue;
    }
    break;
  }
  return j;
}

function readCodemodeStringArg(src, startIdx) {
  let j = skipCodemodeTrivia(src, startIdx);
  const strQuote = src[j];
  if (strQuote !== "'" && strQuote !== "\"" && strQuote !== "`") return null;
  j += 1;
  let val = "";
  let esc = false;
  for (; j < src.length; j += 1) {
    const sc = src[j];
    if (esc) {
      if (sc === "n") val += "\n";
      else if (sc === "r") val += "\r";
      else if (sc === "t") val += "\t";
      else val += sc;
      esc = false;
      continue;
    }
    if (sc === "\\") {
      esc = true;
      continue;
    }
    if (sc === strQuote) {
      return { value: val, endIndex: j };
    }
    val += sc;
  }
  return null;
}

function scanCodemodeCalls(code) {
  const src = String(code || "");
  const shellCalls = [];
  const editCalls = [];
  const modeStack = [{ kind: "code", braces: 0 }];
  let quote = null;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let regexCharClass = false;
  let expectRegex = true;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const top = modeStack[modeStack.length - 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        expectRegex = true;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && src[i + 1] === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inRegex) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (regexCharClass) {
        if (ch === "]") regexCharClass = false;
        continue;
      }
      if (ch === "[") {
        regexCharClass = true;
        continue;
      }
      if (ch === "/") {
        inRegex = false;
        expectRegex = false;
        while (i + 1 < src.length && /[a-z]/i.test(src[i + 1])) i += 1;
      }
      continue;
    }

    if (top.kind === "template") {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === "`") {
        modeStack.pop();
        expectRegex = false;
        continue;
      }
      if (ch === "$" && src[i + 1] === "{") {
        modeStack.push({ kind: "expr", braces: 1 });
        i += 1;
        expectRegex = true;
      }
      continue;
    }

    if (quote) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        expectRegex = false;
      }
      continue;
    }

    if (ch === "/" && src[i + 1] === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && expectRegex) {
      inRegex = true;
      regexCharClass = false;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch === "`") {
      modeStack.push({ kind: "template", braces: 0 });
      continue;
    }
    if (top.kind === "expr") {
      if (ch === "{") {
        top.braces += 1;
        expectRegex = true;
        continue;
      }
      if (ch === "}") {
        top.braces -= 1;
        if (top.braces === 0) {
          modeStack.pop();
        }
        expectRegex = false;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end += 1;
      const ident = src.slice(i, end);
      const afterTrivia = skipCodemodeTrivia(src, end);
      if (src[afterTrivia] === "(") {
        if (ident === "shell") {
          const arg = readCodemodeStringArg(src, afterTrivia + 1);
          if (arg) {
            shellCalls.push({ cmd: arg.value, index: i });
          }
        } else if (CODEMODE_EDIT_FNS.has(ident)) {
          const arg = readCodemodeStringArg(src, afterTrivia + 1);
          editCalls.push({ fn: ident, path: arg ? arg.value : null, index: i });
        }
      }
      expectRegex = CODEMODE_REGEX_PREFIX_KEYWORDS.has(ident);
      i = end - 1;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      expectRegex = false;
    } else if (/[[({,;:?=!&|^~+*%<>-]/.test(ch)) {
      expectRegex = true;
    } else if (ch === ")" || ch === "]") {
      expectRegex = false;
    }
  }
  return { shellCalls, editCalls };
}

function extractCodemodeShellCommands(code) {
  return scanCodemodeCalls(code).shellCalls;
}

function parseGitCommandTokens(tokens) {
  if (tokens.length === 0) return null;
  const bin = path.posix.basename(tokens[0].replace(/\\/g, "/")).toLowerCase();
  if (bin !== "git" && bin !== "git.exe") return null;
  let i = 1;
  let dirArg = null;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-C" && i + 1 < tokens.length) {
      dirArg = tokens[i + 1];
      i += 2;
      continue;
    }
    if (t.startsWith("-C") && t.length > 2) {
      dirArg = t.slice(2);
      i += 1;
      continue;
    }
    if ((t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--exec-path") && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i += 1;
      continue;
    }
    return { subcommand: t.toLowerCase(), args: tokens.slice(i + 1), dirArg };
  }
  return null;
}

function expandTildePath(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || "").trim();
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(homeDir, s.slice(2));
  return s;
}

function isSingleSegmentVerificationCommand(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return false;
  let cur = [...tokens];
  // Peel runner wrappers (`npx`, `bunx`, `pnpx`, `pnpm exec`, `npm exec`, `uv run`, `poetry run`).
  while (cur.length > 0) {
    const head = path.posix.basename(cur[0].replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
    if (head === "npx" || head === "bunx" || head === "pnpx") {
      let j = 1;
      while (j < cur.length && (cur[j] === "--" || cur[j].startsWith("-"))) {
        if ((cur[j] === "-p" || cur[j] === "--package") && j + 1 < cur.length) j += 2;
        else j += 1;
      }
      cur = cur.slice(j);
      continue;
    }
    if ((head === "pnpm" || head === "npm") && cur[1] === "exec") {
      let j = 2;
      while (j < cur.length && (cur[j] === "--" || cur[j].startsWith("-"))) j += 1;
      cur = cur.slice(j);
      continue;
    }
    if ((head === "uv" || head === "poetry" || head === "pdm" || head === "pipenv") && cur[1] === "run") {
      let j = 2;
      while (j < cur.length && cur[j].startsWith("-")) j += 1;
      cur = cur.slice(j);
      continue;
    }
    break;
  }
  if (cur.length === 0) return false;

  const exe = path.posix.basename(cur[0].replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
  const args = cur.slice(1);
  const sub = (args[0] || "").toLowerCase();
  const joined = cur.join(" ");

  if (NON_VERIFY_PREFIX_RX.test(exe) || NOOP_VERIFY_FLAG_RX.test(joined)) {
    return false;
  }

  if (DIRECT_VERIFY_RUNNERS.has(exe)) return true;
  if (exe === "playwright") return sub !== "install" && sub !== "install-deps";
  if (exe === "cargo") return ["test", "check", "clippy"].includes(sub);
  if (exe === "swift") return sub === "test";
  if (exe === "go") return sub === "test" || sub === "vet";
  if (exe === "ruff" || exe === "ty") return sub === "check";
  if (exe === "prettier") return args.includes("--check");
  if (exe === "biome") return sub === "check" || sub === "ci";
  if (exe === "next" || exe === "vite") return sub === "build";

  if (PKG_MANAGER_BINS.has(exe)) {
    if (["test", "t", "lint", "build", "check", "typecheck"].includes(sub)) return true;
    if (sub === "run" && /^(?:test|lint|build|typecheck|check|verify)/i.test(args[1] || "")) return true;
    if (exe === "yarn" && DIRECT_VERIFY_RUNNERS.has(sub)) return true;
    return false;
  }

  if (exe === "node") {
    if (args.includes("--test") || args.includes("--check")) return true;
    if (/hivra\.mjs$/i.test(args[0] || "")) {
      return isSingleSegmentVerificationCommand(["hivra", ...args.slice(1)]);
    }
    return args.some((a) =>
      /(?:\.test|\.spec)\.[cm]?js$|(?:^|\/)(?:check-test-wiring|public-tree-hygiene|test-hooks|verify[A-Za-z0-9_-]*)\.[cm]?js$/i.test(a),
    );
  }

  if (exe === "python" || exe === "python3") {
    if (sub === "-m" && ["pytest", "unittest", "mypy", "ruff", "pyright", "basedpyright"].includes((args[1] || "").toLowerCase())) {
      return true;
    }
    return args.some((a) => /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i.test(a));
  }

  if (exe === "hivra") {
    const hasRunFlag = args.some((a) => a === "--run" || a.startsWith("--run="));
    if (sub === "quality" && args[1] === "check" && hasRunFlag) return true;
    if (sub === "qa" && (args[1] === "run" || args[1] === "verify")) return true;
    if (sub === "checkpoint" && hasRunFlag) return true;
    if (sub === "mem" && args[1] === "checkpoint" && hasRunFlag) return true;
    return false;
  }

  if (/(?:check-test-wiring|public-tree-hygiene|verify[_-]?plan)/i.test(exe)) return true;
  return false;
}

export function isVerificationCommand(cmd) {
  for (const rawSeg of splitShellSegments(cmd)) {
    const stripped = stripCommandPrefixes(tokenizeSegment(rawSeg));
    if (isSingleSegmentVerificationCommand(stripped)) return true;
  }
  return false;
}

function isBlastRadiusCommand(cmd) {
  return splitShellSegments(cmd).some((s) => {
    const stripped = stripCommandPrefixes(tokenizeSegment(s)).join(" ");
    return /^(?:rg|grep|git\s+grep)\b/i.test(stripped);
  });
}

function isGitCommitCommand(cmd) {
  const meta = { truncated: false };
  const segs = splitShellSegmentsWithMeta(cmd, 0, meta);
  if (segs.some((rawSeg) => parseGitCommandTokens(stripCommandPrefixes(tokenizeSegment(rawSeg)))?.subcommand === "commit")) {
    return true;
  }
  return meta.truncated && /\bgit\b/i.test(String(cmd || "")) && /\bcommit\b/i.test(String(cmd || ""));
}

function extractCommitContext(cmd, fallbackCwd, homeDir = os.homedir()) {
  let effectiveCwd = fallbackCwd || process.cwd();
  let usesCommitAll = false;
  let chainsGitAdd = false;
  let chainsAddAll = false;
  let hasPositionalPaths = false;
  for (const rawSeg of splitShellSegments(cmd)) {
    const tokens = stripCommandPrefixes(tokenizeSegment(rawSeg));
    if (tokens.length === 0) continue;
    if (tokens[0] === "cd" && tokens[1]) {
      const resolved = path.resolve(effectiveCwd, expandTildePath(tokens[1], homeDir));
      if (fs.existsSync(resolved)) effectiveCwd = resolved;
      continue;
    }
    const git = parseGitCommandTokens(tokens);
    if (!git) continue;
    if (git.dirArg) {
      const resolved = path.resolve(effectiveCwd, expandTildePath(git.dirArg, homeDir));
      if (fs.existsSync(resolved)) effectiveCwd = resolved;
    }
    if (git.subcommand === "add") {
      chainsGitAdd = true;
      if (git.args.some((a) => a === "-A" || a === "--all" || a === "-u" || a === "--update" || a === ".")) {
        chainsAddAll = true;
      }
    } else if (git.subcommand === "commit") {
      const valueFlags = new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "-t", "--template", "--author", "--date", "--cleanup", "--fixup", "--squash"]);
      for (let i = 0; i < git.args.length; i += 1) {
        const a = git.args[i];
        if (a === "--") {
          if (i + 1 < git.args.length) hasPositionalPaths = true;
          break;
        }
        if (valueFlags.has(a)) {
          i += 1;
          continue;
        }
        if (a === "--all" || /^-[A-Za-z0-9]*a[A-Za-z0-9]*$/.test(a)) {
          usesCommitAll = true;
          continue;
        }
        if (!a.startsWith("-")) {
          hasPositionalPaths = true;
        }
      }
    }
  }
  return {
    effectiveCwd: resolveGitRootSafe(effectiveCwd),
    usesCommitAll,
    chainsGitAdd,
    chainsAddAll,
    hasPositionalPaths,
  };
}

const PLAYBOOK_RULES = [
  {
    id: "bug-fix",
    label: "bug-fix / tdd / why",
    rx: /\b(bug|fix|broken|regression|fail(?:ing|ed)?|error|exception|stack\s*trace|crash)\b/i,
    advice: "Reproduce on real code first; write a failing regression test before fixing when a fast local test exists, and fix the root cause (not a fallback).",
  },
  {
    id: "visual-parity",
    label: "visual-parity",
    rx: /\b(ui|css|layout|visual|frontend|screen|pixel|animation|component\s+style)\b/i,
    advice: "Verify layout and interaction in a real browser/renderer against concrete pixels and console/network output.",
  },
  {
    id: "architecture",
    label: "architect",
    rx: /\b(design|architect|new\s+feature|subsystem|schema|migration|model\s+the\s+domain)\b/i,
    advice: "Model domain types, state transitions, and function signatures before writing implementation bodies.",
  },
  {
    id: "refactor-blast-radius",
    label: "refactoring / blast-radius",
    rx: /\b(refactor|rename|delete|remove|move|extract|shared\s+helper|deprecate)\b/i,
    advice: "Search all callers/consumers across the repo before removing or changing shared signatures, and prove safety by running real checks.",
  },
  {
    id: "high-risk",
    label: "high-risk / interrogate",
    rx: /\b(auth|security|privacy|billing|payment|stripe|webhook|crypto|token|secret|permission|rls|migration|schema|multi-?tenant)\b/i,
    advice: "High-risk surface detected: run fresh-context adversarial review (2 independent reviewers) before committing or declaring done.",
  },
  {
    id: "perf",
    label: "perf-issue",
    rx: /\b(slow|latency|perf|performance|memory\s+leak|cpu|benchmark|profile)\b/i,
    advice: "Measure baseline timing/memory before optimizing, and verify real speedup under load afterward.",
  },
  {
    id: "correct",
    label: "correct",
    rx: /\b(repeat(?:ed)?\s+mistake|keep\s+breaking|make\s+it\s+impossible|prevent\s+again|encode\s+guard)\b/i,
    advice: "Encode the fix structurally (architecture -> types -> lint/hooks -> behavior tests; docs last).",
  },
  {
    id: "unslop",
    label: "unslop / no-prose",
    rx: /\b(docs|readme|prose|article|pr\s+description|release\s+notes|skill\.md|changelog)\b/i,
    advice: "Keep technical prose direct, concrete, and free of AI filler.",
  },
  {
    id: "shipping",
    label: "shipping / blast-radius / no-comments",
    rx: /\b(ship|commit|push|pr\b|pull\s+request|merge|release|deploy)\b/i,
    advice: "Run real verification, strip narration comments and bare suppressions, check blast radius, and confirm live outcome receipts.",
  },
];

export function classifyTaskPlaybooks(promptText) {
  const text = String(promptText || "").trim();
  if (text.length < 8) return null;
  if (/^(?:hi|hello|hey|thanks|thank you|ok|okay|yes|no|sure|go)\b[!.]*$/i.test(text)) {
    return null;
  }

  const matched = PLAYBOOK_RULES.filter((rule) => rule.rx.test(text));
  if (matched.length === 0) {
    // Route substantive action prompts cleanly while staying out of trivial Q&A.
    const looksActionable =
      text.length >= 24 &&
      /\b(add|build|create|implement|update|change|write|edit|check|debug|investigate|wire|integrate|test|verify|enforce|harden)\b/i.test(text);
    if (!looksActionable) return null;
    return {
      playbooks: ["feature"],
      directives: [
        "Model clean interfaces, avoid duplicate logic or narration comments, and run real verification after your final edit.",
      ],
      hasHighRiskPrompt: false,
      promptTargets: extractPromptTargets(text),
    };
  }

  return {
    playbooks: matched.map((m) => m.label),
    directives: matched.map((m) => m.advice),
    hasHighRiskPrompt: matched.some((m) => m.id === "high-risk"),
    promptTargets: extractPromptTargets(text),
  };
}

function didPostToolFail(stdinPayload) {
  if (!stdinPayload || typeof stdinPayload !== "object") return false;
  if (stdinPayload.error) return true;
  if (stdinPayload.is_error === true || stdinPayload.isError === true) return true;
  const resp = stdinPayload.tool_response || stdinPayload.tool_result || stdinPayload.response;
  if (resp && typeof resp === "object") {
    if (resp.is_error === true || resp.isError === true || resp.success === false) return true;
    const exitCode = resp.exitCode ?? resp.exit_code;
    if (typeof exitCode === "number" && exitCode !== 0) return true;
    if (typeof exitCode === "string" && /^\s*[1-9]\d*\s*$/.test(exitCode)) return true;
    if (typeof resp.status === "number" && resp.status !== 0) return true;
    if (typeof resp.status === "string" && /^(?:failed|error|fail|non_zero)$/i.test(resp.status.trim())) return true;
  }
  const directExit = stdinPayload.exitCode ?? stdinPayload.exit_code;
  if (typeof directExit === "number" && directExit !== 0) return true;
  if (typeof directExit === "string" && /^\s*[1-9]\d*\s*$/.test(directExit)) return true;
  let textOut = "";
  if (typeof resp === "string") textOut = resp;
  else if (typeof resp?.content === "string") textOut = resp.content;
  else if (Array.isArray(resp?.content)) {
    textOut = resp.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  }
  if (/\bCommand exited with code [1-9]\d*\b/i.test(textOut)) return true;
  return false;
}

function extractToolNameAndInput(stdinPayload) {
  const toolCall = stdinPayload?.toolCall && typeof stdinPayload.toolCall === "object" ? stdinPayload.toolCall : null;
  const rawName = String(stdinPayload?.tool_name || stdinPayload?.tool || toolCall?.name || "").trim();
  const input =
    stdinPayload?.tool_input && typeof stdinPayload.tool_input === "object"
      ? stdinPayload.tool_input
      : toolCall?.args && typeof toolCall.args === "object"
        ? toolCall.args
        : {};
  return { rawName, name: rawName.toLowerCase(), input };
}

function extractCommandString(input, stdinPayload) {
  return String(
    input?.command ||
      input?.CommandLine ||
      input?.cmd ||
      stdinPayload?.command ||
      "",
  ).trim();
}

function extractEditedPathsFromTool(name, input) {
  const editToolNames = new Set([
    "edit",
    "write",
    "multiedit",
    "notebookedit",
    "edit_file",
    "write_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "apply_patch",
  ]);
  if (editToolNames.has(name)) {
    if (name === "apply_patch") {
      const rawPatch = String(input?.patch || input?.input || input?.diff || "");
      const patchPaths = [];
      for (const m of rawPatch.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/gm)) {
        if (m[1]?.trim()) patchPaths.push(m[1].trim());
      }
      return { isEditCall: true, paths: patchPaths };
    }
    const p = String(input?.file_path || input?.path || input?.TargetFile || input?.filePath || "").trim();
    return { isEditCall: true, paths: p ? [p] : [] };
  }
  if (name === "call_mcp_tool" && input?.ServerName === "codemode" && input?.ToolName === "execute") {
    if (input?.Arguments?.dryRun === true) return { isEditCall: false, paths: [] };
    const code = String(input?.Arguments?.code || "");
    const scanned = scanCodemodeCalls(code);
    const found = Array.from(new Set(scanned.editCalls.map((c) => c.path).filter(Boolean)));
    return {
      isEditCall: scanned.editCalls.length > 0,
      paths: found,
      code,
      scanned,
      isCodemode: true,
      codemodeCwd: input?.Arguments?.cwd,
    };
  }
  return { isEditCall: false, paths: [] };
}

function extractGoalContractMarkers(stdinPayload) {
  const texts = [];
  const resp = stdinPayload?.tool_response || stdinPayload?.tool_result || stdinPayload?.output;
  if (typeof resp === "string") texts.push(resp);
  else if (resp && typeof resp === "object") texts.push(JSON.stringify(resp));
  if (typeof stdinPayload?.stdout === "string") texts.push(stdinPayload.stdout);
  const combined = texts.join("\n");
  if (!combined) return null;
  const match = combined.match(/"goalContract"\s*:\s*(\{[^}]{1,500}\})/);
  if (match) {
    try {
      const gc = JSON.parse(match[1]);
      if (gc && typeof gc === "object") return gc;
    } catch {
      // Fall through to marker check.
    }
  }
  if (/\bRED\s*\/\s*INCOMPLETE\b|"verdict"\s*:\s*"INCOMPLETE"/.test(combined)) {
    const ach = combined.match(/"achievedCount"\s*:\s*(\d+)/);
    const exp = combined.match(/"expectedCount"\s*:\s*(\d+)/);
    return {
      passed: false,
      achievedCount: ach ? Number(ach[1]) : null,
      expectedCount: exp ? Number(exp[1]) : null,
      raw: "RED / INCOMPLETE",
    };
  }
  return null;
}

export function recordQualityToolEvidence({
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  stdinPayload = {},
  isPostTool = false,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const { name, input } = extractToolNameAndInput(stdinPayload);
  const editInfo = extractEditedPathsFromTool(name, input);
  const rawCwd = editInfo.codemodeCwd || stdinPayload?.cwd || cwd;
  const effectiveCwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : cwd;
  let state = loadRepoQualityState({ cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  const initGit = inspectGitDirtyState(effectiveCwd);
  if (initGit.isGitRepo) {
    state = reconcileHeadEpoch(state, initGit.headSha, { cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  }
  let dirty = false;

  const pushVerifiedEntry = (cmdLabel, dirtyHash, stampedAt) => {
    state.verifiedCommands.push({
      command: String(cmdLabel || "").slice(0, 140),
      at: stampedAt,
      dirtyHash: dirtyHash || null,
    });
    state.verifiedCommands = state.verifiedCommands.slice(-25);
  };

  const noteEditedPath = (p) => {
    if (!p || !isSourcePath(p)) return false;
    state.lastEditAt = nextStateTimestamp(state);
    state.reviewCountSinceEdit = 0;
    state.reviewedPaths = state.reviewedPaths.filter((rp) => rp !== p);
    if (!state.editedPaths.includes(p)) state.editedPaths.push(p);
    state.editedPaths = state.editedPaths.slice(-60);
    if (!state.editedSinceReview.includes(p)) state.editedSinceReview.push(p);
    state.editedSinceReview = state.editedSinceReview.slice(-60);
    if (isHighRiskFilePath(p)) {
      state.touchedHighRisk = true;
      state.newHighRiskSinceReview = true;
    }
    dirty = true;
    return true;
  };

  if (isPostTool) {
    const failed = didPostToolFail(stdinPayload);
    const gc = extractGoalContractMarkers(stdinPayload);
    if (gc) {
      state.goalContract = gc;
      dirty = true;
    }

    if (!failed && editInfo.isEditCall) {
      for (const p of editInfo.paths) {
        noteEditedPath(p);
      }
      if (editInfo.paths.length === 0) {
        state.lastEditAt = nextStateTimestamp(state);
        state.reviewCountSinceEdit = 0;
        state.reviewedPaths = [];
        dirty = true;
      }
      if (editInfo.code) {
        const scanned = editInfo.scanned || scanCodemodeCalls(editInfo.code);
        const lastEditIdx = scanned.editCalls.reduce((mx, c) => Math.max(mx, c.index), -1);
        let lastVerifyIdx = -1;
        let verifyCmdText = "codemode:verify";
        for (const call of scanned.shellCalls) {
          if (isVerificationCommand(call.cmd)) {
            lastVerifyIdx = Math.max(lastVerifyIdx, call.index);
            verifyCmdText = call.cmd;
          } else if (isBlastRadiusCommand(call.cmd)) {
            state.lastBlastRadiusAt = nextStateTimestamp(state);
            dirty = true;
          }
        }
        if (lastVerifyIdx > lastEditIdx) {
          const gitInfo = inspectGitDirtyState(effectiveCwd);
          const verifyTs = nextStateTimestamp(state);
          state.lastVerifyAt = verifyTs;
          state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
          pushVerifiedEntry(verifyCmdText, gitInfo.dirtyHash, verifyTs);
          dirty = true;
        }
      }
    } else if (editInfo.isCodemode) {
      const scanned = editInfo.scanned || scanCodemodeCalls(String(editInfo.code || ""));
      let verifyCmdText = "";
      for (const call of scanned.shellCalls) {
        if (isVerificationCommand(call.cmd)) {
          verifyCmdText = call.cmd;
        } else if (isBlastRadiusCommand(call.cmd)) {
          state.lastBlastRadiusAt = nextStateTimestamp(state);
          dirty = true;
        }
      }
      if (verifyCmdText) {
        if (failed) {
          state.lastFailedVerifyAt = nextStateTimestamp(state);
          dirty = true;
        } else {
          const gitInfo = inspectGitDirtyState(effectiveCwd);
          const verifyTs = nextStateTimestamp(state);
          state.lastVerifyAt = verifyTs;
          state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
          pushVerifiedEntry(verifyCmdText, gitInfo.dirtyHash, verifyTs);
          dirty = true;
        }
      }
    } else if (["bash", "run_command", "shell", "exec", "exec_command", "terminal", "command"].includes(name)) {
      const cmd = extractCommandString(input, stdinPayload);
      if (isBlastRadiusCommand(cmd)) {
        state.lastBlastRadiusAt = nextStateTimestamp(state);
        dirty = true;
      }
      if (isVerificationCommand(cmd)) {
        if (failed) {
          state.lastFailedVerifyAt = nextStateTimestamp(state);
          dirty = true;
        } else {
          const gitInfo = inspectGitDirtyState(effectiveCwd);
          const verifyTs = nextStateTimestamp(state);
          state.lastVerifyAt = verifyTs;
          state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
          pushVerifiedEntry(cmd, gitInfo.dirtyHash, verifyTs);
          dirty = true;
        }
      }
    } else if (!failed && ["invoke_subagent", "task", "agent", "spawn_agent"].includes(name)) {
      const subType = String(input?.TypeName || input?.typeName || input?.subagent_type || "").toLowerCase();
      const roleText = String(input?.Role || input?.role || input?.description || "");
      const isReview =
        subType === "research" ||
        subType === "comment-sicko" ||
        /\b(review|reviewer|adversarial|interrogate|audit|bug\s*sweep|blast.?radius)\b/i.test(roleText);
      const hasDirtySources = initGit.isGitRepo && initGit.dirtyFiles.some(isSourcePath);
      if (isReview && (state.lastEditAt > 0 || hasDirtySources)) {
        state.lastReviewAt = nextStateTimestamp(state);
        state.reviewCount = (state.reviewCount || 0) + 1;
        state.reviewCountSinceEdit = (state.reviewCountSinceEdit || 0) + 1;
        const coveredPaths = new Set([
          ...state.editedPaths,
          ...(initGit.isGitRepo ? initGit.dirtyFiles.filter(isSourcePath) : []),
        ]);
        for (const ep of coveredPaths) {
          if (!state.reviewedPaths.includes(ep)) state.reviewedPaths.push(ep);
        }
        state.reviewedPaths = state.reviewedPaths.slice(-100);
        state.editedSinceReview = [];
        state.newHighRiskSinceReview = false;
        dirty = true;
      }
    } else if (!failed && ["grep", "glob", "search_graph", "trace_path"].includes(name)) {
      state.lastBlastRadiusAt = nextStateTimestamp(state);
      dirty = true;
    }
  } else {
    if (["grep", "glob", "search_graph", "trace_path"].includes(name)) {
      state.lastBlastRadiusAt = nextStateTimestamp(state);
      dirty = true;
    }
  }

  return dirty ? saveRepoQualityState(state, { cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env }) : state;
}

const SKIP_FOCUSED_TEST_RX =
  /(?:\.(?:skip|only)(?:\.each)?|\bx(?:it|test|describe)|\bf(?:it|describe)|\btest\.fixme)\s*\(|\b(?:test|it|describe)\s*\([^),{(]*,\s*\{[^}{]*\bskip\s*:\s*true\b|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip(?:If|Unless)?\b/;
const TEST_DECL_RX =
  /^\s*(?:(?:async\s+)?def\s+test_\w+|func\s+Test\w+|#\[test\]|(?:it|test|describe)(?:\.(?:concurrent|each|skip|only))?\s*\()/;

const SLOP_BANNER_RX =
  /^\s*(?:={3,}|-{3,}|\*{3,})\s*(?:step\s+\d+|phase\s+\d+|section\s+\d+)|^\s*Step\s+\d+\s*:/i;
const HASH_COMMENT_EXT_RX = /\.(?:py|pyw|pyi|sh|bash|zsh|ya?ml|toml|rb)$/i;
const PYTHON_EXT_RX = /\.(?:py|pyw|pyi)$/i;
const COMMENT_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
]);

function extractCommentInfoFromLine(
  line,
  { isPython = false, usesHash = false, inBlockComment = false, multilineQuote = null, tmplStack = [] } = {},
) {
  const src = String(line || "");
  const chunks = [];
  let sawCode = false;
  let quote = null;
  let escape = false;
  let expectRegex = true;
  let i = 0;

  if (isPython || usesHash) {
    while (i < src.length) {
      if (isPython && multilineQuote) {
        sawCode = true;
        if (escape) {
          escape = false;
          i += 1;
          continue;
        }
        if (src[i] === "\\") {
          escape = true;
          i += 1;
          continue;
        }
        if (src.startsWith(multilineQuote, i)) {
          multilineQuote = null;
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }
      const ch = src[i];
      if (escape) {
        escape = false;
        sawCode = true;
        i += 1;
        continue;
      }
      if (quote) {
        sawCode = true;
        if (ch === "\\") escape = true;
        else if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (isPython && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
        multilineQuote = src.slice(i, i + 3);
        sawCode = true;
        i += 3;
        continue;
      }
      if (ch === "'" || ch === "\"") {
        quote = ch;
        sawCode = true;
        i += 1;
        continue;
      }
      if (ch === "#") {
        chunks.push({ style: "#", text: src.slice(i + 1) });
        break;
      }
      if (!/\s/.test(ch)) sawCode = true;
      i += 1;
    }
    return { chunks, inBlockComment: false, multilineQuote, tmplStack: [], commentOnly: !sawCode && chunks.length > 0 };
  }

  const stack = tmplStack.length > 0 ? tmplStack.map((item) => ({ ...item })) : [{ kind: "code", braces: 0 }];

  while (i < src.length) {
    const top = stack[stack.length - 1];
    if (inBlockComment) {
      const closeIdx = src.indexOf("*/", i);
      if (closeIdx !== -1) {
        chunks.push({ style: "/*", text: src.slice(i, closeIdx) });
        inBlockComment = false;
        i = closeIdx + 2;
        continue;
      }
      chunks.push({ style: "/*", text: src.slice(i) });
      break;
    }
    if (top.kind === "template") {
      sawCode = true;
      if (escape) {
        escape = false;
        i += 1;
        continue;
      }
      if (src[i] === "\\") {
        escape = true;
        i += 1;
        continue;
      }
      if (src[i] === "`") {
        stack.pop();
        expectRegex = false;
        i += 1;
        continue;
      }
      if (src[i] === "$" && src[i + 1] === "{") {
        stack.push({ kind: "expr", braces: 1 });
        expectRegex = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = src[i];
    if (escape) {
      escape = false;
      sawCode = true;
      i += 1;
      continue;
    }
    if (quote) {
      sawCode = true;
      if (ch === "\\") escape = true;
      else if (ch === quote) {
        quote = null;
        expectRegex = false;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      chunks.push({ style: "//", text: src.slice(i + 2) });
      break;
    }
    if (ch === "/" && src[i + 1] === "*") {
      inBlockComment = true;
      i += 2;
      if (i >= src.length) chunks.push({ style: "/*", text: "" });
      continue;
    }
    if (ch === "/" && expectRegex) {
      sawCode = true;
      let j = i + 1;
      let inClass = false;
      let rxEsc = false;
      let closed = false;
      for (; j < src.length; j += 1) {
        const rc = src[j];
        if (rxEsc) {
          rxEsc = false;
          continue;
        }
        if (rc === "\\") {
          rxEsc = true;
          continue;
        }
        if (inClass) {
          if (rc === "]") inClass = false;
          continue;
        }
        if (rc === "[") {
          inClass = true;
          continue;
        }
        if (rc === "/") {
          closed = true;
          j += 1;
          while (j < src.length && /[a-z]/i.test(src[j])) j += 1;
          break;
        }
      }
      if (closed) {
        i = j;
        expectRegex = false;
        continue;
      }
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      sawCode = true;
      i += 1;
      continue;
    }
    if (ch === "`") {
      stack.push({ kind: "template", braces: 0 });
      sawCode = true;
      i += 1;
      continue;
    }
    if (top.kind === "expr") {
      if (ch === "{") {
        top.braces += 1;
        sawCode = true;
        expectRegex = true;
        i += 1;
        continue;
      }
      if (ch === "}") {
        top.braces -= 1;
        sawCode = true;
        if (top.braces === 0) stack.pop();
        expectRegex = false;
        i += 1;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end += 1;
      const ident = src.slice(i, end);
      expectRegex = COMMENT_REGEX_PREFIX_KEYWORDS.has(ident);
      sawCode = true;
      i = end;
      continue;
    }
    if (!/\s/.test(ch)) {
      sawCode = true;
      if (/[[({,;:?=!&|^~+*%<>-]/.test(ch)) expectRegex = true;
      else if (/[)\]}0-9]/.test(ch)) expectRegex = false;
    }
    i += 1;
  }

  // Fallback for -U0 diff hunks that add a `* @ts-ignore` / `* eslint-disable` line inside a pre-existing block comment.
  if (chunks.length === 0 && !sawCode && /^\s*\*+\s*(?:@ts-|eslint-disable)/.test(src)) {
    chunks.push({ style: "/*", text: src });
  }

  return {
    chunks,
    inBlockComment,
    multilineQuote: null,
    tmplStack: stack.length > 1 ? stack : [],
    commentOnly: !sawCode && chunks.length > 0,
  };
}

function inspectSuppressionInCommentChunks(chunks, { isPython = false } = {}) {
  for (const chunk of chunks) {
    const body = chunk.style === "/*" ? chunk.text.replace(/^\s*\*+/, "") : chunk.text;
    if (chunk.style !== "#") {
      if (/^\s*@ts-nocheck\b/.test(body)) {
        return "bare @ts-nocheck directive";
      }
      if (/^\s*@ts-ignore\b/.test(body)) {
        return "@ts-ignore suppression (fix type or use explained @ts-expect-error: <reason>)";
      }
      const expectErr = body.match(/^\s*@ts-expect-error\b(.*)$/);
      if (expectErr && !expectErr[1].replace(/^[:\s*-]+/, "").trim()) {
        return "bare @ts-expect-error without explanation";
      }
      const eslintMatch = body.match(/^\s*eslint-disable(?:-next-line|-line)?\b(.*)$/);
      if (eslintMatch && !/(?:^|\s)--(?![-])\s*\S/.test(eslintMatch[1])) {
        return "bare eslint-disable without '-- <reason>'";
      }
    } else if (isPython || chunk.style === "#") {
      if (/^\s*type:\s*ignore\b/i.test(body)) {
        const after = body.split(/type:\s*ignore\b/i)[1] || "";
        const hasCode = /^\s*\[[^\]]+\]/.test(after);
        const hasReason = /#\s*\S+/.test(after);
        if (!hasCode && !hasReason) return "bare '# type: ignore' without [code] or reason";
      }
      if (/^\s*noqa\b/i.test(body)) {
        const after = body.split(/\bnoqa\b/i)[1] || "";
        if (!/^\s*:\s*[A-Za-z0-9,]+/.test(after)) {
          return "bare '# noqa' without explicit rule code";
        }
      }
    }
  }
  return null;
}

function findExecutableBinary(names, { repoRoot, homeDir = os.homedir(), env = process.env } = {}) {
  const candidates = [];
  if (repoRoot) {
    candidates.push(path.join(repoRoot, ".venv", "bin"));
    candidates.push(path.join(repoRoot, "node_modules", ".bin"));
  }
  candidates.push(...String(env?.PATH || "").split(path.delimiter).filter(Boolean));
  candidates.push(path.join(homeDir, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin");

  for (const binName of names) {
    for (const dir of candidates) {
      const full = path.join(dir, binName);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

export function analyzeGitDiffQuality(cwd, { includeWorkingTree = false } = {}) {
  const repoRoot = resolveGitRootSafe(cwd);
  const inside = runGitText(repoRoot, ["rev-parse", "--is-inside-work-tree"]).trim();
  if (inside !== "true") {
    return {
      isGitRepo: false,
      repoRoot,
      changedFiles: [],
      changedSourceFiles: [],
      deletedTestFiles: [],
      removedTestCases: [],
      skippedTests: [],
      bareSuppressions: [],
      slopComments: [],
      highRiskFiles: [],
      staticErrors: [],
    };
  }

  const { diffBase } = resolveHeadOrEmptyTree(repoRoot);
  const nameStatusArgs = includeWorkingTree
    ? ["diff", "--no-renames", "--name-status", diffBase]
    : ["diff", "--cached", "--no-renames", "--name-status"];
  const patchArgs = includeWorkingTree
    ? ["diff", "--no-renames", "-U0", diffBase]
    : ["diff", "--cached", "--no-renames", "-U0"];

  const statusText = runGitText(repoRoot, nameStatusArgs);
  const diffText = runGitText(repoRoot, patchArgs);

  const fileStatuses = new Map();
  let addedTestDeclsInNewFiles = 0;
  for (const line of statusText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const status = parts[0];
    const filePath = (parts[2] || parts[1]).trim();
    fileStatuses.set(filePath, status);
  }

  if (includeWorkingTree) {
    const untracked = runGitText(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
    for (const rel of untracked.split(/\r?\n/)) {
      const f = rel.trim();
      if (!f) continue;
      if (!fileStatuses.has(f)) fileStatuses.set(f, "A");
    }
  }

  const changedFiles = Array.from(fileStatuses.keys());
  const changedSourceFiles = changedFiles.filter((f) => isSourcePath(f));

  const perFileTestCounts = new Map();
  const skippedTests = [];
  const bareSuppressions = [];
  const slopComments = [];

  let currentFile = "";
  let consecutiveCommentedCode = 0;
  let inBlockComment = false;
  let multilineQuote = null;
  let tmplStack = [];

  const inspectSourceCommentState = (file, codeLine, blockState, quoteState, stackState, consecCount) => {
    const isPython = PYTHON_EXT_RX.test(file);
    const usesHash = HASH_COMMENT_EXT_RX.test(file);
    const info = extractCommentInfoFromLine(codeLine, {
      isPython,
      usesHash,
      inBlockComment: blockState,
      multilineQuote: quoteState,
      tmplStack: stackState,
    });
    const supp = inspectSuppressionInCommentChunks(info.chunks, { isPython });
    if (supp) {
      bareSuppressions.push({ file, issue: supp, line: codeLine.trim().slice(0, 120) });
    }
    let nextConsec = consecCount;
    if (info.commentOnly && info.chunks.length > 0) {
      const commentBodies = info.chunks.map((c) => (c.style === "/*" ? c.text.replace(/^\s*\*+/, "") : c.text));
      if (commentBodies.some((body) => SLOP_BANNER_RX.test(body))) {
        slopComments.push({ file, issue: "narration step banner", line: codeLine.trim().slice(0, 120) });
      }
      if (
        commentBodies.some((body) =>
          /^\s*(?:const|let|var|return|if\s*\(|for\s*\(|import\s+|export\s+|def\s+|class\s+)/.test(body),
        )
      ) {
        nextConsec += 1;
        if (nextConsec === 4) {
          slopComments.push({
            file,
            issue: "commented-out code block (4+ consecutive lines)",
            line: codeLine.trim().slice(0, 120),
          });
        }
      } else {
        nextConsec = 0;
      }
    } else {
      nextConsec = 0;
    }
    return {
      inBlockComment: info.inBlockComment,
      multilineQuote: info.multilineQuote,
      tmplStack: info.tmplStack || [],
      consecutiveCommentedCode: nextConsec,
    };
  };

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = "";
      consecutiveCommentedCode = 0;
      inBlockComment = false;
      multilineQuote = null;
      tmplStack = [];
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      consecutiveCommentedCode = 0;
      inBlockComment = false;
      multilineQuote = null;
      tmplStack = [];
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      consecutiveCommentedCode = 0;
      inBlockComment = false;
      multilineQuote = null;
      tmplStack = [];
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("@@")) {
      consecutiveCommentedCode = 0;
      inBlockComment = false;
      multilineQuote = null;
      tmplStack = [];
      continue;
    }
    if (!currentFile) continue;

    if (line.startsWith("+")) {
      const codeLine = line.slice(1);
      const counts = perFileTestCounts.get(currentFile) || { added: 0, removed: 0 };
      if (isTestFilePath(currentFile)) {
        const isSkippedDecl = SKIP_FOCUSED_TEST_RX.test(codeLine);
        if (isSkippedDecl) {
          skippedTests.push({ file: currentFile, line: codeLine.trim().slice(0, 120) });
        }
        if (TEST_DECL_RX.test(codeLine) && !isSkippedDecl) {
          counts.added += 1;
          if (fileStatuses.get(currentFile)?.startsWith("A")) addedTestDeclsInNewFiles += 1;
        }
      }
      perFileTestCounts.set(currentFile, counts);

      if (isSourcePath(currentFile)) {
        const res = inspectSourceCommentState(
          currentFile,
          codeLine,
          inBlockComment,
          multilineQuote,
          tmplStack,
          consecutiveCommentedCode,
        );
        inBlockComment = res.inBlockComment;
        multilineQuote = res.multilineQuote;
        tmplStack = res.tmplStack;
        consecutiveCommentedCode = res.consecutiveCommentedCode;
      }
    } else if (line.startsWith("-")) {
      consecutiveCommentedCode = 0;
      inBlockComment = false;
      multilineQuote = null;
      tmplStack = [];
      const codeLine = line.slice(1);
      if (isTestFilePath(currentFile) && TEST_DECL_RX.test(codeLine)) {
        const counts = perFileTestCounts.get(currentFile) || { added: 0, removed: 0 };
        counts.removed += 1;
        perFileTestCounts.set(currentFile, counts);
      }
    }
  }

  // Also scan newly created untracked files when includeWorkingTree is enabled
  if (includeWorkingTree) {
    for (const [f, st] of fileStatuses.entries()) {
      if (st !== "A" || !isSourcePath(f)) continue;
      if (diffText.includes(`+++ b/${f}\n`)) continue;
      const full = path.join(repoRoot, f);
      if (!fs.existsSync(full)) continue;
      try {
        const content = fs.readFileSync(full, "utf8");
        let untrackConsec = 0;
        let untrackBlock = false;
        let untrackQuote = null;
        let untrackStack = [];
        for (const l of content.split(/\r?\n/)) {
          if (isTestFilePath(f)) {
            const isSkippedDecl = SKIP_FOCUSED_TEST_RX.test(l);
            if (isSkippedDecl) {
              skippedTests.push({ file: f, line: l.trim().slice(0, 120) });
            }
            if (TEST_DECL_RX.test(l) && !isSkippedDecl) addedTestDeclsInNewFiles += 1;
          }
          const res = inspectSourceCommentState(f, l, untrackBlock, untrackQuote, untrackStack, untrackConsec);
          untrackBlock = res.inBlockComment;
          untrackQuote = res.multilineQuote;
          untrackStack = res.tmplStack;
          untrackConsec = res.consecutiveCommentedCode;
        }
      } catch {
        // Ignore unreadable/binary new file.
      }
    }
  }

  const deletedTestFiles = [];
  for (const [f, st] of fileStatuses.entries()) {
    if (st === "D" && isTestFilePath(f) && addedTestDeclsInNewFiles === 0) {
      deletedTestFiles.push(f);
    }
  }

  const removedTestCases = [];
  for (const [f, counts] of perFileTestCounts.entries()) {
    if (counts.removed > counts.added && fileStatuses.get(f) !== "D") {
      removedTestCases.push({ file: f, removed: counts.removed, added: counts.added });
    }
  }

  const highRiskFiles = changedSourceFiles.filter((f) => isHighRiskFilePath(f));

  return {
    isGitRepo: true,
    repoRoot,
    changedFiles,
    changedSourceFiles,
    deletedTestFiles,
    removedTestCases,
    skippedTests,
    bareSuppressions,
    slopComments,
    highRiskFiles,
    staticErrors: [],
  };
}

function runFastStaticChecks(repoRoot, candidateFiles, { homeDir = os.homedir(), env = process.env } = {}) {
  const errors = [];
  const existingFiles = candidateFiles.filter((rel) => {
    const full = path.join(repoRoot, rel);
    return fs.existsSync(full) && fs.statSync(full).isFile();
  });

  const jsFiles = existingFiles.filter((f) => /\.(?:mjs|cjs|js)$/i.test(f));
  for (const rel of jsFiles.slice(0, 20)) {
    const res = spawnSync(process.execPath, ["--check", path.join(repoRoot, rel)], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 4000,
    });
    if (res.status !== 0) {
      errors.push(`node --check failed on ${rel}: ${(res.stderr || res.stdout || "syntax error").trim().split("\n")[0]}`);
    }
  }

  const pyFiles = existingFiles.filter((f) => /\.py$/i.test(f));
  if (pyFiles.length > 0) {
    const ruffBin = findExecutableBinary(["ruff"], { repoRoot, homeDir, env });
    if (ruffBin) {
      const res = spawnSync(ruffBin, ["check", "--select", "F,E9,B", "--output-format", "concise", "--", ...pyFiles], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 8000,
      });
      if (res.status && res.status !== 0) {
        errors.push(`ruff failed: ${(res.stdout || res.stderr || "").trim().split("\n").slice(0, 5).join(" | ")}`);
      }
    }
    const tyBin = findExecutableBinary(["ty"], { repoRoot, homeDir, env });
    if (tyBin) {
      const res = spawnSync(tyBin, ["check", "--", ...pyFiles], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 8000,
      });
      if (res.status && res.status !== 0) {
        errors.push(`ty check failed: ${(res.stdout || res.stderr || "").trim().split("\n").slice(0, 5).join(" | ")}`);
      }
    }
  }
  return errors;
}

// ---------- Anti-Scope-Drift & Outcome-Receipt Helpers ----------

function parseNumberToken(raw) {
  const n = Number(String(raw || "").replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function stripNonCountTokens(text) {
  return String(text || "")
    .replace(/https?:\/\/[^\s"'`<>)]+/gi, " ")
    .replace(/\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g, " ")
    .replace(/\bv?\d+\.\d+\.\d+(?:[-+][^\s"'`,)]+)?\b/gi, " ")
    .replace(/(?:^|[\s"'`(])(?:~|\.{1,2})?(?:\/[A-Za-z0-9._-]+)+\/?/g, " ");
}

const COUNT_UNIT_RX =
  /(?:apps?|parts?|items?|files?|routes?|endpoints?|tests?|checks?|pages?|services?|hosts?|targets?|prs?|tasks?|steps?|scenarios?|components?|modules?|records?|rows?|users?|jobs?|packages?|repos?|passed|passing|certified|verified|done|complete|completed|fixed|shipped|processed|updated|migrated)/i;
const NEG_COUNT_AFTER_RX =
  /^\s*(?:failed|failing|errors?|broken|missing|remaining|left|pending|blocked|skipped|incomplete|failures?)\b/i;
const DATE_PREP_BEFORE_RX = /\b(?:on|at|since|before|after|until|by|dated?|from)\s*$/i;

export function extractPromptTargets(userPrompt) {
  if (!userPrompt) return [];
  const stripped = String(userPrompt)
    .replace(/\((?:e\.g\.|such as|for example|for instance)[^()]*\)/gi, " ")
    .replace(/(?:e\.g\.|example|simulated|mock|such as)\s+["'`][^"'`]*["'`]/gi, " ");
  const targets = [];
  const rx = /\b(?:all\s+)?(\d+(?:,\d{3})*)\s+(apps?|parts?|items?|files?|routes?|endpoints?|pages?|services?|hosts?|targets?|prs?|tasks?|scenarios?|components?|modules?|records?|rows?|users?|jobs?|packages?|repos?|tests?|checks?|daemons?|bugs?|issues?|migrations?)\b/gi;
  for (const m of stripped.matchAll(rx)) {
    const count = parseNumberToken(m[1]);
    if (count !== null && count >= 2) {
      targets.push({ count, unit: m[2].toLowerCase() });
    }
  }
  return targets;
}

function findPartialRatios(text, { strictBatchOnly = false } = {}) {
  const cleaned = stripNonCountTokens(text);
  const hits = [];

  if (/"goalContract"[\s\S]{0,400}?"passed"\s*:\s*false/.test(text) || /\bRED\s*\/\s*INCOMPLETE\b/.test(text) || /"verdict"\s*:\s*"INCOMPLETE"/.test(text)) {
    const ach = text.match(/"achievedCount"\s*:\s*(\d+)/);
    const exp = text.match(/"expectedCount"\s*:\s*(\d+)/);
    if (ach && exp && Number(ach[1]) < Number(exp[1])) {
      hits.push({ achieved: Number(ach[1]), expected: Number(exp[1]), raw: `${ach[1]} / ${exp[1]}` });
    } else {
      hits.push({ achieved: null, expected: null, raw: "RED / INCOMPLETE" });
    }
  }

  const ratioRx = /(?<![\d./#-])(\d+(?:,\d{3})*)\s*(?:\/|\b(?:of|out\s+of)(?:\s+the)?\b)\s*(\d+(?:,\d{3})*)(?![\d./])/gi;
  for (const m of cleaned.matchAll(ratioRx)) {
    const idx = m.index ?? 0;
    const before = cleaned.slice(Math.max(0, idx - 40), idx);
    const after = cleaned.slice(idx + m[0].length, idx + m[0].length + 40);
    const x = parseNumberToken(m[1]);
    const y = parseNumberToken(m[2]);
    if (x === null || y === null || y < 2 || x > y || x === y) continue;
    if (m[0].includes("/") && x >= 1 && x <= 12 && y >= 1 && y <= 31 && DATE_PREP_BEFORE_RX.test(before) && !COUNT_UNIT_RX.test(after)) {
      continue;
    }
    if (NEG_COUNT_AFTER_RX.test(after)) {
      if (x === 0) continue;
      hits.push({ achieved: y - x, expected: y, raw: m[0] });
      continue;
    }
    if (strictBatchOnly && !COUNT_UNIT_RX.test(`${before} ${after}`)) {
      continue;
    }
    hits.push({ achieved: x, expected: y, raw: m[0] });
  }
  return hits;
}

const COMPLETION_CLAIM_RX =
  /\b(done|completed?|all\s+(?:\d[\d,]*\s+)?(?:tests?|checks?|parts?|apps?|items?)\s+pass(?:ed|ing)?|everything\s+(?:is\s+)?(?:working|works|verified|done|complete)|fixed\s+and\s+verified|verified\s+(?:end-to-end|live)|shipped|ready\s+(?:for|to)\s+(?:prod|ship|merge)|mission\s+accomplished)\b/i;
const NEGATED_COMPLETION_RX =
  /\b(not\s+(?:yet\s+)?(?:done|complete|completed|verified|fixed|shipped|ready)|incomplete|unfinished|still\s+failing|did\s+not\s+finish|cannot\s+claim|waiting\s+(?:for|on)|in\s+progress)\b/i;

function hasCompletionClaim(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned || !COMPLETION_CLAIM_RX.test(cleaned)) return false;
  const clauses = cleaned.split(/\n+|(?<=[.!?;])[ \t]+/).map((c) => c.trim()).filter(Boolean);
  return clauses.some((c) => COMPLETION_CLAIM_RX.test(c) && !NEGATED_COMPLETION_RX.test(c));
}

function hasLiveOutcomeReceipt(text, expectedReceiptHash = null) {
  const s = String(text || "");
  const receiptMatch = s.match(/\breceipt:([0-9a-f]{8,})/i);
  if (receiptMatch && (!expectedReceiptHash || String(expectedReceiptHash).toLowerCase().startsWith(receiptMatch[1].toLowerCase()))) {
    return true;
  }
  if (/https?:\/\/[^\s)]+|\bPR\s*#\d+|\bHTTP\s+[23]\d\d\b|\bstatus\s+[23]\d\d\b|\bPID\s+\d+|\.sock\b|\blaunchctl\b|\bGREEN\s*\/\s*VERIFIED\b|\bcommit\s+[0-9a-f]{7,}\b/i.test(s)) {
    return true;
  }
  const strippedUnitTests = s.replace(/\b\d+(?:,\d{3})*(?:\s*\/\s*\d+(?:,\d{3})*)?\s+unit\s+tests?\s+pass(?:ed|ing)?\b/gi, " ");
  if (/\b\d+(?:,\d{3})*\s*(?:\/|of(?:\s+the)?)\s*\d+(?:,\d{3})*\b/i.test(strippedUnitTests)) return true;
  if (/\b\d+(?:,\d{3})*\s+(?:apps?|parts?|items?|routes?|endpoints?|pages?|services?|hosts?|targets?|prs?|tasks?|scenarios?|records?|rows?|daemons?|checks?)\s+(?:passed|verified|certified|deployed|updated|live|active|running|restarted|merged|fixed|installed)\b/i.test(strippedUnitTests)) {
    return true;
  }
  if (/\b(?:live\s+(?:check|endpoint|service|daemon|ui|browser|app)|verified\s+on\s+(?:canary|prod|main|live)|restarted\s+daemon|installed\s+at)\b/i.test(strippedUnitTests)) {
    return true;
  }
  return false;
}

function escapeRegexLiteral(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsPromptTarget(text, target) {
  const s = String(text || "");
  const exactNum = String(target.count);
  const commaNum = target.count.toLocaleString("en-US");
  const numAlt = exactNum === commaNum ? exactNum : `(?:${exactNum}|${commaNum})`;
  const ratioRx = new RegExp(`\\b${numAlt}\\s*(?:\\/|of)\\s*${numAlt}\\b`, "i");
  const unitPat = escapeRegexLiteral(target.unit);
  const unitRx = unitPat ? new RegExp(`\\b${numAlt}\\s+${unitPat}(?=$|[^A-Za-z0-9_])`, "i") : null;
  const singular = escapeRegexLiteral(target.unit.replace(/s$/i, ""));
  const numberedAll = singular && target.count <= 10
    ? Array.from({ length: target.count }, (_, idx) => new RegExp(`\\b${singular}\\s+${idx + 1}\\b`, "i").test(s)).every(Boolean)
    : false;
  return ratioRx.test(s) || Boolean(unitRx && unitRx.test(s)) || numberedAll;
}

function normalizeScopePrefix(rawPath) {
  const raw = String(rawPath || "").replace(/\\/g, "/").trim();
  if (!raw || path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return "";
  const norm = path.posix.normalize(raw);
  if (norm === "..") return "..";
  return stripTrailingSlashes(norm);
}

function isEscapingRelativePath(rel) {
  return !rel || rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel);
}

function resolveRealRelativePath(repoRoot, file) {
  const norm = normalizeScopePrefix(file);
  if (isEscapingRelativePath(norm)) return null;
  if (!repoRoot) return norm;
  let realRoot = repoRoot;
  try {
    realRoot = fs.realpathSync(repoRoot);
  } catch {
    realRoot = path.resolve(repoRoot);
  }
  try {
    const pending = norm === "." ? [] : norm.split("/").filter(Boolean);
    let cur = realRoot;
    let symHops = 0;
    while (pending.length > 0) {
      const seg = pending.shift();
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        cur = path.dirname(cur);
        continue;
      }
      const candidate = path.resolve(cur, seg);
      let st;
      try {
        st = fs.lstatSync(candidate);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          cur = candidate;
          for (const rest of pending) {
            if (!rest || rest === ".") continue;
            cur = rest === ".." ? path.dirname(cur) : path.resolve(cur, rest);
          }
          break;
        }
        return null;
      }
      if (st.isSymbolicLink()) {
        symHops += 1;
        if (symHops > 10) return null;
        if (fs.existsSync(candidate)) {
          cur = fs.realpathSync(candidate);
          continue;
        }
        const target = fs.readlinkSync(candidate);
        const normTarget = target.replace(/\\/g, "/");
        if (path.isAbsolute(target)) {
          const parsedRoot = path.parse(target).root;
          cur = parsedRoot;
          const restTarget = target.slice(parsedRoot.length).replace(/\\/g, "/").split("/").filter(Boolean);
          pending.unshift(...restTarget);
        } else {
          cur = path.dirname(candidate);
          const relTarget = normTarget.split("/").filter((s) => s && s !== ".");
          pending.unshift(...relTarget);
        }
        continue;
      }
      cur = candidate;
    }
    const rel = path.posix.normalize(path.relative(realRoot, cur).replace(/\\/g, "/"));
    if (isEscapingRelativePath(rel)) return null;
    return rel;
  } catch {
    return null;
  }
}

export function findOutOfScopeFiles(changedFiles, scopePaths = [], repoRoot = null) {
  const allowed = (Array.isArray(scopePaths) ? scopePaths : [])
    .map(normalizeScopePrefix)
    .filter((p) => p && p !== ".." && !p.startsWith("../"));
  if (allowed.length === 0 || allowed.includes(".")) return [];
  const drifted = [];
  for (const file of changedFiles || []) {
    const rawDisplay = normalizeScopePrefix(file) || String(file || "").trim();
    const norm = resolveRealRelativePath(repoRoot, file);
    if (!norm) {
      if (rawDisplay) drifted.push(rawDisplay);
      continue;
    }
    const inScope = allowed.some((prefix) => {
      if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
      if (isTestFilePath(norm)) {
        const stem = path.posix.basename(prefix, path.posix.extname(prefix));
        const base = path.posix.basename(norm);
        const normDir = path.posix.dirname(norm);
        const prefDir = path.posix.dirname(prefix);
        if (normDir === prefDir) return true;
        if (stem && stem.length >= 2 && (base.startsWith(`${stem}.`) || base.startsWith(`${stem}_`) || base.startsWith(`${stem}-`))) {
          return true;
        }
      }
      return false;
    });
    if (!inScope) drifted.push(rawDisplay);
  }
  return drifted;
}

export function clearScopeContract({ cwd = process.cwd(), cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const state = loadRepoQualityState({ cwd, cliDir: effectiveCliDir, homeDir, env });
  const prevId = state.scopeContract?.id || null;
  state.scopeContract = null;
  saveRepoQualityState(state, { cwd, cliDir: effectiveCliDir, homeDir, env });
  return { ok: true, cleared: Boolean(prevId), previousId: prevId };
}

export function beginScopeContract({
  goal,
  scopePaths = [],
  requiredChecks = [],
  expectedCount = null,
  unit = "items",
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const state = loadRepoQualityState({ cwd, cliDir: effectiveCliDir, homeDir, env });
  const gitInfo = inspectGitDirtyState(cwd);
  const contract = {
    id: `scope-${crypto.randomBytes(6).toString("hex")}`,
    goal: String(goal || "Scoped coding task").trim(),
    scopePaths: (Array.isArray(scopePaths) ? scopePaths : [])
      .map(normalizeScopePrefix)
      .filter((p) => p && p !== ".." && !p.startsWith("../")),
    requiredChecks: (Array.isArray(requiredChecks) ? requiredChecks : [])
      .map((c) => String(c || "").trim())
      .filter(Boolean),
    expectedCount: Number.isFinite(Number(expectedCount)) && Number(expectedCount) >= 2 ? Number(expectedCount) : null,
    unit: String(unit || "items").trim() || "items",
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    baselineHeadSha: gitInfo.headSha,
    baselineDirtyHash: gitInfo.dirtyHash,
  };
  state.scopeContract = contract;
  const saved = saveRepoQualityState(state, { cwd, cliDir: effectiveCliDir, homeDir, env });
  return { ok: true, repoRoot: saved.repoRoot, contract: saved.scopeContract };
}

export function evaluateAntiScopeDrift({
  userPrompt,
  assistantText,
  turnCommandOutputs = [],
  state,
  changedFiles = [],
  repoRoot = null,
} = {}) {
  if (state?.scopeContract?.scopePaths?.length > 0 && changedFiles.length > 0) {
    const drifted = findOutOfScopeFiles(changedFiles, state.scopeContract.scopePaths, repoRoot || state?.repoRoot || null);
    if (drifted.length > 0) {
      return `[Hivra Quality Gate] Anti-Scope-Drift: modified files outside declared scope (${state.scopeContract.scopePaths.join(", ")}): ${drifted.join(", ")}. Revert out-of-scope edits or update scope with 'hivra quality receipt begin --scope ...'.`;
    }
  }

  if (state?.scopeContract?.requiredChecks?.length > 0) {
    const minAt = Math.max(Number(state.scopeContract.startedAtMs || 0), Number(state.lastEditAt || 0));
    const ran = (state.verifiedCommands || []).map((entry) =>
      typeof entry === "string"
        ? { command: entry.toLowerCase(), at: state.lastVerifyAt || 0 }
        : { command: String(entry?.command || "").toLowerCase(), at: Number(entry?.at || 0) },
    );
    const missing = state.scopeContract.requiredChecks.filter(
      (req) => !ran.some((r) => r.command.includes(req.toLowerCase()) && r.at >= minAt),
    );
    if (missing.length > 0) {
      return `[Hivra Quality Gate] Outcome-Receipt incomplete: required check(s) missing after edits: ${missing.join(", ")}.`;
    }
  }

  if (!assistantText) return null;
  const lines = String(assistantText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line1 = lines[0] || "";
  const opensIncompleteMatch = line1.match(/^INCOMPLETE:\s*(\d[\d,]*)\s*\/\s*(\d[\d,]*)/);
  const opensIncompleteGeneric = /^INCOMPLETE:\s*\S+/.test(line1);

  const promptTargets = extractPromptTargets(userPrompt || state?.lastPrompt || "");
  if (state?.scopeContract?.expectedCount && promptTargets.every((t) => t.count !== state.scopeContract.expectedCount)) {
    promptTargets.push({ count: state.scopeContract.expectedCount, unit: state.scopeContract.unit || "items" });
  }

  const assistantPartials = findPartialRatios(assistantText, { strictBatchOnly: false });
  const toolPartials = [];
  for (const out of turnCommandOutputs) {
    const rawOut = String(out || "");
    const strippedOut = rawOut
      .split(/\r?\n/)
      .filter((line) => !/^\s*[✔ℹ✖]\s/.test(line))
      .join("\n");
    const lastGreenIdx = Math.max(
      strippedOut.lastIndexOf("GREEN / VERIFIED"),
      strippedOut.lastIndexOf('"passed": true'),
      strippedOut.lastIndexOf('"passed":true'),
    );
    const relevantOut = lastGreenIdx !== -1 ? strippedOut.slice(lastGreenIdx) : strippedOut;
    for (const hit of findPartialRatios(relevantOut, { strictBatchOnly: true })) {
      if (hit.expected === null || promptTargets.length === 0 || promptTargets.some((t) => t.count === hit.expected) || /certified|apps|items|targets|goalContract/i.test(relevantOut)) {
        toolPartials.push(hit);
      }
    }
  }
  if (state?.goalContract && state.goalContract.passed === false) {
    toolPartials.push({
      achieved: state.goalContract.achievedCount ?? null,
      expected: state.goalContract.expectedCount ?? null,
      raw: "goalContract",
    });
  }

  const allPartials = [...assistantPartials, ...toolPartials];
  if (allPartials.length > 0) {
    const primary =
      allPartials.find((h) => h.expected !== null && promptTargets.some((t) => t.count === h.expected)) ||
      allPartials.find((h) => h.achieved !== null && h.expected !== null) ||
      allPartials[0];

    if (!opensIncompleteMatch && !(primary.achieved === null && opensIncompleteGeneric)) {
      const xyLabel =
        primary.achieved !== null && primary.expected !== null
          ? `${primary.achieved} / ${primary.expected}`
          : "X / Y";
      return `[Hivra Quality Gate] Anti-Scope-Drift: Partial outcome detected (${xyLabel}). Open Line 1 with "INCOMPLETE: ${xyLabel}" stating completed vs remaining outcomes, and never claim full completion.`;
    }

    const restText = assistantText.slice(assistantText.indexOf(line1) + line1.length);
    if (
      /\b(?:100%\s+(?:complete|done)|everything\s+is\s+(?:done|complete|working)|all\s+\d[\d,]*\s+(?:apps?|parts?|items?|targets?)\s+(?:are\s+)?(?:complete|certified|verified|done|passed))\b/i.test(restText) ||
      /(?:^|\n)[ \t]*(?:Done!|Complete!|Shipped!|All done!)/i.test(restText)
    ) {
      return '[Hivra Quality Gate] Anti-Scope-Drift: Response opens with "INCOMPLETE:" but contradicts it with a full-completion claim.';
    }
    return null;
  }

  if (opensIncompleteMatch || opensIncompleteGeneric) {
    return null;
  }

  if (hasCompletionClaim(assistantText)) {
    for (const target of promptTargets) {
      if (!mentionsPromptTarget(assistantText, target)) {
        return `[Hivra Quality Gate] Anti-Scope-Drift: Request targeted ${target.count} ${target.unit}, but completion claim omits outcome counts for all ${target.count} ${target.unit}.`;
      }
    }
    const activeWork =
      (state?.lastEditAt || 0) > 0 ||
      turnCommandOutputs.length > 0 ||
      promptTargets.length > 0 ||
      /\bunit\s+tests?\b/i.test(assistantText);
    if (activeWork && !hasLiveOutcomeReceipt(assistantText, state?.lastReceipt?.receiptHash || null)) {
      return '[Hivra Quality Gate] Outcome-Receipt required: report concrete live outcomes/counts or verified artifact/PR/check receipt rather than claiming completion from generic assertions or unit tests alone.';
    }
  }
  return null;
}

export function buildOutcomeReceipt({ cwd, cliDir, homeDir = os.homedir(), env = process.env, passed = true, findings = [] } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const state = loadRepoQualityState({ cwd, cliDir: effectiveCliDir, homeDir, env });
  const gitInfo = inspectGitDirtyState(cwd);
  const diffQuality = analyzeGitDiffQuality(cwd, { includeWorkingTree: true });
  const payload = {
    schema: "hivra.quality.receipt.v1",
    issuedAt: new Date().toISOString(),
    repoRoot: gitInfo.repoRoot,
    headSha: gitInfo.headSha,
    dirtyHash: gitInfo.dirtyHash,
    changedFiles: diffQuality.changedFiles,
    highRiskFiles: diffQuality.highRiskFiles,
    verifiedAfterEdit: Boolean(state.lastVerifyAt > 0 && state.lastVerifyAt >= state.lastEditAt && (state.lastFailedVerifyAt || 0) < state.lastVerifyAt),
    verifiedCommands: state.verifiedCommands.slice(-10).map((c) => (typeof c === "string" ? c : c.command)),
    reviewCountSinceEdit: state.reviewCountSinceEdit || 0,
    scopeContractId: state.scopeContract?.id || null,
    passed: Boolean(passed),
    findings,
  };
  const receiptHash = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const receipt = { ...payload, receiptHash };
  state.lastReceipt = receipt;
  saveRepoQualityState(state, { cwd, cliDir: effectiveCliDir, homeDir, env });
  return receipt;
}

function gateIsActive(resolvedMode, gateId) {
  if (!resolvedMode.featureEnabled || resolvedMode.effectiveMode === "off") return false;
  if (resolvedMode.gates?.[gateId] === false) return false;
  if (resolvedMode.effectiveMode === "coexist" && resolvedMode.coveredGatesByExternal?.[gateId]) {
    return false;
  }
  return true;
}

export function evaluatePreCommitQualityGate({
  command,
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  resolvedMode,
  transcriptText = "",
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const modeInfo = resolvedMode || resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  if (!modeInfo.featureEnabled || modeInfo.effectiveMode === "off") {
    return { blocked: false, issues: [], warnings: [], yielded: true };
  }

  const ctx = extractCommitContext(command, cwd, homeDir);
  let state = loadRepoQualityState({ cwd: ctx.effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  const gitDirty = inspectGitDirtyState(ctx.effectiveCwd);
  if (gitDirty.isGitRepo) {
    state = reconcileHeadEpoch(state, gitDirty.headSha, { cwd: ctx.effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  }
  const includeWorkingTree = ctx.usesCommitAll || ctx.chainsAddAll || ctx.chainsGitAdd || ctx.hasPositionalPaths;
  const diff = analyzeGitDiffQuality(ctx.effectiveCwd, { includeWorkingTree });
  const issues = [];
  const warnings = [];

  if (gateIsActive(modeInfo, "anti-test-cheat")) {
    for (const del of diff.deletedTestFiles) {
      issues.push(`Deleted test file '${del}' without adding a replacement test.`);
    }
    for (const rem of diff.removedTestCases) {
      issues.push(`Net removed test cases in '${rem.file}' (${rem.removed} removed vs ${rem.added} added).`);
    }
    for (const sk of diff.skippedTests.slice(0, 5)) {
      issues.push(`Skipped/focused test added in ${sk.file}: ${sk.line}`);
    }
  }

  if (gateIsActive(modeInfo, "suppression-guard")) {
    for (const sup of diff.bareSuppressions.slice(0, 5)) {
      issues.push(`Bare suppression in ${sup.file} (${sup.issue}): ${sup.line}`);
    }
  }

  if (gateIsActive(modeInfo, "blast-radius")) {
    for (const slop of diff.slopComments.slice(0, 5)) {
      issues.push(`Comment slop in ${slop.file} (${slop.issue}): ${slop.line}`);
    }
    if (diff.changedSourceFiles.length >= 2 && (state.lastBlastRadiusAt || 0) < state.lastEditAt) {
      warnings.push("Verify caller blast radius across modified modules before committing.");
    }
  }

  if (gateIsActive(modeInfo, "static-checks")) {
    const candidateFiles = diff.changedFiles.length > 0 ? diff.changedFiles : [];
    const staticErrors = runFastStaticChecks(diff.repoRoot, candidateFiles, { homeDir, env });
    issues.push(...staticErrors);
  }

  if (gateIsActive(modeInfo, "pre-commit-gate")) {
    const hasEdits = state.lastEditAt > 0 || diff.changedSourceFiles.length > 0;
    const failedVerifyPending = (state.lastFailedVerifyAt || 0) >= state.lastVerifyAt && state.lastFailedVerifyAt > 0;
    const verifiedCurrentHash =
      state.lastVerifiedDirtyHash &&
      gitDirty.dirtyHash &&
      state.lastVerifiedDirtyHash === gitDirty.dirtyHash &&
      state.lastVerifyAt >= state.lastEditAt &&
      !failedVerifyPending;
    const hashMismatch = diff.changedSourceFiles.length > 0 && state.lastVerifiedDirtyHash !== gitDirty.dirtyHash;
    const unverifiedEdits =
      hasEdits &&
      !verifiedCurrentHash &&
      (state.lastVerifyAt === 0 || state.lastVerifyAt < state.lastEditAt || failedVerifyPending || hashMismatch);
    if (unverifiedEdits) {
      issues.push("No passing test, lint, or typecheck run recorded after your latest edits. Run verification (or `hivra quality check --run \"<test-cmd>\"`) before committing.");
    }
  }

  if (gateIsActive(modeInfo, "high-risk-review")) {
    const combinedSources = Array.from(new Set([...diff.changedSourceFiles, ...state.editedSinceReview.filter(isSourcePath)]));
    const highRiskTouched = Array.from(new Set([...diff.highRiskFiles, ...state.editedSinceReview.filter(isHighRiskFilePath)]));
    const needsReview = combinedSources.length >= 4 || highRiskTouched.length > 0;
    const transcriptHasReview =
      /"invoke_subagent"/.test(transcriptText) &&
      /(?:research|comment-sicko|review|interrogate)/i.test(transcriptText);
    const latestChangeTs = state.lastEditAt || 1;
    if (needsReview && (state.reviewCountSinceEdit || 0) < 1 && state.lastReviewAt < latestChangeTs && !transcriptHasReview) {
      const why = highRiskTouched.length > 0
        ? `high-risk file(s): ${highRiskTouched.join(", ")}`
        : `${combinedSources.length} source files changed`;
      issues.push(`High-risk / multi-file change (${why}) requires fresh adversarial review before commit (run independent reviewers or record review with 'hivra quality check --mark-reviewed').`);
    }
  }

  if (gateIsActive(modeInfo, "outcome-receipts")) {
    const driftMsg = evaluateAntiScopeDrift({
      userPrompt: state.lastPrompt,
      assistantText: "",
      state,
      changedFiles: diff.changedFiles,
      repoRoot: diff.repoRoot,
    });
    if (driftMsg) issues.push(driftMsg);
  }

  return {
    blocked: issues.length > 0,
    issues,
    warnings,
    diff,
  };
}

export function evaluateStopQualityGate({
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  stdinPayload = {},
  resolvedMode,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const modeInfo = resolvedMode || resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  if (!modeInfo.featureEnabled || modeInfo.effectiveMode === "off") {
    return { blocked: false, issues: [], yielded: true };
  }

  const effectiveCwd = typeof stdinPayload?.cwd === "string" && stdinPayload.cwd.trim() ? stdinPayload.cwd.trim() : cwd;
  let state = loadRepoQualityState({ cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  const gitDirty = inspectGitDirtyState(effectiveCwd);
  if (gitDirty.isGitRepo) {
    state = reconcileHeadEpoch(state, gitDirty.headSha, { cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
  }
  const diff = analyzeGitDiffQuality(effectiveCwd, { includeWorkingTree: true });
  const issues = [];

  const assistantText = String(
    stdinPayload?.last_assistant_message ||
      stdinPayload?.lastAssistantMessage ||
      stdinPayload?.response ||
      stdinPayload?.assistantMessage ||
      "",
  ).trim();
  const userPrompt = String(
    stdinPayload?.last_user_input ||
      stdinPayload?.lastUserInput ||
      stdinPayload?.userPrompt ||
      state.lastPrompt ||
      "",
  ).trim();

  if (gateIsActive(modeInfo, "verify-before-stop")) {
    const failedVerifyPending = (state.lastFailedVerifyAt || 0) >= state.lastVerifyAt && state.lastFailedVerifyAt > 0;
    const hashDrift =
      diff.changedSourceFiles.length > 0 &&
      state.lastVerifiedDirtyHash !== gitDirty.dirtyHash &&
      state.lastEditAt > 0;
    const unverifiedEdits =
      (state.lastEditAt > 0 && (state.lastVerifyAt === 0 || state.lastVerifyAt < state.lastEditAt)) ||
      failedVerifyPending ||
      hashDrift;
    if (unverifiedEdits) {
      issues.push(
        "[Hivra Stop Gate] Code was modified without a passing verification run after the latest edit. Run real tests/lint/build and verify before concluding.",
      );
    }
  }

  if (gateIsActive(modeInfo, "high-risk-review") && (state.lastEditAt > 0 || diff.changedSourceFiles.length >= 4 || diff.highRiskFiles.length > 0)) {
    const combinedSources = Array.from(new Set([...diff.changedSourceFiles, ...state.editedSinceReview.filter(isSourcePath)]));
    const highRiskPending =
      state.newHighRiskSinceReview === true ||
      diff.highRiskFiles.length > 0 ||
      state.editedSinceReview.some(isHighRiskFilePath);
    const needsReview = combinedSources.length >= 4 || highRiskPending;
    const latestChangeTs = state.lastEditAt || 1;
    if (needsReview && (state.reviewCountSinceEdit || 0) < 1 && state.lastReviewAt < latestChangeTs) {
      issues.push(
        `[Hivra Stop Gate] ${combinedSources.length} source file(s)${diff.highRiskFiles.length > 0 ? ` (including high-risk: ${diff.highRiskFiles.join(", ")})` : ""} changed without fresh adversarial review. Run 2 parallel read-only reviewers, fix real findings, and re-verify.`,
      );
    }
  }

  const outcomeEnabled = modeInfo.gates?.["outcome-receipts"] !== false;
  if (outcomeEnabled) {
    const inCoexistWithPstack =
      modeInfo.effectiveMode === "coexist" &&
      modeInfo.externalSystems?.some((s) => s.id === "pstack-quality") &&
      Boolean(modeInfo.coveredGatesByExternal?.["verify-before-stop"]);
    const driftMsg = inCoexistWithPstack
      ? evaluateAntiScopeDrift({
          userPrompt: "",
          assistantText: "",
          state,
          changedFiles: diff.changedFiles,
          repoRoot: diff.repoRoot,
        })
      : evaluateAntiScopeDrift({
          userPrompt,
          assistantText,
          turnCommandOutputs: Array.isArray(stdinPayload?.toolOutputs) ? stdinPayload.toolOutputs : [],
          state,
          changedFiles: diff.changedFiles,
          repoRoot: diff.repoRoot,
        });
    if (driftMsg) issues.push(driftMsg);
  }

  return {
    blocked: issues.length > 0,
    issues,
  };
}

/**
 * Main lifecycle entry invoked from runAgentHook for session prompts, PreToolUse, PostToolUse, and Stop.
 */
export function evaluateQualityHook({
  event = "working",
  stdinPayload = {},
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const effectiveCwd = typeof stdinPayload?.cwd === "string" && stdinPayload.cwd.trim() ? stdinPayload.cwd.trim() : cwd;
  const modeInfo = resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd: effectiveCwd, env });

  if (!modeInfo.featureEnabled || modeInfo.effectiveMode === "off") {
    return {
      active: false,
      effectiveMode: "off",
      blocking: false,
      denyPreTool: false,
      context: null,
      reason: null,
      coexistingWith: modeInfo.externalSystems.map((s) => s.label),
    };
  }

  if (event === "prompt") {
    const promptText = String(stdinPayload?.prompt || stdinPayload?.user_message || stdinPayload?.userMessage || "").trim();
    if (promptText) {
      const state = loadRepoQualityState({ cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
      state.lastPrompt = promptText.slice(0, 2000);
      state.lastPromptAt = Date.now();
      saveRepoQualityState(state, { cwd: effectiveCwd, cliDir: effectiveCliDir, homeDir, env });
    }
    if (!gateIsActive(modeInfo, "playbook-routing")) {
      return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null, yieldedTo: modeInfo.coveredGatesByExternal?.["playbook-routing"] || null };
    }
    const route = classifyTaskPlaybooks(promptText);
    if (!route) {
      return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
    }
    const context = [
      `[HIVRA QUALITY PLAYBOOK] Matched: ${route.playbooks.join(", ")}`,
      ...route.directives.map((d) => `- ${d}`),
      "- Non-negotiables: never delete/skip tests or add bare suppressions (@ts-ignore, eslint-disable, # type: ignore, # noqa); verify with real runs after the last edit.",
    ].join("\n");
    return {
      active: true,
      effectiveMode: modeInfo.effectiveMode,
      blocking: false,
      denyPreTool: false,
      context,
      reason: null,
      playbooks: route.playbooks,
    };
  }

  if (event === "post-tool") {
    recordQualityToolEvidence({
      cwd: effectiveCwd,
      cliDir: effectiveCliDir,
      homeDir,
      env,
      stdinPayload,
      isPostTool: true,
    });
    return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
  }

  if (event === "working") {
    const { name, input } = extractToolNameAndInput(stdinPayload);
    const codemodeShellCmds =
      name === "call_mcp_tool" && input?.ServerName === "codemode" && input?.ToolName === "execute" && input?.Arguments?.dryRun !== true
        ? extractCodemodeShellCommands(input?.Arguments?.code).map((c) => c.cmd)
        : [];
    const isShellTool = ["bash", "run_command", "shell", "exec", "exec_command", "terminal", "command"].includes(name);
    const directCmd = isShellTool ? extractCommandString(input, stdinPayload) : "";
    const commitCmd = isShellTool && isGitCommitCommand(directCmd)
      ? directCmd
      : codemodeShellCmds.find((c) => isGitCommitCommand(c)) || null;
    const gateCwd = (input?.Arguments?.cwd && String(input.Arguments.cwd).trim()) || effectiveCwd;

    if (commitCmd) {
      const gate = evaluatePreCommitQualityGate({
        command: commitCmd,
        cwd: gateCwd,
        cliDir: effectiveCliDir,
        homeDir,
        env,
        resolvedMode: modeInfo,
      });
      if (gate.blocked) {
        const reason = [
          "[HIVRA QUALITY PRE-COMMIT GATE BLOCKED]",
          ...gate.issues.map((i) => `- ${i}`),
        ].join("\n");
        return {
          active: true,
          effectiveMode: modeInfo.effectiveMode,
          blocking: true,
          denyPreTool: true,
          context: reason,
          reason,
        };
      }
      if (gate.warnings.length > 0) {
        return {
          active: true,
          effectiveMode: modeInfo.effectiveMode,
          blocking: false,
          denyPreTool: false,
          context: `[HIVRA QUALITY BLAST-RADIUS] ${gate.warnings.join(" ")}`,
          reason: null,
        };
      }
      return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
    }

    recordQualityToolEvidence({
      cwd: effectiveCwd,
      cliDir: effectiveCliDir,
      homeDir,
      env,
      stdinPayload,
      isPostTool: false,
    });
    return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
  }

  if (event === "done") {
    if (
      stdinPayload?.stop_hook_active === true ||
      stdinPayload?.stop_hook_active === "true" ||
      stdinPayload?.continuationActive === true ||
      stdinPayload?.continuation_active === true ||
      Number(stdinPayload?.loop_count || 0) > 0
    ) {
      return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
    }
    const stopGate = evaluateStopQualityGate({
      cwd: effectiveCwd,
      cliDir: effectiveCliDir,
      homeDir,
      env,
      stdinPayload,
      resolvedMode: modeInfo,
    });
    if (stopGate.blocked) {
      const reason = stopGate.issues.join("\n");
      return {
        active: true,
        effectiveMode: modeInfo.effectiveMode,
        blocking: true,
        denyPreTool: false,
        context: reason,
        reason,
      };
    }
  }

  return { active: true, effectiveMode: modeInfo.effectiveMode, blocking: false, denyPreTool: false, context: null, reason: null };
}

export function runRepoQualityChecks({
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  stagedOnly = false,
  markReviewed = false,
  reviewNote = "",
  verifyCommand = "",
  markVerified = false,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const modeInfo = resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  const repoRoot = resolveGitRootSafe(cwd);
  let state = loadRepoQualityState({ cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
  const initGit = inspectGitDirtyState(repoRoot);
  if (initGit.isGitRepo) {
    state = reconcileHeadEpoch(state, initGit.headSha, { cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
  }
  const findings = [];

  const verifyCommands = Array.isArray(verifyCommand)
    ? verifyCommand.map((c) => String(c || "").trim()).filter(Boolean)
    : typeof verifyCommand === "string" && verifyCommand.trim()
      ? [verifyCommand.trim()]
      : [];

  if (verifyCommands.length > 0) {
    const spawnEnv = { ...(env || process.env) };
    delete spawnEnv.NODE_TEST_CONTEXT;
    for (const cmd of verifyCommands) {
      const res = spawnSync(cmd, {
        cwd: repoRoot,
        shell: true,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120_000,
      });
      if (res.status !== 0) {
        state.lastFailedVerifyAt = nextStateTimestamp(state);
        saveRepoQualityState(state, { cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
        findings.push(`Verification command failed (exit ${res.status ?? 1}): ${cmd}`);
        const receipt = buildOutcomeReceipt({ cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env, passed: false, findings });
        return { ok: false, repoRoot, effectiveMode: modeInfo.effectiveMode, changedFiles: [], highRiskFiles: [], findings, receipt };
      }
      const gitInfo = inspectGitDirtyState(repoRoot);
      state.lastVerifyAt = nextStateTimestamp(state);
      state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
      state.verifiedCommands.push({
        command: cmd.slice(0, 400),
        at: state.lastVerifyAt,
        dirtyHash: gitInfo.dirtyHash,
      });
      state.verifiedCommands = state.verifiedCommands.slice(-25);
      state = saveRepoQualityState(state, { cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
    }
  } else if (markVerified) {
    const gitInfo = inspectGitDirtyState(repoRoot);
    state.lastVerifyAt = nextStateTimestamp(state);
    state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
    state.verifiedCommands.push({
      command: "manual:verified",
      at: state.lastVerifyAt,
      dirtyHash: gitInfo.dirtyHash,
    });
    state.verifiedCommands = state.verifiedCommands.slice(-25);
    state = saveRepoQualityState(state, { cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
  }

  if (markReviewed) {
    const gitInfo = inspectGitDirtyState(repoRoot);
    state.lastReviewAt = nextStateTimestamp(state);
    state.reviewCount = (state.reviewCount || 0) + 1;
    state.reviewCountSinceEdit = (state.reviewCountSinceEdit || 0) + 1;
    const coveredPaths = new Set([
      ...state.editedPaths,
      ...(gitInfo.isGitRepo ? gitInfo.dirtyFiles.filter(isSourcePath) : []),
    ]);
    for (const ep of coveredPaths) {
      if (!state.reviewedPaths.includes(ep)) state.reviewedPaths.push(ep);
    }
    state.reviewedPaths = state.reviewedPaths.slice(-100);
    state.editedSinceReview = [];
    state.newHighRiskSinceReview = false;
    if (reviewNote) {
      state.verifiedCommands.push({ command: `review:${String(reviewNote).slice(0, 80)}`, at: state.lastReviewAt, dirtyHash: null });
    }
    state = saveRepoQualityState(state, { cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env });
  }

  const diff = analyzeGitDiffQuality(repoRoot, { includeWorkingTree: !stagedOnly });
  if (modeInfo.gates?.["anti-test-cheat"] !== false) {
    for (const del of diff.deletedTestFiles) findings.push(`Deleted test file: ${del}`);
    for (const rem of diff.removedTestCases) findings.push(`Net removed test cases in ${rem.file} (${rem.removed} removed vs ${rem.added} added)`);
    for (const sk of diff.skippedTests) findings.push(`Skipped/focused test in ${sk.file}: ${sk.line}`);
  }
  if (modeInfo.gates?.["suppression-guard"] !== false) {
    for (const sup of diff.bareSuppressions) findings.push(`Bare suppression in ${sup.file} (${sup.issue}): ${sup.line}`);
  }
  if (modeInfo.gates?.["blast-radius"] !== false) {
    for (const slop of diff.slopComments) findings.push(`Comment slop in ${slop.file} (${slop.issue}): ${slop.line}`);
  }
  if (modeInfo.gates?.["static-checks"] !== false && diff.changedFiles.length > 0) {
    findings.push(...runFastStaticChecks(diff.repoRoot, diff.changedFiles, { homeDir, env }));
  }
  if (modeInfo.gates?.["outcome-receipts"] !== false) {
    const driftMsg = evaluateAntiScopeDrift({
      userPrompt: state.lastPrompt,
      assistantText: "",
      state,
      changedFiles: diff.changedFiles,
      repoRoot: diff.repoRoot,
    });
    if (driftMsg) findings.push(driftMsg);
  }

  const ok = findings.length === 0;
  const receipt = buildOutcomeReceipt({ cwd: repoRoot, cliDir: effectiveCliDir, homeDir, env, passed: ok, findings });
  return {
    ok,
    repoRoot,
    effectiveMode: modeInfo.effectiveMode,
    changedFiles: diff.changedFiles,
    highRiskFiles: diff.highRiskFiles,
    findings,
    receipt,
  };
}

export function recordExternalVerification({
  cwd = process.cwd(),
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  command = "hivra checkpoint",
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  let state = loadRepoQualityState({ cwd, cliDir: effectiveCliDir, homeDir, env });
  const gitInfo = inspectGitDirtyState(cwd);
  if (gitInfo.isGitRepo) {
    state = reconcileHeadEpoch(state, gitInfo.headSha, { cwd, cliDir: effectiveCliDir, homeDir, env });
  }
  state.lastVerifyAt = nextStateTimestamp(state);
  state.lastVerifiedDirtyHash = gitInfo.dirtyHash;
  const cmdLabel = String(command || "hivra checkpoint").slice(0, 400);
  state.verifiedCommands.push({ command: cmdLabel, at: state.lastVerifyAt, dirtyHash: gitInfo.dirtyHash });
  state.verifiedCommands = state.verifiedCommands.slice(-25);
  return saveRepoQualityState(state, { cwd, cliDir: effectiveCliDir, homeDir, env });
}

export function getQualityStatus({ cliDir, homeDir = os.homedir(), cwd = process.cwd(), env = process.env } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const modeInfo = resolveEffectiveQualityMode({ cliDir: effectiveCliDir, homeDir, cwd, env });
  const repoState = loadRepoQualityState({ cwd, cliDir: effectiveCliDir, homeDir, env });
  return {
    configPath: qualityEngineConfigPath(effectiveCliDir),
    statePath: repoState.statePath,
    featureEnabled: modeInfo.featureEnabled,
    qualityMode: modeInfo.configuredMode,
    effectiveMode: modeInfo.effectiveMode,
    externalSystems: modeInfo.externalSystems,
    coexistingWith: modeInfo.externalSystems.map((s) => s.label),
    gates: QUALITY_GATES.map((meta) => {
      const userEnabled = modeInfo.gates?.[meta.id] !== false;
      const yieldedTo = modeInfo.effectiveMode === "coexist" ? modeInfo.coveredGatesByExternal?.[meta.id] || null : null;
      return {
        ...meta,
        enabled: userEnabled,
        active: Boolean(modeInfo.featureEnabled && modeInfo.effectiveMode !== "off" && userEnabled && !yieldedTo),
        yieldedTo,
      };
    }),
    repoState: {
      repoRoot: repoState.repoRoot,
      lastEditAt: repoState.lastEditAt,
      lastVerifyAt: repoState.lastVerifyAt,
      lastReviewAt: repoState.lastReviewAt,
      editedSinceReview: repoState.editedSinceReview,
      touchedHighRisk: repoState.touchedHighRisk,
      verifiedCommands: repoState.verifiedCommands.slice(-5).map((c) => (typeof c === "string" ? c : c.command)),
      scopeContract: repoState.scopeContract,
      lastReceipt: repoState.lastReceipt,
    },
  };
}
