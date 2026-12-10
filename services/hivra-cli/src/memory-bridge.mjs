import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isFeatureEnabled } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { inspectCommandForCheats } from "./accountability/diff-audit.mjs";
import { isNoopVerificationCommand, parseTestCounts, saveEvidenceReceipt } from "./accountability/evidence.mjs";
import { captureBuildStamp, verifyQaReceipt } from "./qa/receipt.mjs";
import { callTool, joinWithNonce } from "../../hivra-agent-link/src/gateway-client.mjs";
import { loadConfig, resolveStateDir } from "../../hivra-agent-link/src/key-store.mjs";
import {
  detectLocalGbrain,
  installLocalGbrain,
  loadMemoryEngineConfig,
  queryLocalGbrain,
  resolveEffectiveMemoryMode,
  runLocalGbrainDoctor,
  setLocalMemoryEngine,
  setLocalMemoryMode,
  syncLocalMemoryToGbrain,
} from "./local-gbrain.mjs";
import {
  buildLocalMemoryBrief,
  createVerifiedCheckpoint,
  sanitizeMemorySlug,
  forgetLocalMemory,
  getLocalMemoryStats,
  listLocalMemoryPages,
  readLocalMemoryPage,
  recallLocalMemory,
  rememberLocalMemory,
  resolveLocalMemoryDir,
} from "./local-memory.mjs";
import { runLocalMemoryBackfill } from "./memory-backfill.mjs";

export {
  scrubSecretsFromText,
  loadConfig as loadBrainLinkConfig,
  resolveStateDir as resolveBrainStateDir,
  resolveLocalMemoryDir,
};

function extractTextFromMcpResponse(resp) {
  if (resp?.error) {
    const msg = resp.error.message || JSON.stringify(resp.error);
    return { text: `Error: ${msg}`, isError: true };
  }
  const result = resp?.result;
  if (!result) {
    return { text: "Shared memory is currently unavailable.", isError: true };
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  return { text, isError: Boolean(result.isError) };
}

export function resolveScopedBrainDir(brainStateDir, homeDir, env = process.env) {
  if (brainStateDir) return resolveStateDir(brainStateDir);
  if (env?.HIVRA_BRAIN_LINK_DIR && String(env.HIVRA_BRAIN_LINK_DIR).trim()) {
    return path.resolve(String(env.HIVRA_BRAIN_LINK_DIR).trim());
  }
  if (homeDir && path.resolve(homeDir) !== path.resolve(os.homedir())) {
    const primary = path.join(homeDir, ".hivra", "brain-link");
    const legacyAlt = path.join(homeDir, ".config", "hivra", "brain-link");
    return fs.existsSync(legacyAlt) && !fs.existsSync(primary) ? legacyAlt : primary;
  }
  return resolveStateDir();
}

export function getSharedMemoryLocalStatus({
  brainStateDir,
  localMemoryDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const cfg = loadConfig(dir);
  const localStats = getLocalMemoryStats({ localMemoryDir, homeDir, env });
  const engineCfg = loadMemoryEngineConfig(effectiveCliDir);
  const coexistence = resolveEffectiveMemoryMode({ cliDir: effectiveCliDir, homeDir, env });
  return {
    enrolled: Boolean(cfg),
    cloudEnrolled: Boolean(cfg),
    localEnabled: coexistence.effectiveMode !== "off",
    memoryMode: coexistence.configuredMode,
    effectiveMemoryMode: coexistence.effectiveMode,
    externalMemorySystems: coexistence.externalSystems,
    localEngine: engineCfg.localEngine,
    gbrainMode: engineCfg.gbrainMode,
    gbrainManaged: engineCfg.managedByHivra,
    local: localStats,
    stateDir: dir,
    config: cfg || null,
    gatewayUrl: cfg?.gatewayUrl || null,
    orgId: cfg?.orgId || null,
    principalId: cfg?.principalId || null,
    joinedAt: cfg?.joinedAt || null,
  };
}

export function briefCachePath(brainStateDir) {
  return path.join(resolveStateDir(brainStateDir), "brief-cache.json");
}

export function readBriefCache(brainStateDir) {
  try {
    const file = briefCachePath(brainStateDir);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof parsed?.text === "string" && parsed.text.trim() && Number.isFinite(parsed?.cachedAtMs)) {
      return { text: parsed.text.trim(), cachedAtMs: Number(parsed.cachedAtMs) };
    }
  } catch {
    // Ignore corrupt cache file.
  }
  return null;
}

export function writeBriefCache(brainStateDir, text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return;
  try {
    const file = briefCachePath(brainStateDir);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ text: cleaned, cachedAtMs: Date.now() })}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
    fs.renameSync(tmp, file);
  } catch {
    // Cache writes are strictly best-effort.
  }
}

export function invalidateBriefCache(brainStateDir) {
  try {
    const file = briefCachePath(brainStateDir);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // Ignore unlink errors.
  }
}

async function fetchCloudBriefSafe({
  dir,
  timeoutMs = 1500,
  freshTtlMs = 90_000,
  offlineMaxAgeMs = 24 * 3600_000,
  allowStaleCache = false,
  fetchImpl = globalThis.fetch,
}) {
  const cfg = loadConfig(dir);
  if (!cfg) return null;

  const cached = readBriefCache(dir);
  const now = Date.now();
  if (cached && freshTtlMs > 0 && now - cached.cachedAtMs < freshTtlMs) {
    return cached.text;
  }
  if (allowStaleCache && cached && now - cached.cachedAtMs <= offlineMaxAgeMs) {
    return cached.text;
  }

  try {
    const resp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: {},
      fetchImpl,
      timeoutMs,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError && extracted.text.trim()) {
      const freshText = extracted.text.trim();
      writeBriefCache(dir, freshText);
      return freshText;
    }
  } catch {
    // Fall through to offline cache fallback below.
  }

  if (cached && now - cached.cachedAtMs <= offlineMaxAgeMs) {
    return `${cached.text}\n\n[Offline cache — showing last synced Shared Memory brief]`;
  }
  return null;
}

export async function getMemoryBriefSafe({
  brainStateDir,
  localMemoryDir,
  cliDir,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
  timeoutMs = 1500,
  freshTtlMs = 90_000,
  offlineMaxAgeMs = 24 * 3600_000,
  allowStaleCache = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  if (!isFeatureEnabled("shared-memory", effectiveCliDir)) {
    return null;
  }
  const coexistence = resolveEffectiveMemoryMode({ cliDir: effectiveCliDir, homeDir, env });
  if (coexistence.effectiveMode === "off") {
    return null;
  }
  const resolvedLocal =
    localMemoryDir !== undefined
      ? localMemoryDir
      : brainStateDir && !env?.HIVRA_LOCAL_MEMORY_DIR
        ? path.join(dir, "local-memory")
        : undefined;

  const [localBrief, cloudBrief] = await Promise.all([
    Promise.resolve(buildLocalMemoryBrief({ cwd, coexistence, localMemoryDir: resolvedLocal, homeDir, env })),
    fetchCloudBriefSafe({ dir, timeoutMs, freshTtlMs, offlineMaxAgeMs, allowStaleCache, fetchImpl }),
  ]);

  if (localBrief && cloudBrief) {
    return `${localBrief}\n\n${cloudBrief}`;
  }
  return localBrief || cloudBrief || null;
}

export function computeCloudSyncFingerprint(meta) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        contentSha256: meta?.contentSha256 || "",
        title: meta?.title || "",
        pinned: Boolean(meta?.pinned),
        tags: Array.isArray(meta?.tags) ? [...meta.tags].sort() : [],
      }),
      "utf8",
    )
    .digest("hex");
}

export async function syncLocalMemoryToCloud({
  brainStateDir,
  localMemoryDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  dryRun = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  if (!isFeatureEnabled("shared-memory", effectiveCliDir)) {
    return { ok: false, disabled: "shared-memory", error: "Shared Memory feature is disabled (`hivra features enable shared-memory`)." };
  }
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const cfg = loadConfig(dir);
  if (!cfg) {
    return {
      ok: false,
      cloudEnrolled: false,
      error: "Cloud Shared Memory is not enabled yet. Enable it with 1 click in Hivra Desktop or run `hivra setup --accept-memory-consent`.",
    };
  }

  const resolvedLocal = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const pages = listLocalMemoryPages({ limit: 5000, localMemoryDir: resolvedLocal, homeDir, env });
  const syncStatePath = path.join(resolvedLocal, "cloud-sync-state.json");
  let syncedHashes = {};
  if (fs.existsSync(syncStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(syncStatePath, "utf8"));
      if (parsed?.hashes && typeof parsed.hashes === "object") syncedHashes = parsed.hashes;
    } catch {
      syncedHashes = {};
    }
  }
  const activeSlugs = new Set(pages.map((p) => p.slug));
  for (const k of Object.keys(syncedHashes)) {
    if (!activeSlugs.has(k)) delete syncedHashes[k];
  }

  let uploaded = 0;
  let skipped = 0;
  let pending = 0;
  const failures = [];

  for (const meta of pages) {
    const fingerprint = computeCloudSyncFingerprint(meta);
    if (syncedHashes[meta.slug] === fingerprint) {
      skipped += 1;
      continue;
    }
    let page = null;
    try {
      page = readLocalMemoryPage({ slug: meta.slug, localMemoryDir: resolvedLocal, homeDir, env });
    } catch {
      continue;
    }
    if (!page) continue;
    if (dryRun) {
      pending += 1;
      continue;
    }
    try {
      const resp = await callTool({
        stateDir: dir,
        name: "memory_remember",
        arguments: {
          title: scrubSecretsFromText(page.title),
          slug: page.slug,
          content: scrubSecretsFromText(page.content),
          mode: "replace",
          pinned: Boolean(page.pinned),
          tags: Array.isArray(page.tags) ? page.tags : [],
        },
        fetchImpl,
        timeoutMs: 8000,
      });
      const extracted = extractTextFromMcpResponse(resp);
      if (extracted.isError) {
        failures.push({ slug: page.slug, error: extracted.text });
      } else {
        syncedHashes[page.slug] = computeCloudSyncFingerprint(page);
        uploaded += 1;
      }
    } catch (err) {
      failures.push({ slug: page.slug, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (!dryRun) {
    writeJsonAtomic(syncStatePath, { version: 1, updatedAt: new Date().toISOString(), hashes: syncedHashes });
    if (uploaded > 0) invalidateBriefCache(dir);
  }

  return {
    ok: failures.length === 0,
    dryRun,
    cloudEnrolled: true,
    totalLocalPages: pages.length,
    uploaded,
    pending,
    skipped,
    failed: failures.length,
    failures,
    text: dryRun
      ? `DRY RUN  Cloud sync preview: ${pending} page(s) to upload, ${skipped} unchanged.`
      : `Cloud sync complete: ${uploaded} uploaded, ${skipped} unchanged, ${failures.length} failed (encrypted Hivra Cloud).`,
  };
}

export async function autoEnrollSharedMemory({
  hubClient,
  brainStateDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  label = `${os.hostname()} (hivra)`,
  clientKind = "local_cli",
  acceptConsent = false,
  syncLocal = true,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const enrollment = await hubClient.autoEnrollSharedMemory({
    label,
    clientKind,
    acceptConsent,
  });

  if (enrollment?.code === "consent_required") {
    return {
      ok: false,
      consentRequired: true,
      consentVersion: enrollment.consentVersion,
      disclosure: enrollment.disclosure,
      error: enrollment.error || "Shared Memory consent required.",
    };
  }

  const joined = await joinWithNonce({
    gatewayUrl: enrollment.gatewayUrl,
    orgId: enrollment.orgId,
    principalId: enrollment.principalId,
    nonce: enrollment.joinNonce,
    stateDir: dir,
    fetchImpl,
  });

  let briefVerified = false;
  try {
    const briefResp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: {},
      fetchImpl,
      timeoutMs: 4000,
    });
    briefVerified = !briefResp?.error && !briefResp?.result?.isError;
  } catch {
    briefVerified = false;
  }

  let localSync = null;
  if (syncLocal) {
    localSync = await syncLocalMemoryToCloud({
      brainStateDir: dir,
      localMemoryDir,
      homeDir,
      env,
      fetchImpl,
    }).catch(() => null);
  }

  return {
    ok: true,
    reused: Boolean(enrollment.reused),
    orgId: enrollment.orgId,
    principalId: enrollment.principalId,
    gatewayUrl: enrollment.gatewayUrl,
    label: enrollment.label,
    clientKind: enrollment.clientKind,
    stateDir: dir,
    briefVerified,
    localSync,
    joined,
  };
}

function parseCsvFlag(raw) {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function writeJsonAtomic(filePath, value) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
  }
}

export function updateCloudSyncHash(localDir, slug, contentSha256) {
  if (!localDir || !slug) return;
  const syncStatePath = path.join(localDir, "cloud-sync-state.json");
  let hashes = {};
  if (fs.existsSync(syncStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(syncStatePath, "utf8"));
      if (parsed?.hashes && typeof parsed.hashes === "object") hashes = { ...parsed.hashes };
    } catch {
      hashes = {};
    }
  }
  if (contentSha256) {
    hashes[slug] = contentSha256;
  } else {
    delete hashes[slug];
  }
  writeJsonAtomic(syncStatePath, { version: 1, updatedAt: new Date().toISOString(), hashes });
}

function parseListFlag(raw, { allowSemicolonSplit = true } = {}) {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof raw !== "string" || !raw.trim()) return [];
  const sep = allowSemicolonSplit ? /[;\n]/ : /\n/;
  return raw
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatRecallHits(hits, gbrainBlock = null) {
  const lines = [];
  if (hits.length > 0) {
    lines.push(`Found ${hits.length} local memory match(es):`);
    for (const h of hits) {
      const badge = h.trust === "verified" ? "[VERIFIED]" : "[NOTE]";
      lines.push(`- ${badge} **${h.title}** (\`${h.slug}\`)${h.headSha ? ` @ ${h.headSha}` : ""}: ${h.snippet}`);
    }
  }
  if (gbrainBlock?.text) {
    lines.push("", "[Managed Local gbrain Matches]", gbrainBlock.text);
  }
  if (lines.length === 0) {
    return "No matching memories found.";
  }
  return lines.join("\n");
}

const VALID_HANDOFF_STATUSES = new Set(["open", "in_progress", "blocked", "done"]);

function validateHandoffStatus(raw, fallback) {
  if (raw === undefined) return fallback;
  if (typeof raw === "boolean") {
    throw new Error(`Invalid --status "${raw}". Expected one of: open, in_progress, blocked, done.`);
  }
  const val = String(raw).trim();
  if (!VALID_HANDOFF_STATUSES.has(val)) {
    throw new Error(`Invalid --status "${raw}". Expected one of: open, in_progress, blocked, done.`);
  }
  return val;
}

function parseExpectedRevisionFlag(raw, { required = false } = {}) {
  if (raw === undefined) {
    if (required) {
      throw new Error("Missing required --expected-revision <n>.");
    }
    return undefined;
  }
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    throw new Error(`Invalid --expected-revision "${raw}". Expected a non-negative integer.`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid --expected-revision "${raw}". Expected a non-negative integer.`);
  }
  return num;
}

export async function runMemoryCommand(
  sub,
  positionals = [],
  flags = {},
  {
    brainStateDir,
    localMemoryDir,
    cliDir,
    cwd = process.cwd(),
    homeDir = os.homedir(),
    env = process.env,
    fetchImpl = globalThis.fetch,
    whichImpl,
    execFileImpl,
  } = {},
) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const explicitBrainDir = brainStateDir || flags["brain-state-dir"];
  const defaultBrainDir = resolveScopedBrainDir(undefined, homeDir, env);
  const dir = resolveScopedBrainDir(explicitBrainDir, homeDir, env);
  const isCustomBrainDir = Boolean(explicitBrainDir) && path.resolve(dir) !== path.resolve(defaultBrainDir);
  const resolvedLocal = resolveLocalMemoryDir(
    localMemoryDir || flags["local-memory-dir"] || (isCustomBrainDir && !env?.HIVRA_LOCAL_MEMORY_DIR ? path.join(dir, "local-memory") : undefined),
    { homeDir, env },
  );
  const action = String(sub || "brief").trim().toLowerCase();
  const parseSafeLimit = (raw, fallback) => {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(1, Math.min(500, Math.floor(n))) : fallback;
  };

  if (action === "mode") {
    const targetMode = positionals[0];
    if (!targetMode) {
      const resolved = resolveEffectiveMemoryMode({ cliDir: effectiveCliDir, homeDir });
      return {
        ok: true,
        data: resolved,
        text: `Memory mode: ${resolved.effectiveMode} (configured: ${resolved.configuredMode})${resolved.externalSystems.length > 0 ? ` · detected external: ${resolved.externalSystems.map((s) => s.label).join(", ")}` : ""}`,
      };
    }
    const res = setLocalMemoryMode({ mode: targetMode, cliDir: effectiveCliDir, homeDir });
    return {
      ...res,
      text: res.ok
        ? `Memory mode set to ${res.configuredMode} (effective: ${res.effectiveMode}).`
        : res.error,
    };
  }

  if (action === "status") {
    const base = getSharedMemoryLocalStatus({ brainStateDir: dir, localMemoryDir: resolvedLocal, cliDir: effectiveCliDir, homeDir, env });
    const gbrain = await detectLocalGbrain({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl }).catch(() => null);
    const data = { ...base, gbrain };
    const extLabels = (base.externalMemorySystems || []).map((s) => `${s.label} (${s.sources.join(", ")})`);
    const text = [
      `Local Shared Memory : ${base.localEnabled ? "ON" : "OFF"} (${base.local.pageCount} page(s), ${base.local.verifiedCount} verified, ${base.local.checkpointCount} checkpoint(s))`,
      `Coexistence Mode    : ${base.effectiveMemoryMode} (configured: ${base.memoryMode})${extLabels.length > 0 ? ` — respecting existing: ${extLabels.join("; ")}` : " — no conflicting memory system detected"}`,
      `Local Storage Dir   : ${base.local.localDir}`,
      `Local Engine        : ${base.localEngine === "gbrain" ? "Managed Local gbrain" : "Built-in Local Brain (gbrain-compatible Markdown)"}`,
      `Local gbrain        : ${gbrain?.installed ? `installed (${gbrain.version || "detected"}, ${gbrain.active ? "ACTIVE" : "standby"})` : "not installed (run `hivra mem gbrain install` for 1-click setup)"}`,
      `Encrypted Cloud Sync: ${base.cloudEnrolled ? `ON (${base.gatewayUrl})` : "OFF (Free encrypted sync available — 1 click in Hivra Desktop or `hivra setup --accept-memory-consent`)"}`,
    ].join("\n");
    return { ok: true, data, text };
  }

  const coexistence = resolveEffectiveMemoryMode({ cliDir: effectiveCliDir, homeDir, env });
  const featureEnabled = isFeatureEnabled("shared-memory", effectiveCliDir);
  const isReadOnlyMeta = action === "gbrain" && ["status", "doctor", "disable"].includes(String(positionals[0] || "status").trim().toLowerCase());
  if (!featureEnabled && !isReadOnlyMeta) {
    return {
      ok: false,
      disabled: "shared-memory",
      error: "Hivra Shared Memory feature is disabled. Re-enable with `hivra features enable shared-memory`.",
    };
  }
  if (coexistence.effectiveMode === "off" && !isReadOnlyMeta) {
    return {
      ok: false,
      mode: "off",
      error: "Hivra Shared Memory mode is currently OFF. Re-enable with `hivra mem mode auto` (or `primary` / `coexist`).",
    };
  }

  if (action === "gbrain") {
    const gAction = String(positionals[0] || "status").trim().toLowerCase();
    if (gAction === "status") {
      const status = await detectLocalGbrain({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
      return {
        ok: true,
        data: status,
        text: status.installed
          ? `Local gbrain: installed (${status.version || "ready"}) · engine=${status.active ? "ACTIVE" : "standby"} · dir=${status.brainDir}`
          : "Local gbrain: not installed. Run `hivra mem gbrain install` (uses embedded PGLite, no Docker required).",
      };
    }
    if (gAction === "install") {
      const res = await installLocalGbrain({
        mode: flags.postgres || flags["prefer-postgres"] ? "postgres" : "pglite",
        allowDocker: Boolean(flags["allow-docker"]),
        brainDir: typeof flags.dir === "string" ? flags.dir : undefined,
        dryRun: Boolean(flags["dry-run"]),
        cliDir: effectiveCliDir,
        localMemoryDir: resolvedLocal,
        homeDir,
        env,
        whichImpl,
        execFileImpl,
      });
      return {
        ...res,
        text: res.ok
          ? res.dryRun
            ? `DRY RUN  Would set up managed local gbrain (${res.mode}) in ${res.brainDir}`
            : `Managed local gbrain is ready (${res.mode}) in ${res.brainDir} and set as your active local engine.`
          : res.error,
      };
    }
    if (gAction === "enable") {
      const res = await setLocalMemoryEngine({ engine: "gbrain", cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
      return {
        ...res,
        text: res.ok ? "Switched local memory engine to managed local gbrain." : res.error,
      };
    }
    if (gAction === "disable") {
      const res = await setLocalMemoryEngine({ engine: "local", cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
      return {
        ...res,
        text: "Switched local memory engine back to built-in Local Brain (all pages preserved).",
      };
    }
    if (gAction === "sync") {
      const res = await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl });
      return { ...res, text: res.ok ? (res.message || "Synced local Markdown pages into managed local gbrain.") : res.error };
    }
    if (gAction === "doctor") {
      const res = await runLocalGbrainDoctor({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
      return { ...res, text: res.ok ? "Managed local gbrain health check passed." : (res.error || "gbrain doctor reported issues.") };
    }
    throw new Error("Usage: hivra mem gbrain <status|install|enable|disable|sync|doctor> [--postgres] [--allow-docker] [--dry-run]");
  }



  if (action === "sync-cloud") {
    return syncLocalMemoryToCloud({
      brainStateDir: dir,
      localMemoryDir: resolvedLocal,
      cliDir: effectiveCliDir,
      homeDir,
      env,
      dryRun: Boolean(flags["dry-run"]),
      fetchImpl,
    });
  }

  if (action === "checkpoint") {
    const resolvedCwd = cwd && typeof cwd === "string" ? path.resolve(cwd) : "";
    if (!resolvedCwd || !fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Checkpoint workspace directory does not exist or is not a directory: ${cwd}`);
    }
    const goal = positionals.join(" ").trim() || (typeof flags.goal === "string" ? flags.goal.trim() : "");
    const selfReportedChecks = parseListFlag(flags.verified);
    const executedChecks = [];
    const runCommands = parseListFlag(flags.run, { allowSemicolonSplit: false });
    const shellBin = process.platform === "win32" ? (env?.ComSpec || "cmd.exe") : "/bin/sh";
    const shellFlag = process.platform === "win32" ? "/c" : "-c";
    for (const cmdLine of runCommands) {
      if (isNoopVerificationCommand(cmdLine)) {
        return {
          ok: false,
          error: `No-op check "${scrubSecretsFromText(cmdLine)}" cannot mint a [VERIFIED] checkpoint. Run a real test, build, or verification command.`,
        };
      }
      const cheatCheck = inspectCommandForCheats({ command: cmdLine, strictVerifyCommand: true });
      if (cheatCheck.blocked) {
        return {
          ok: false,
          error: `Check rejected (${cheatCheck.violations.map((v) => v.detail).join(" ")}). Checkpoint NOT marked [VERIFIED].`,
        };
      }
      const startedAt = Date.now();
      const childEnv = { ...env };
      delete childEnv.NODE_TEST_CONTEXT;
      try {
        const out = execFileSync(shellBin, [shellFlag, cmdLine], {
          cwd,
          env: childEnv,
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        const counts = parseTestCounts(out);
        if (counts.failedCount !== null && counts.failedCount > 0) {
          return {
            ok: false,
            error: `Check reported ${counts.failedCount} failed test(s). Checkpoint NOT marked [VERIFIED].`,
          };
        }
        const tailLines = String(out || "")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-2)
          .map((l) => scrubSecretsFromText(l).slice(0, 140))
          .join(" | ");
        executedChecks.push(`\`${scrubSecretsFromText(cmdLine)}\` -> exit 0${tailLines ? ` (${tailLines})` : ""}`);
        try {
          saveEvidenceReceipt({
            cwd,
            kind: "test_runner",
            producer: "runAndRecordEvidence",
            claimType: "tests_pass",
            status: "passed",
            execution: {
              command: scrubSecretsFromText(cmdLine),
              exitCode: 0,
              durationMs: Date.now() - startedAt,
              passedCount: counts.passedCount,
              failedCount: counts.failedCount,
              skippedCount: counts.skippedCount,
              stdoutTail: tailLines,
              stderrTail: "",
            },
            cliDir: effectiveCliDir,
            homeDir,
            env,
          });
        } catch {
          // Never fail checkpoint if optional receipt mirror cannot write.
        }
      } catch (err) {
        const detail = scrubSecretsFromText(String(err?.stderr || err?.stdout || err?.message || "non-zero exit").trim())
          .split(/\r?\n/)
          .slice(-3)
          .join(" | ")
          .slice(0, 240);
        return {
          ok: false,
          error: `Check failed (${scrubSecretsFromText(cmdLine)}): ${detail}. Checkpoint NOT marked [VERIFIED].`,
        };
      }
    }
    let receiptDigest = "";
    const rawReceiptFlag = typeof flags.receipt === "string" ? flags.receipt.trim() : "";
    if (rawReceiptFlag) {
      const absReceipt = path.resolve(cwd, rawReceiptFlag);
      if (!fs.existsSync(absReceipt)) {
        return {
          ok: false,
          error: `QA receipt file not found: ${rawReceiptFlag}. Arbitrary strings cannot mint [VERIFIED] checkpoints.`,
        };
      }
      const hmacEnvName = typeof flags["hmac-env"] === "string" ? flags["hmac-env"].trim() : "";
      const qaHmacKey = hmacEnvName ? env?.[hmacEnvName] : undefined;
      if (hmacEnvName && !qaHmacKey) {
        return { ok: false, error: `HMAC secret env var "${hmacEnvName}" is unset or empty.` };
      }
      try {
        const parsedReceipt = JSON.parse(fs.readFileSync(absReceipt, "utf8"));
        const verdict = verifyQaReceipt(parsedReceipt, { hmacKey: qaHmacKey });
        if (!verdict.valid || !verdict.passed) {
          return {
            ok: false,
            error: `QA receipt rejected (${verdict.reason || "failed/invalid"}). Checkpoint NOT marked [VERIFIED].`,
          };
        }
        const curBuild = captureBuildStamp(cwd);
        const rBuild = parsedReceipt?.payload?.build || parsedReceipt?.build || {};
        if (curBuild.headSha && curBuild.headSha !== "non-git") {
          const headOk = rBuild.headSha && (curBuild.headSha === rBuild.headSha || rBuild.headSha.startsWith(curBuild.headSha) || curBuild.headSha.startsWith(rBuild.headSha));
          if (!headOk || Boolean(curBuild.dirty) !== Boolean(rBuild.dirty) || (curBuild.dirty && rBuild.dirtyHash && curBuild.dirtyHash !== rBuild.dirtyHash)) {
            return {
              ok: false,
              error: "QA receipt is stale for the current git working tree. Re-run QA before checkpointing.",
            };
          }
        }
        receiptDigest = verdict.digest || parsedReceipt?.integrity?.digest || "";
      } catch (err) {
        return {
          ok: false,
          error: `Invalid QA receipt file (${err instanceof Error ? err.message : String(err)}). Checkpoint NOT marked [VERIFIED].`,
        };
      }
    }
    if (executedChecks.length === 0 && selfReportedChecks.length === 0 && !receiptDigest) {
      return {
        ok: false,
        error: 'Checkpoint requires observed ground truth. Pass --run "<command>" or --receipt <qa-receipt.json>.',
      };
    }
    const constraints = parseListFlag(flags.constraint || flags.constraints);
    const nextSteps = parseListFlag(flags.next);
    const hasObservedProof = executedChecks.length > 0 || Boolean(receiptDigest);
    const { page, git } = createVerifiedCheckpoint({
      cwd,
      goal,
      constraints,
      verifiedChecks: executedChecks,
      selfReportedChecks,
      evidenceSource: hasObservedProof ? "observed" : "self_reported",
      nextSteps,
      receiptDigest,
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });

    // Mirror to Cloud Brain if enrolled (best-effort, never blocks local checkpoint)
    let cloudMirrored = false;
    if (loadConfig(dir)) {
      try {
        const resp = await callTool({
          stateDir: dir,
          name: "memory_remember",
          arguments: {
            title: page.title,
            slug: page.slug,
            content: page.content,
            mode: "replace",
            pinned: true,
            tags: page.tags,
          },
          fetchImpl,
          timeoutMs: 5000,
        });
        cloudMirrored = !extractTextFromMcpResponse(resp).isError;
        if (cloudMirrored) {
          updateCloudSyncHash(resolvedLocal, page.slug, computeCloudSyncFingerprint(page));
          invalidateBriefCache(dir);
        }
      } catch {
        cloudMirrored = false;
      }
    }

    const engineCfg = loadMemoryEngineConfig(effectiveCliDir);
    if (engineCfg.localEngine === "gbrain") {
      await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
    }

    const isVerified = page.trust === "verified";
    return {
      ok: true,
      trust: page.trust,
      verified: isVerified,
      page,
      git,
      cloudMirrored,
      ...(isVerified
        ? {}
        : {
            warning:
              "Saved as [SELF-REPORTED] only — pass --run \"<command>\" or --receipt <qa-receipt.json> to mint [VERIFIED] ground truth.",
          }),
      text: [
        `${isVerified ? "VERIFIED" : "SELF-REPORTED (UNVERIFIED)"} CHECKPOINT SAVED: ${page.slug}`,
        git ? `Git state : ${git.headSha} (${git.branch}, ${git.dirty ? `${git.dirtyCount} changed` : "clean"}, dirty_hash=${git.dirtyHash})` : "Git state : non-git workspace",
        cloudMirrored ? "Cloud sync: mirrored to encrypted Hivra Cloud" : "Cloud sync: local only (1-click Cloud Sync available anytime)",
        isVerified
          ? "Fresh chats in this repo will now auto-load this verified ground truth on SessionStart."
          : "Warning   : Self-reported --verified notes do NOT satisfy anti-delusion gates. Re-run with --run \"<test-cmd>\" or --receipt <qa-receipt.json>.",
      ].join("\n"),
    };
  }

  if (action === "backfill" || action === "import-local" || action === "scan") {
    const customPaths = [];
    if (typeof flags.path === "string" && flags.path.trim()) {
      for (const p of flags.path.split(",").map((s) => s.trim()).filter(Boolean)) {
        customPaths.push(p);
      }
    }
    for (const pos of positionals) {
      if (typeof pos === "string" && pos.trim()) customPaths.push(pos.trim());
    }
    const isDryRun = action === "scan" || Boolean(flags["dry-run"]);
    const bfRes = await runLocalMemoryBackfill({
      homeDir,
      brainStateDir: dir,
      localMemoryDir: resolvedLocal,
      sources: typeof flags.sources === "string" ? flags.sources : undefined,
      includeTranscripts: Boolean(flags["include-transcripts"]),
      customPaths,
      maxPages: flags["max-pages"] !== undefined ? Number(flags["max-pages"]) : undefined,
      sinceDays: flags["since-days"] !== undefined ? Number(flags["since-days"]) : undefined,
      dryRun: isDryRun,
      force: Boolean(flags.force),
      fetchImpl,
    });
    if (!isDryRun && bfRes?.ok !== false) {
      const bfEngine = loadMemoryEngineConfig(effectiveCliDir);
      if (bfEngine.localEngine === "gbrain") {
        await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
      }
    }
    return bfRes;
  }

  const cfg = loadConfig(dir);
  const engineCfg = loadMemoryEngineConfig(effectiveCliDir);

  if (action === "brief") {
    if (flags["refresh-cache-only"]) {
      if (cfg) {
        await fetchCloudBriefSafe({ dir, timeoutMs: 2500, freshTtlMs: 0, fetchImpl }).catch(() => null);
      }
      return { ok: true, refreshed: true, text: "Brief cache refreshed." };
    }
    const localBrief = buildLocalMemoryBrief({
      cwd,
      limit: flags.limit !== undefined ? Number(flags.limit) : 10,
      coexistence,
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });
    if (!cfg) {
      return {
        ok: true,
        source: "local",
        text:
          localBrief ||
          "Local Shared Memory is ON and ready (0 pages yet). Save a fact with `hivra mem remember` or snapshot verified state with `hivra checkpoint`.",
      };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: flags.limit !== undefined ? { limit: parseSafeLimit(flags.limit, 10) } : {},
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError && extracted.text.trim()) {
      writeBriefCache(dir, extracted.text.trim());
    }
    const combined = [localBrief, !extracted.isError ? extracted.text.trim() : null].filter(Boolean).join("\n\n");
    return {
      ok: Boolean(combined) || !extracted.isError,
      tool: "memory_brief",
      text: combined || extracted.text,
      raw: resp,
    };
  }

  if (action === "recall") {
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("Usage: hivra mem recall <query> [--limit N]");
    const limit = parseSafeLimit(flags.limit, 8);
    const localHits = recallLocalMemory({ query, limit, localMemoryDir: resolvedLocal, homeDir, env });
    const gbrainRes =
      engineCfg.localEngine === "gbrain"
        ? await queryLocalGbrain({ query, limit, cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl }).catch(() => null)
        : null;
    if (!cfg) {
      return {
        ok: true,
        source: gbrainRes ? "local+gbrain" : "local",
        matches: localHits,
        text: formatRecallHits(localHits, gbrainRes),
      };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_recall",
      arguments: { query, limit },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    const localText = localHits.length > 0 || gbrainRes ? formatRecallHits(localHits, gbrainRes) : "";
    const mergedText = [localText, !extracted.isError ? extracted.text.trim() : ""].filter(Boolean).join("\n\n");
    return {
      ok: Boolean(mergedText) || !extracted.isError,
      tool: "memory_recall",
      matches: localHits,
      text: mergedText || extracted.text,
      raw: resp,
    };
  }

  if (action === "remember") {
    const title = positionals.join(" ").trim();
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    const rawBody = typeof flags.body === "string" ? flags.body : "";
    if (!title || !slug || !rawBody) {
      throw new Error("Usage: hivra mem remember <title> --slug <slug> --body <markdown> [--mode replace|append] [--pinned] [--verified]");
    }
    const cleanBody = scrubSecretsFromText(rawBody);
    const mode = flags.mode === "append" ? "append" : "replace";
    const pinned = Boolean(flags.pinned);
    const rawTags = flags.tags ? parseCsvFlag(flags.tags) : [];
    const cleanSlug = sanitizeMemorySlug(slug);
    const isCheckpointSlug = /^checkpoint\//i.test(cleanSlug);
    const trust = flags.verified ? (isCheckpointSlug ? "self_reported" : "verified") : "note";
    const tags = trust === "verified" && !rawTags.includes("verified") ? [...rawTags, "verified"] : rawTags;
    const rawSource = flags.source ? String(flags.source).trim() : "org";
    const safeSource = rawSource.toLowerCase() === "checkpoint" ? "org" : rawSource || "org";
    const localPage = rememberLocalMemory({
      title,
      slug: cleanSlug,
      content: cleanBody,
      mode,
      pinned,
      tags,
      source: safeSource,
      trust,
      expectedRevision: parseExpectedRevisionFlag(flags["expected-revision"]),
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });

    if (engineCfg.localEngine === "gbrain") {
      await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
    }

    if (!cfg) {
      return {
        ok: true,
        source: "local",
        page: localPage,
        text: `Saved local memory [${localPage.trust.toUpperCase()}] "${localPage.title}" (${localPage.slug}, rev ${localPage.revision}).`,
      };
    }

    const resp = await callTool({
      stateDir: dir,
      name: "memory_remember",
      arguments: {
        title: localPage.title,
        slug: localPage.slug,
        content: cleanBody,
        mode,
        pinned,
        ...(tags.length > 0 ? { tags } : {}),
        ...(flags.source ? { source: String(flags.source) } : {}),
        ...(flags["expected-revision"] !== undefined ? { expected_revision: Number(flags["expected-revision"]) } : {}),
      },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError) {
      updateCloudSyncHash(resolvedLocal, localPage.slug, computeCloudSyncFingerprint(localPage));
      invalidateBriefCache(dir);
    }
    return {
      ok: !extracted.isError,
      tool: "memory_remember",
      page: localPage,
      text: extracted.text,
      raw: resp,
    };
  }

  if (action === "read") {
    const slug = (positionals[0] || flags.slug || "").trim();
    if (!slug) throw new Error("Usage: hivra mem read <slug>");
    const localPage = readLocalMemoryPage({ slug, localMemoryDir: resolvedLocal, homeDir, env });
    if (localPage && (!cfg || localPage.slug.startsWith("checkpoint/"))) {
      return {
        ok: true,
        source: "local",
        page: localPage,
        text: `# ${localPage.title} [${localPage.trust.toUpperCase()}] (rev ${localPage.revision})\n\n${localPage.content}`,
      };
    }
    if (!cfg) {
      return { ok: false, error: `Local memory page "${slug}" not found.` };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_read",
      arguments: { slug, ...(flags.source ? { source: String(flags.source) } : {}) },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (extracted.isError && localPage) {
      return {
        ok: true,
        source: "local",
        page: localPage,
        text: `# ${localPage.title} [${localPage.trust.toUpperCase()}] (rev ${localPage.revision})\n\n${localPage.content}`,
      };
    }
    return { ok: !extracted.isError, tool: "memory_read", text: extracted.text, raw: resp };
  }

  if (action === "forget") {
    const slug = (positionals[0] || flags.slug || "").trim();
    if (!slug) throw new Error("Usage: hivra mem forget <slug> [--reason <text>]");
    const localRes = forgetLocalMemory({ slug, localMemoryDir: resolvedLocal, homeDir, env });
    updateCloudSyncHash(resolvedLocal, localRes.slug, null);
    if (engineCfg.localEngine === "gbrain") {
      await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
    }
    if (!cfg) {
      return {
        ok: true,
        source: "local",
        ...localRes,
        text: localRes.deleted ? `Removed local memory "${localRes.slug}".` : `Local memory "${localRes.slug}" was not present.`,
      };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_forget",
      arguments: { slug: localRes.slug, ...(flags.reason ? { reason: String(flags.reason) } : {}) },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError) {
      invalidateBriefCache(dir);
      return { ok: true, tool: "memory_forget", ...localRes, text: extracted.text, raw: resp };
    }
    const notFoundInCloud = /not found|404|does not exist/i.test(extracted.text || "");
    if (localRes.deleted && notFoundInCloud) {
      return {
        ok: true,
        source: "local",
        ...localRes,
        text: `Removed local memory "${localRes.slug}" (not present in cloud).`,
      };
    }
    return { ok: false, tool: "memory_forget", ...localRes, text: extracted.text, error: extracted.text, raw: resp };
  }

  if (action === "list") {
    const localPages = listLocalMemoryPages({
      tag: flags.tag ? String(flags.tag) : undefined,
      source: flags.source ? String(flags.source) : undefined,
      pinned: Boolean(flags.pinned),
      trust: flags.verified ? "verified" : undefined,
      limit: parseSafeLimit(flags.limit, 50),
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });
    const localText =
      localPages.length === 0
        ? ""
        : [
            "Local Memory Pages:",
            ...localPages.map((p) => `- [${p.trust === "verified" ? "VERIFIED" : "NOTE"}]${p.pinned ? " [PINNED]" : ""} ${p.slug} — ${p.title}`),
          ].join("\n");
    if (!cfg) {
      return { ok: true, source: "local", pages: localPages, text: localText || "No local memory pages yet." };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_list",
      arguments: {
        ...(flags.tag ? { tag: String(flags.tag) } : {}),
        ...(flags.source ? { source: String(flags.source) } : {}),
        ...(flags.pinned ? { pinned: true } : {}),
        ...(flags.limit !== undefined ? { limit: parseSafeLimit(flags.limit, 50) } : {}),
      },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    const mergedText = [localText, !extracted.isError ? extracted.text.trim() : ""].filter(Boolean).join("\n\n");
    return { ok: !extracted.isError || localPages.length > 0, tool: "memory_list", pages: localPages, localPages, text: mergedText || extracted.text, raw: resp };
  }

  if (action === "handoff") {
    const title = positionals.join(" ").trim();
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    if (!title || !slug) {
      throw new Error("Usage: hivra mem handoff <title> --slug <slug> [--status open|in_progress|blocked|done] [--assigned-to <peer>] [--body <markdown>]");
    }
    const body = scrubSecretsFromText(typeof flags.body === "string" && flags.body ? flags.body : title);
    const statusVal = validateHandoffStatus(flags.status, "open");
    const expectedRevision = parseExpectedRevisionFlag(flags["expected-revision"]);
    const localPage = rememberLocalMemory({
      title,
      slug,
      content: `Status: ${statusVal}${flags["assigned-to"] ? ` · Assigned: ${flags["assigned-to"]}` : ""}\n\n${body}`,
      mode: "replace",
      pinned: true,
      source: "handoff",
      trust: "note",
      tags: ["handoff", statusVal],
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });
    const engineCfgHandoff = loadMemoryEngineConfig(effectiveCliDir);
    if (engineCfgHandoff.localEngine === "gbrain") {
      await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
    }
    if (!cfg) {
      return {
        ok: true,
        source: "local",
        page: localPage,
        text: `Created local handoff "${localPage.title}" (${localPage.slug}, rev ${localPage.revision}).`,
      };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_handoff",
      arguments: {
        title: localPage.title,
        slug: localPage.slug,
        content: body,
        status: statusVal,
        ...(flags["assigned-to"] ? { assigned_to: scrubSecretsFromText(String(flags["assigned-to"])) } : {}),
        ...(flags.from ? { from_agent: scrubSecretsFromText(String(flags.from)) } : {}),
      },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError) {
      updateCloudSyncHash(resolvedLocal, localPage.slug, computeCloudSyncFingerprint(localPage));
      invalidateBriefCache(dir);
    }
    return { ok: !extracted.isError, tool: "memory_handoff", page: localPage, text: extracted.text, raw: resp };
  }

  if (action === "claim") {
    const slug = (positionals[0] || flags.slug || "").trim();
    const expected = parseExpectedRevisionFlag(flags["expected-revision"]);
    const statusVal = validateHandoffStatus(flags.status, "in_progress");
    if (!slug) {
      throw new Error("Usage: hivra mem claim <slug> [--expected-revision <n>] [--status in_progress|done|blocked] [--note <text>]");
    }
    if (!cfg) {
      if (flags["expected-revision"] !== undefined && (!Number.isFinite(expected) || expected < 0)) {
        throw new Error(`Invalid --expected-revision "${String(flags["expected-revision"])}": expected a non-negative number.`);
      }
      const existing = readLocalMemoryPage({ slug, localMemoryDir: resolvedLocal, homeDir, env });
      if (!existing) return { ok: false, error: `Local handoff "${slug}" not found.` };
      const note = flags.note ? scrubSecretsFromText(String(flags.note)) : "Claimed locally";
      const updated = rememberLocalMemory({
        title: existing.title,
        slug: existing.slug,
        content: `Claimed (${statusVal}): ${note}`,
        mode: "append",
        source: "handoff",
        tags: ["handoff", "claimed", statusVal],
        expectedRevision: expected !== undefined ? expected : existing.revision,
        localMemoryDir: resolvedLocal,
        homeDir,
        env,
      });
      if (engineCfg.localEngine === "gbrain") {
        await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
      }
      return {
        ok: true,
        source: "local",
        page: updated,
        text: `Claimed local handoff "${updated.slug}" (rev ${updated.revision}, status=${statusVal}).`,
      };
    }
    if (expected === undefined) {
      throw new Error("Usage: hivra mem claim <slug> --expected-revision <n> [--status in_progress|done|blocked] [--note <text>]");
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_claim",
      arguments: {
        slug,
        expected_revision: expected,
        status: statusVal,
        ...(flags.note ? { note: scrubSecretsFromText(String(flags.note)) } : {}),
      },
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    if (!extracted.isError) {
      const existing = readLocalMemoryPage({ slug, localMemoryDir: resolvedLocal, homeDir, env });
      if (existing) {
        const note = flags.note ? scrubSecretsFromText(String(flags.note)) : "Claimed";
        const statusVal = typeof flags.status === "string" ? flags.status : "in_progress";
        const updated = rememberLocalMemory({
          title: existing.title,
          slug: existing.slug,
          content: `Claimed (${statusVal}): ${note}`,
          mode: "append",
          source: "handoff",
          tags: ["handoff", "claimed", statusVal],
          localMemoryDir: resolvedLocal,
          homeDir,
          env,
        });
        updateCloudSyncHash(resolvedLocal, updated.slug, computeCloudSyncFingerprint(updated));
        if (engineCfg.localEngine === "gbrain") {
          await syncLocalMemoryToGbrain({ cliDir: effectiveCliDir, localMemoryDir: resolvedLocal, homeDir, env, whichImpl, execFileImpl }).catch(() => {});
        }
      }
      invalidateBriefCache(dir);
    }
    return { ok: !extracted.isError, tool: "memory_claim", text: extracted.text, raw: resp };
  }

  throw new Error(
    "Usage: hivra mem <brief|recall|remember|read|forget|list|handoff|claim|checkpoint|sync-cloud|gbrain|backfill|scan|status>",
  );
}
