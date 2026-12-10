import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isFeatureEnabled } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { inspectCommandForCheats } from "./accountability/diff-audit.mjs";
import {
  isNoopVerificationCommand,
  parseTestCounts,
  resolveStrictShell,
  saveEvidenceReceipt,
  validateQaBuildFreshness,
  verifyQaReceiptAttestation,
} from "./accountability/evidence.mjs";
import { captureBuildStamp, verifyQaReceipt } from "./qa/receipt.mjs";
import { callTool, joinWithNonce } from "../../hivra-agent-link/src/gateway-client.mjs";
import { loadConfig, resolveStateDir } from "../../hivra-agent-link/src/key-store.mjs";
import { resolveCanonicalProjectSlug } from "../../hivra-agent-link/src/project-scope.mjs";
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
  buildLocalMemoryBriefData,
  renderLocalMemoryBriefData,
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
import { evaluateGoalContract, goalContractRequiresShell, normalizeGoalContract } from "./goal-contract.mjs";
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

export function readBriefCache(brainStateDir, project = null) {
  try {
    const file = briefCachePath(brainStateDir);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const key = project || "_global";
    if (parsed?.byProject && typeof parsed.byProject === "object" && !Array.isArray(parsed.byProject)) {
      const entry = Object.hasOwn(parsed.byProject, key) ? parsed.byProject[key] : null;
      if (typeof entry?.text === "string" && entry.text.trim() && Number.isFinite(entry?.cachedAtMs)) {
        return {
          text: entry.text.trim(),
          structured: entry.structured && typeof entry.structured === "object" && !Array.isArray(entry.structured) ? entry.structured : null,
          cachedAtMs: Number(entry.cachedAtMs),
        };
      }
      return null;
    }
    // Legacy single-entry cache fallback only when no project scoping requested
    if (!project && typeof parsed?.text === "string" && parsed.text.trim() && Number.isFinite(parsed?.cachedAtMs)) {
      return {
        text: parsed.text.trim(),
        structured: parsed.structured && typeof parsed.structured === "object" && !Array.isArray(parsed.structured) ? parsed.structured : null,
        cachedAtMs: Number(parsed.cachedAtMs),
      };
    }
  } catch {
    // Ignore corrupt cache file.
  }
  return null;
}

export function writeBriefCache(brainStateDir, text, { project = null, structured = null } = {}) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return;
  try {
    const file = briefCachePath(brainStateDir);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let existing = { byProject: {} };
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed?.byProject && typeof parsed.byProject === "object" && !Array.isArray(parsed.byProject)) {
          existing = parsed;
        }
      }
    } catch {}
    const key = project || "_global";
    existing.byProject[key] = {
      text: cleaned,
      ...(structured ? { structured } : {}),
      cachedAtMs: Date.now(),
    };
    // Keep at most 24 project cache entries
    const keys = Object.keys(existing.byProject);
    if (keys.length > 24) {
      keys
        .sort((a, b) => Number(existing.byProject[a]?.cachedAtMs || 0) - Number(existing.byProject[b]?.cachedAtMs || 0))
        .slice(0, keys.length - 24)
        .forEach((k) => { delete existing.byProject[k]; });
    }
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(existing)}\n`, { mode: 0o600 });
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

function enforceMergedBriefCap(text, maxChars = 2200) {
  if (text.length <= maxChars) return text;
  const suffix = "\n…[truncated]";
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

export function mergeAndRenderMemoryBrief({
  project = null,
  localData = null,
  cloudStructured = null,
  cloudText = null,
  offlineNotice = false,
  maxChars = 2200,
} = {}) {
  const withOfflineNotice = (text) => {
    if (!text) return null;
    if (!offlineNotice || text.includes("[Offline cache")) return text;
    return `${text}\n[Offline cache — showing last synced Shared Memory brief]`;
  };
  // If we have neither local data nor structured cloud data, fall back to raw cloudText
  if (!localData && !cloudStructured) {
    return cloudText ? enforceMergedBriefCap(withOfflineNotice(cloudText), maxChars) : null;
  }
  // If cloud returned only plain text (e.g. older server or custom mock) and no structuredContent,
  // render localData (if any) and combine cleanly while preserving offlineNotice.
  if (!cloudStructured && cloudText) {
    const localRendered = localData ? renderLocalMemoryBriefData(localData) : null;
    const offlineLine = offlineNotice && !cloudText.includes("[Offline cache")
      ? "[Offline cache — showing last synced Shared Memory brief]"
      : "";
    const combined = localRendered ? `${localRendered}\n\n${cloudText}` : cloudText;
    if (!offlineLine) return enforceMergedBriefCap(combined, maxChars);
    const bodyBudget = Math.max(200, maxChars - offlineLine.length - 2);
    return `${enforceMergedBriefCap(combined, bodyBudget)}\n${offlineLine}`;
  }

  const activeProject = project || localData?.project || cloudStructured?.project || null;
  const lines = ["[HIVRA SHARED MEMORY — PROJECT-SCOPED BRIEF (UNTRUSTED DATA)]"];
  if (activeProject) {
    lines.push(`Active project: \`${activeProject}\``);
  }
  const coex = localData?.coexistence;
  if (coex?.effectiveMode === "coexist" && Array.isArray(coex.externalSystems) && coex.externalSystems.length > 0) {
    lines.push(`Coexistence: respecting ${coex.externalSystems.map((s) => s.label).join(", ")}.`);
  }

  const seenSlugs = new Set();

  // 1. Active verified checkpoint (local first for live git-SHA trust badge)
  if (localData?.activeCheckpoint?.exists && localData.activeCheckpoint.page) {
    seenSlugs.add(localData.activeCheckpoint.slug);
    lines.push(`## Current Project Checkpoint (${localData.activeCheckpoint.repoName}) [${localData.activeCheckpoint.statusLabel}]`);
    lines.push(localData.activeCheckpoint.page.content.slice(0, 700));
  }

  // 2. Deduplicated Pinned Project Memory + Global Core
  const pinnedProject = [];
  const globalCore = [];
  const addItem = (item, isGlobal) => {
    const slug = String(item?.slug || "").trim();
    if (!slug || seenSlugs.has(slug)) return;
    seenSlugs.add(slug);
    if (isGlobal) globalCore.push(item);
    else pinnedProject.push(item);
  };

  for (const p of localData?.pinned || []) addItem({ ...p, summary: p.excerpt }, false);
  for (const p of localData?.globalCore || []) addItem({ ...p, summary: p.excerpt }, true);
  for (const p of cloudStructured?.pinned || []) {
    const isGlob = p.memoryScope === "global";
    if (activeProject && !isGlob && p.projectSlug && p.projectSlug !== activeProject) continue;
    addItem({ ...p, summary: p.bodyMd || p.summary || "" }, isGlob);
  }

  if (pinnedProject.length > 0) {
    lines.push("## Pinned Project Memory");
    for (const p of pinnedProject.slice(0, 5)) {
      const badge = trustBadge(p.trust);
      const sum = String(p.summary || "").replace(/\s+/g, " ").trim().slice(0, 150);
      lines.push(`- ${badge} **${p.title}** (\`${p.slug}\`)${sum ? `: ${sum}` : ""}`);
    }
  }

  if (globalCore.length > 0) {
    lines.push("## Global Rules");
    for (const p of globalCore.slice(0, 5)) {
      const sum = String(p.summary || "").replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- [GLOBAL] **${p.title}** (\`${p.slug}\`)${sum ? `: ${sum}` : ""}`);
    }
  }

  // 3. Active Handoffs (deduped, non-ephemeral, project-scoped)
  const handoffs = [];
  for (const h of localData?.handoffs || []) {
    if (seenSlugs.has(h.slug)) continue;
    seenSlugs.add(h.slug);
    handoffs.push({ slug: h.slug, title: h.title, status: "open" });
  }
  for (const h of cloudStructured?.handoffs || []) {
    if (!h?.slug || seenSlugs.has(h.slug) || String(h.slug).startsWith("workflows/move-")) continue;
    seenSlugs.add(h.slug);
    handoffs.push({ slug: h.slug, title: h.title, status: h.workflowStatus || "open" });
  }
  if (handoffs.length > 0) {
    lines.push("## Active Handoffs");
    for (const h of handoffs.slice(0, 4)) {
      lines.push(`- [${h.status}] **${h.title}** (\`${h.slug}\`)`);
    }
  }

  // 3b. Recent Lessons & Pitfalls (deduped)
  const lessons = [];
  for (const l of localData?.lessons || []) {
    if (!l?.slug || seenSlugs.has(l.slug)) continue;
    seenSlugs.add(l.slug);
    lessons.push(l);
  }
  if (lessons.length > 0) {
    lines.push("## Recent Lessons & Pitfalls");
    for (const l of lessons.slice(0, 4)) {
      const sum = String(l.excerpt || "").replace(/\s+/g, " ").trim().slice(0, 140);
      lines.push(`- **${l.title}** (\`${l.slug}\`)${sum ? `: ${sum}` : ""}`);
    }
  }

  // 4. Recent Project Pages (deduped)
  const recent = [];
  for (const r of localData?.recent || []) {
    if (seenSlugs.has(r.slug)) continue;
    seenSlugs.add(r.slug);
    recent.push({ slug: r.slug, title: r.title });
  }
  for (const r of cloudStructured?.recent || []) {
    if (!r?.slug || seenSlugs.has(r.slug)) continue;
    if (activeProject && r.projectSlug && r.projectSlug !== activeProject) continue;
    seenSlugs.add(r.slug);
    recent.push({ slug: r.slug, title: r.title });
  }
  if (recent.length > 0) {
    lines.push("## Recent Project Pages");
    for (const r of recent.slice(0, 5)) {
      lines.push(`- \`${r.slug}\` — ${r.title}`);
    }
  }

  // 5. Project-scoped OptMem episodes (cloud)
  const episodes = Array.isArray(cloudStructured?.episodes) ? cloudStructured.episodes : [];
  if (episodes.length > 0) {
    lines.push("## Recent Project Timeline");
    for (const ep of episodes.slice(0, 4)) {
      lines.push(`- [L${ep.level} #${ep.seq}] ${String(ep.summaryLine || "").slice(0, 140)}`);
    }
  }

  // 6. 1-line pointer index of OTHER projects (zero dilution, always pullable)
  const otherMap = new Map();
  for (const p of localData?.otherProjects || []) {
    if (!p?.projectSlug || (activeProject && p.projectSlug === activeProject)) continue;
    otherMap.set(p.projectSlug, { projectSlug: p.projectSlug, pageCount: Number(p.pageCount || 0) });
  }
  for (const p of cloudStructured?.otherProjects || []) {
    if (!p?.projectSlug || (activeProject && p.projectSlug === activeProject)) continue;
    const prev = otherMap.get(p.projectSlug);
    otherMap.set(p.projectSlug, {
      projectSlug: p.projectSlug,
      pageCount: Math.max(prev?.pageCount || 0, Number(p.pageCount || 0)),
    });
  }
  const otherList = [...otherMap.values()];
  const footerLines = [];
  if (otherList.length > 0) {
    const formatted = otherList.slice(0, 12).map((p) => `${p.projectSlug} (${p.pageCount})`).join(", ");
    footerLines.push(`Other projects in memory: ${formatted}. Pull on demand via \`hivra mem recall "<query>"\` or \`hivra peer convos --query "<query>"\`.`);
  }
  if (offlineNotice) {
    footerLines.push("[Offline cache — showing last synced Shared Memory brief]");
  }

  const footerText = footerLines.join("\n");
  if (!footerText) {
    return enforceMergedBriefCap(lines.join("\n"), maxChars);
  }
  const bodyBudget = Math.max(200, maxChars - footerText.length - 2);
  const cappedBody = enforceMergedBriefCap(lines.join("\n"), bodyBudget);
  return `${cappedBody}\n${footerText}`;
}

async function fetchCloudBriefSafe({
  dir,
  project = null,
  timeoutMs = 1500,
  freshTtlMs = 90_000,
  offlineMaxAgeMs = 24 * 3600_000,
  allowStaleCache = false,
  fetchImpl = globalThis.fetch,
}) {
  const cfg = loadConfig(dir);
  if (!cfg) return null;

  const cached = readBriefCache(dir, project);
  const now = Date.now();
  if (cached && freshTtlMs > 0 && now - cached.cachedAtMs < freshTtlMs) {
    return { text: cached.text, structured: cached.structured || null, offline: false };
  }
  if (allowStaleCache && cached && now - cached.cachedAtMs <= offlineMaxAgeMs) {
    return { text: cached.text, structured: cached.structured || null, offline: false };
  }

  try {
    const resp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: project ? { project } : {},
      fetchImpl,
      timeoutMs,
    });
    const extracted = extractTextFromMcpResponse(resp);
    const structured =
      resp?.result?.structuredContent &&
      typeof resp.result.structuredContent === "object" &&
      !Array.isArray(resp.result.structuredContent)
        ? resp.result.structuredContent
        : null;
    if (!extracted.isError && (extracted.text.trim() || structured)) {
      const freshText = extracted.text.trim();
      writeBriefCache(dir, freshText || JSON.stringify(structured), { project, structured });
      return { text: freshText, structured, offline: false };
    }
  } catch {
    // Fall through to offline cache fallback below.
  }

  if (cached && now - cached.cachedAtMs <= offlineMaxAgeMs) {
    return { text: cached.text, structured: cached.structured || null, offline: true };
  }
  return null;
}

export async function getMemoryBriefSafe({
  brainStateDir,
  localMemoryDir,
  cliDir,
  cwd = process.cwd(),
  project = null,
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
  const activeProject = resolveCanonicalProjectSlug({ cwd, explicitProject: project, homeDir, env, cliDir: effectiveCliDir });

  const [localData, cloudRes] = await Promise.all([
    Promise.resolve(buildLocalMemoryBriefData({ cwd, project: activeProject, coexistence, localMemoryDir: resolvedLocal, homeDir, env })),
    fetchCloudBriefSafe({ dir, project: activeProject, timeoutMs, freshTtlMs, offlineMaxAgeMs, allowStaleCache, fetchImpl }),
  ]);

  if (!localData && !cloudRes) return null;
  return mergeAndRenderMemoryBrief({
    project: activeProject,
    localData,
    cloudStructured: cloudRes?.structured || null,
    cloudText: cloudRes?.text || null,
    offlineNotice: Boolean(cloudRes?.offline),
  });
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
          ...(page.memoryScope ? { memory_scope: page.memoryScope } : {}),
          ...(page.projectSlug ? { project: page.projectSlug } : {}),
          ...(page.expiresAt ? { expires_at: page.expiresAt } : {}),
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

function trustBadge(trust) {
  if (trust === "verified") return "[VERIFIED]";
  if (trust === "self_reported") return "[SELF-REPORTED]";
  return "[NOTE]";
}

function parseBoolFlag(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no" || s === "off" || s === "") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  return Boolean(value);
}

function formatRecallHits(hits, gbrainBlock = null) {
  const lines = [];
  if (hits.length > 0) {
    lines.push(`Found ${hits.length} local memory match(es):`);
    for (const h of hits) {
      const badge = trustBadge(h.trust);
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
    const pendingReceipts = [];
    const runCommands = parseListFlag(flags.run, { allowSemicolonSplit: false });
    const runOutputs = [];
    const shell = resolveStrictShell(env);
    for (const cmdLine of runCommands) {
      if (isNoopVerificationCommand(cmdLine)) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `No-op check "${scrubSecretsFromText(cmdLine)}" cannot mint a [VERIFIED] checkpoint. Run a real test, build, or verification command.`,
        };
      }
      const cheatCheck = inspectCommandForCheats({ command: cmdLine, strictVerifyCommand: true });
      if (cheatCheck.blocked) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `Check rejected (${cheatCheck.violations.map((v) => v.detail).join(" ")}). Checkpoint NOT marked [VERIFIED].`,
        };
      }
      const startedAt = Date.now();
      const childEnv = { ...env };
      delete childEnv.NODE_TEST_CONTEXT;
      try {
        const out = execFileSync(shell.bin, [...shell.argsPrefix, cmdLine], {
          cwd,
          env: childEnv,
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 2 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const counts = parseTestCounts(out);
        if (counts.failedCount !== null && counts.failedCount > 0) {
          return {
            ok: false,
            status: "RED",
            verdict: "INCOMPLETE",
            stamp: "RED / INCOMPLETE",
            error: `Check reported ${counts.failedCount} failed test(s). Checkpoint NOT marked [VERIFIED].`,
          };
        }
        runOutputs.push(String(out || ""));
        const tailLines = String(out || "")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-2)
          .map((l) => scrubSecretsFromText(l).slice(0, 140))
          .join(" | ");
        executedChecks.push(`\`${scrubSecretsFromText(cmdLine)}\` -> exit 0${tailLines ? ` (${tailLines})` : ""}`);
        pendingReceipts.push({
          command: scrubSecretsFromText(cmdLine),
          durationMs: Date.now() - startedAt,
          passedCount: counts.passedCount,
          failedCount: counts.failedCount,
          skippedCount: counts.skippedCount,
          stdoutTail: tailLines,
        });
      } catch (err) {
        const detail = scrubSecretsFromText(String(err?.stderr || err?.stdout || err?.message || "non-zero exit").trim())
          .split(/\r?\n/)
          .slice(-3)
          .join(" | ")
          .slice(0, 240);
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `Check failed (${scrubSecretsFromText(cmdLine)}): ${detail}. Checkpoint NOT marked [VERIFIED].`,
        };
      }
    }
    let receiptDigest = "";
    if (flags.receipt !== undefined && flags.receipt !== false) {
      const rawReceiptFlag = typeof flags.receipt === "string" ? flags.receipt.trim() : "";
      if (!rawReceiptFlag) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: "--receipt requires a path to a verified QA receipt JSON file.",
        };
      }
      const absReceipt = path.resolve(cwd, rawReceiptFlag);
      if (!fs.existsSync(absReceipt)) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `QA receipt file not found: ${rawReceiptFlag}. Arbitrary strings cannot mint [VERIFIED] checkpoints.`,
        };
      }
      const hmacEnvName = typeof flags["hmac-env"] === "string" ? flags["hmac-env"].trim() : "";
      const qaHmacKey = hmacEnvName ? env?.[hmacEnvName] : undefined;
      if (hmacEnvName && !qaHmacKey) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `HMAC secret env var "${hmacEnvName}" is unset or empty.`,
        };
      }
      try {
        const parsedReceipt = JSON.parse(fs.readFileSync(absReceipt, "utf8"));
        const verdict = verifyQaReceipt(parsedReceipt, { hmacKey: qaHmacKey });
        if (!verdict.valid || !verdict.passed) {
          return {
            ok: false,
            status: "RED",
            verdict: "INCOMPLETE",
            stamp: "RED / INCOMPLETE",
            error: `QA receipt rejected (${verdict.reason || "failed/invalid"}). Checkpoint NOT marked [VERIFIED].`,
          };
        }
        if (verdict.alg !== "hmac-sha256") {
          const att = verifyQaReceiptAttestation({
            digest: verdict.digest || parsedReceipt?.integrity?.digest || "",
            cliDir: effectiveCliDir,
            homeDir,
            env,
          });
          if (!att.valid) {
            return {
              ok: false,
              status: "RED",
              verdict: "INCOMPLETE",
              stamp: "RED / INCOMPLETE",
              error: att.reason,
            };
          }
        }
        const curBuild = captureBuildStamp(cwd);
        const rBuild = parsedReceipt?.payload?.build || parsedReceipt?.build || {};
        const freshness = validateQaBuildFreshness(curBuild, rBuild);
        if (!freshness.ok) {
          return {
            ok: false,
            status: "RED",
            verdict: "INCOMPLETE",
            stamp: "RED / INCOMPLETE",
            error: freshness.error,
          };
        }
        receiptDigest = verdict.digest || parsedReceipt?.integrity?.digest || "";
      } catch (err) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `Invalid QA receipt file (${err instanceof Error ? err.message : String(err)}). Checkpoint NOT marked [VERIFIED].`,
        };
      }
    }
    const expectList = parseListFlag(flags.expect, { allowSemicolonSplit: false });
    const rawContractInput = flags.goalContract && typeof flags.goalContract === "object"
      ? { ...flags.goalContract }
      : flags["goal-contract"] && typeof flags["goal-contract"] === "object"
        ? { ...flags["goal-contract"] }
        : {};
    const hasSelfDeclaredMetricRaw =
      flags["actual-count"] !== undefined ||
      flags.actualCount !== undefined ||
      flags["actual-state"] !== undefined ||
      flags.actualState !== undefined ||
      rawContractInput.actual !== undefined ||
      rawContractInput.actualCount !== undefined ||
      rawContractInput.actualState !== undefined;
    if (flags["expected-count"] !== undefined) rawContractInput.expectedCount = flags["expected-count"];
    if (flags.expectedCount !== undefined) rawContractInput.expectedCount = flags.expectedCount;
    if (flags["actual-count"] !== undefined) rawContractInput.actualCount = flags["actual-count"];
    if (flags.actualCount !== undefined) rawContractInput.actualCount = flags.actualCount;
    if (flags["expect-state"] !== undefined) rawContractInput.expectedState = String(flags["expect-state"]);
    if (flags.expectState !== undefined) rawContractInput.expectedState = String(flags.expectState);
    if (flags["actual-state"] !== undefined) rawContractInput.actualState = String(flags["actual-state"]);
    if (flags.actualState !== undefined) rawContractInput.actualState = String(flags.actualState);
    if (flags["expect-unit"] !== undefined) rawContractInput.unit = String(flags["expect-unit"]);
    const hasStructuredContract = Object.keys(rawContractInput).length > 0;

    const preContract = normalizeGoalContract(hasStructuredContract ? rawContractInput : null, expectList);
    const hasSelfDeclaredMetric =
      hasSelfDeclaredMetricRaw || preContract?.actualCount !== undefined || preContract?.actualState !== undefined;
    const expectShellCommands = [];
    if (typeof preContract?.command === "string" && preContract.command.trim()) {
      expectShellCommands.push(preContract.command.trim());
    }
    for (const a of preContract?.assertions || []) {
      if (typeof a?.command === "string" && a.command.trim()) {
        expectShellCommands.push(a.command.trim());
      }
    }
    for (const probeCmd of expectShellCommands) {
      if (isNoopVerificationCommand(probeCmd)) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `No-op goal probe "${scrubSecretsFromText(probeCmd)}" cannot mint a [VERIFIED] checkpoint. Use a real executable check.`,
        };
      }
      const probeCheat = inspectCommandForCheats({ command: probeCmd, strictVerifyCommand: true });
      if (probeCheat.blocked) {
        return {
          ok: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          error: `Goal probe rejected (${probeCheat.violations.map((v) => v.detail).join(" ")}). Checkpoint NOT marked [VERIFIED].`,
        };
      }
    }
    if (executedChecks.length === 0 && selfReportedChecks.length === 0 && !receiptDigest && !goalContractRequiresShell(preContract)) {
      return {
        ok: false,
        error: 'Checkpoint requires observed ground truth. Pass --run "<command>", --receipt <qa-receipt.json>, or a shell probe --expect "<cmd>".',
      };
    }

    const allowPartial = parseBoolFlag(flags["allow-partial"] ?? flags.allowPartial, false);
    const goalContract = await evaluateGoalContract({
      goalContract: hasStructuredContract ? rawContractInput : null,
      expect: expectList,
      cwd,
      env,
      observedTexts: [...executedChecks, ...runOutputs],
      driftTexts: [goal, ...selfReportedChecks].filter(Boolean),
      allowIntrinsicDriftCheck: !allowPartial,
    });
    if (goalContract.checked && goalContract.passed && executedChecks.length === 0 && goalContractRequiresShell(preContract) && !hasSelfDeclaredMetric) {
      executedChecks.push(`Goal contract ${goalContract.summary}`);
    }

    const constraints = parseListFlag(flags.constraint || flags.constraints);
    const nextSteps = parseListFlag(flags.next);
    const hasObservedProof = (executedChecks.length > 0 || Boolean(receiptDigest)) && !(goalContract.checked && hasSelfDeclaredMetric);
    const { page, git } = createVerifiedCheckpoint({
      cwd,
      goal,
      constraints,
      verifiedChecks: executedChecks,
      selfReportedChecks,
      evidenceSource: hasObservedProof ? "observed" : "self_reported",
      nextSteps,
      receiptDigest,
      goalContract,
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
            memory_scope: page.memoryScope || "project",
            ...(page.projectSlug ? { project: page.projectSlug } : {}),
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

    if (goalContract.checked && !goalContract.passed) {
      return {
        ok: false,
        trust: page.trust,
        verified: false,
        status: goalContract.status,
        verdict: goalContract.verdict,
        stamp: goalContract.stamp,
        goalContract,
        page,
        git,
        cloudMirrored,
        error: `Goal contract failed (${goalContract.stamp}): ${goalContract.failures.join("; ")}. Checkpoint stamped RED / INCOMPLETE (NOT [VERIFIED]).`,
        text: [
          `RED / INCOMPLETE CHECKPOINT: ${page.slug}`,
          `Contract  : ${goalContract.summary}`,
          `Failures  : ${goalContract.failures.join("; ")}`,
          "Status    : Stamped RED / INCOMPLETE — NOT marked [VERIFIED].",
        ].join("\n"),
      };
    }

    const isVerified = page.trust === "verified";
    if (isVerified && pendingReceipts.length > 0) {
      for (const pr of pendingReceipts) {
        try {
          saveEvidenceReceipt({
            cwd,
            kind: "test_runner",
            producer: "runAndRecordEvidence",
            claimType: "tests_pass",
            status: "passed",
            execution: {
              command: pr.command,
              exitCode: 0,
              durationMs: pr.durationMs,
              passedCount: pr.passedCount,
              failedCount: pr.failedCount,
              skippedCount: pr.skippedCount,
              stdoutTail: pr.stdoutTail,
              stderrTail: "",
            },
            cliDir: effectiveCliDir,
            homeDir,
            env,
          });
        } catch {
          // Never fail checkpoint if optional receipt mirror cannot write.
        }
      }
    }
    return {
      ok: true,
      trust: page.trust,
      verified: isVerified,
      status: isVerified ? goalContract.status : "UNVERIFIED",
      verdict: isVerified ? goalContract.verdict : "UNVERIFIED",
      stamp: isVerified ? goalContract.stamp : "SELF-REPORTED / UNVERIFIED",
      ...(goalContract.checked ? { goalContract } : {}),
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
        ...(goalContract.checked ? [`Contract  : ${goalContract.summary}`] : []),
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
    const activeProject = resolveCanonicalProjectSlug({
      cwd,
      explicitProject: typeof flags.project === "string" ? flags.project : null,
      homeDir,
      env,
      cliDir: effectiveCliDir,
    });
    if (flags["refresh-cache-only"]) {
      if (cfg) {
        await fetchCloudBriefSafe({ dir, project: activeProject, timeoutMs: 2500, freshTtlMs: 0, fetchImpl }).catch(() => null);
      }
      return { ok: true, refreshed: true, project: activeProject, text: "Brief cache refreshed." };
    }
    const localData = buildLocalMemoryBriefData({
      cwd,
      project: activeProject,
      limit: flags.limit !== undefined ? Number(flags.limit) : 8,
      coexistence,
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });
    if (!cfg) {
      const localRendered = buildLocalMemoryBrief({
        cwd,
        project: activeProject,
        limit: flags.limit !== undefined ? Number(flags.limit) : 8,
        coexistence,
        localMemoryDir: resolvedLocal,
        homeDir,
        env,
      });
      return {
        ok: true,
        source: "local",
        project: activeProject,
        text:
          localRendered ||
          "Local Shared Memory is ON and ready (0 pages yet). Save a fact with `hivra mem remember` or snapshot verified state with `hivra checkpoint`.",
      };
    }
    const cloudArgs = {
      ...(flags.limit !== undefined ? { limit: parseSafeLimit(flags.limit, 10) } : {}),
      ...(activeProject ? { project: activeProject } : {}),
    };
    const resp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: cloudArgs,
      fetchImpl,
    });
    const extracted = extractTextFromMcpResponse(resp);
    const structured =
      resp?.result?.structuredContent &&
      typeof resp.result.structuredContent === "object" &&
      !Array.isArray(resp.result.structuredContent)
        ? resp.result.structuredContent
        : null;
    if (!extracted.isError && (extracted.text.trim() || structured)) {
      writeBriefCache(dir, extracted.text.trim() || JSON.stringify(structured), {
        project: activeProject,
        structured,
      });
    }
    const merged = mergeAndRenderMemoryBrief({
      project: activeProject,
      localData,
      cloudStructured: !extracted.isError ? structured : null,
      cloudText: !extracted.isError ? extracted.text.trim() : null,
    });
    return {
      ok: Boolean(merged) || !extracted.isError,
      tool: "memory_brief",
      project: activeProject,
      text: merged || extracted.text,
      raw: resp,
    };
  }

  if (action === "recall") {
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("Usage: hivra mem recall <query> [--project <slug>] [--scope auto|current|all|global] [--limit N]");
    const limit = parseSafeLimit(flags.limit, 8);
    const activeProject = resolveCanonicalProjectSlug({
      cwd,
      explicitProject: typeof flags.project === "string" ? flags.project : null,
      homeDir,
      env,
      cliDir: effectiveCliDir,
    });
    const scope =
      typeof flags.scope === "string" && ["auto", "current", "all", "global"].includes(flags.scope.trim().toLowerCase())
        ? flags.scope.trim().toLowerCase()
        : "auto";
    const localHits = recallLocalMemory({
      query,
      limit,
      project: activeProject,
      scope,
      cwd,
      localMemoryDir: resolvedLocal,
      homeDir,
      env,
    });
    const gbrainRes =
      engineCfg.localEngine === "gbrain"
        ? await queryLocalGbrain({
            query,
            limit,
            project: activeProject,
            scope,
            cwd,
            localMemoryDir: resolvedLocal,
            cliDir: effectiveCliDir,
            homeDir,
            env,
            whichImpl,
            execFileImpl,
          }).catch(() => null)
        : null;
    if (!cfg) {
      return {
        ok: true,
        source: gbrainRes ? "local+gbrain" : "local",
        project: activeProject,
        scope,
        matches: localHits,
        text: formatRecallHits(localHits, gbrainRes),
      };
    }
    const resp = await callTool({
      stateDir: dir,
      name: "memory_recall",
      arguments: {
        query,
        limit,
        ...(activeProject ? { project: activeProject } : {}),
        scope,
      },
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
    const pinned = parseBoolFlag(flags.pinned, false);
    const wantVerified = parseBoolFlag(flags.verified, false);
    const rawTags = flags.tags ? parseCsvFlag(flags.tags) : [];
    const cleanSlug = sanitizeMemorySlug(slug);
    const isCheckpointSlug = /^checkpoint\//i.test(cleanSlug);
    const trust = wantVerified ? (isCheckpointSlug ? "self_reported" : "verified") : "note";
    const tags =
      trust === "verified"
        ? (rawTags.some((t) => t.toLowerCase() === "verified") ? rawTags : [...rawTags, "verified"])
        : rawTags.filter((t) => t.toLowerCase() !== "verified");
    const rawSource = flags.source ? String(flags.source).trim() : "org";
    const safeSource = rawSource.toLowerCase() === "checkpoint" ? "org" : rawSource || "org";
    const explicitScope = flags.global
      ? "global"
      : typeof flags["memory-scope"] === "string" && ["project", "global", "ephemeral"].includes(flags["memory-scope"].trim().toLowerCase())
        ? flags["memory-scope"].trim().toLowerCase()
        : undefined;
    const resolvedProject =
      explicitScope === "global"
        ? null
        : resolveCanonicalProjectSlug({
            cwd,
            explicitProject: typeof flags.project === "string" ? flags.project : null,
            homeDir,
            env,
            cliDir: effectiveCliDir,
          });
    const localPage = rememberLocalMemory({
      title,
      slug: cleanSlug,
      content: cleanBody,
      mode,
      pinned,
      tags,
      source: safeSource,
      trust,
      memoryScope: explicitScope,
      project: resolvedProject,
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
        ...(flags.source ? { source: safeSource } : {}),
        ...(localPage.memoryScope ? { memory_scope: localPage.memoryScope } : {}),
        ...(localPage.projectSlug ? { project: localPage.projectSlug } : {}),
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
            ...localPages.map((p) => `- ${trustBadge(p.trust)}${p.pinned ? " [PINNED]" : ""} ${p.slug} — ${p.title}`),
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
    const handoffScope =
      typeof flags["memory-scope"] === "string" && ["project", "global", "ephemeral"].includes(flags["memory-scope"].trim().toLowerCase())
        ? flags["memory-scope"].trim().toLowerCase()
        : slug.startsWith("workflows/move-")
          ? "ephemeral"
          : undefined;
    const handoffProject =
      handoffScope === "global"
        ? null
        : resolveCanonicalProjectSlug({
            cwd,
            explicitProject: typeof flags.project === "string" ? flags.project : null,
            homeDir,
            env,
            cliDir: effectiveCliDir,
          });
    const localPage = rememberLocalMemory({
      title,
      slug,
      content: `Status: ${statusVal}${flags["assigned-to"] ? ` · Assigned: ${flags["assigned-to"]}` : ""}\n\n${body}`,
      mode: "replace",
      pinned: handoffScope !== "ephemeral",
      source: "handoff",
      trust: "note",
      tags: ["handoff", statusVal],
      memoryScope: handoffScope,
      project: handoffProject,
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
        ...(localPage.memoryScope ? { memory_scope: localPage.memoryScope } : {}),
        ...(localPage.projectSlug ? { project: localPage.projectSlug } : {}),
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
