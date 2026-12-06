import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { callTool, joinWithNonce } from "../../hivra-agent-link/src/gateway-client.mjs";
import { loadConfig, resolveStateDir } from "../../hivra-agent-link/src/key-store.mjs";
import { runLocalMemoryBackfill } from "./memory-backfill.mjs";

export { scrubSecretsFromText, loadConfig as loadBrainLinkConfig, resolveStateDir as resolveBrainStateDir };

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

export function getSharedMemoryLocalStatus({ brainStateDir } = {}) {
  const dir = resolveStateDir(brainStateDir);
  const cfg = loadConfig(dir);
  if (!cfg) {
    return { enrolled: false, stateDir: dir, config: null };
  }
  return {
    enrolled: true,
    stateDir: dir,
    gatewayUrl: cfg.gatewayUrl,
    orgId: cfg.orgId,
    principalId: cfg.principalId,
    joinedAt: cfg.joinedAt || null,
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

export async function getMemoryBriefSafe({
  brainStateDir,
  timeoutMs = 1500,
  freshTtlMs = 90_000,
  offlineMaxAgeMs = 24 * 3600_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dir = resolveStateDir(brainStateDir);
  const cfg = loadConfig(dir);
  if (!cfg) return null;

  const cached = readBriefCache(dir);
  const now = Date.now();
  if (cached && freshTtlMs > 0 && now - cached.cachedAtMs < freshTtlMs) {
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

export async function autoEnrollSharedMemory({
  hubClient,
  brainStateDir,
  label = `${os.hostname()} (hivra)`,
  clientKind = "local_cli",
  acceptConsent = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dir = resolveStateDir(brainStateDir);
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

export async function runMemoryCommand(
  sub,
  positionals = [],
  flags = {},
  { brainStateDir, homeDir = os.homedir(), fetchImpl = globalThis.fetch } = {},
) {
  const dir = resolveStateDir(brainStateDir || flags["brain-state-dir"]);
  const action = String(sub || "brief").trim().toLowerCase();

  if (action === "status") {
    return { ok: true, data: getSharedMemoryLocalStatus({ brainStateDir: dir }) };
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
    return runLocalMemoryBackfill({
      homeDir,
      brainStateDir: dir,
      sources: typeof flags.sources === "string" ? flags.sources : undefined,
      includeTranscripts: Boolean(flags["include-transcripts"]),
      customPaths,
      maxPages: flags["max-pages"] !== undefined ? Number(flags["max-pages"]) : undefined,
      sinceDays: flags["since-days"] !== undefined ? Number(flags["since-days"]) : undefined,
      dryRun: action === "scan" || Boolean(flags["dry-run"]),
      force: Boolean(flags.force),
      fetchImpl,
    });
  }

  const cfg = loadConfig(dir);
  if (!cfg) {
    return {
      ok: false,
      error: "Shared Memory is not enrolled on this machine yet. Run `hivra setup --accept-memory-consent` first.",
    };
  }

  let toolName = null;
  let toolArgs = {};

  if (action === "brief") {
    toolName = "memory_brief";
    if (flags.limit !== undefined) toolArgs.limit = Number(flags.limit);
  } else if (action === "recall") {
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("Usage: hivra mem recall <query> [--limit N]");
    toolName = "memory_recall";
    toolArgs = { query, ...(flags.limit !== undefined ? { limit: Number(flags.limit) } : {}) };
  } else if (action === "remember") {
    const title = positionals.join(" ").trim();
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    const rawBody = typeof flags.body === "string" ? flags.body : "";
    if (!title || !slug || !rawBody) {
      throw new Error("Usage: hivra mem remember <title> --slug <slug> --body <markdown> [--mode replace|append] [--pinned]");
    }
    toolName = "memory_remember";
    toolArgs = {
      title,
      slug,
      content: scrubSecretsFromText(rawBody),
      mode: flags.mode === "append" ? "append" : "replace",
      pinned: Boolean(flags.pinned),
      ...(flags.tags ? { tags: parseCsvFlag(flags.tags) } : {}),
      ...(flags.source ? { source: String(flags.source) } : {}),
      ...(flags["expected-revision"] !== undefined ? { expected_revision: Number(flags["expected-revision"]) } : {}),
    };
  } else if (action === "read") {
    const slug = (positionals[0] || flags.slug || "").trim();
    if (!slug) throw new Error("Usage: hivra mem read <slug>");
    toolName = "memory_read";
    toolArgs = { slug, ...(flags.source ? { source: String(flags.source) } : {}) };
  } else if (action === "forget") {
    const slug = (positionals[0] || flags.slug || "").trim();
    if (!slug) throw new Error("Usage: hivra mem forget <slug> [--reason <text>]");
    toolName = "memory_forget";
    toolArgs = { slug, ...(flags.reason ? { reason: String(flags.reason) } : {}) };
  } else if (action === "list") {
    toolName = "memory_list";
    toolArgs = {
      ...(flags.tag ? { tag: String(flags.tag) } : {}),
      ...(flags.source ? { source: String(flags.source) } : {}),
      ...(flags.pinned ? { pinned: true } : {}),
      ...(flags.limit !== undefined ? { limit: Number(flags.limit) } : {}),
    };
  } else if (action === "handoff") {
    const title = positionals.join(" ").trim();
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    if (!title || !slug) {
      throw new Error("Usage: hivra mem handoff <title> --slug <slug> [--status open|in_progress|blocked|done] [--assigned-to <peer>] [--body <markdown>]");
    }
    toolName = "memory_handoff";
    toolArgs = {
      title,
      slug,
      content: scrubSecretsFromText(typeof flags.body === "string" && flags.body ? flags.body : title),
      status: typeof flags.status === "string" ? flags.status : "open",
      ...(flags["assigned-to"] ? { assigned_to: String(flags["assigned-to"]) } : {}),
      ...(flags.from ? { from_agent: String(flags.from) } : {}),
    };
  } else if (action === "claim") {
    const slug = (positionals[0] || flags.slug || "").trim();
    const expected = flags["expected-revision"] !== undefined ? Number(flags["expected-revision"]) : undefined;
    if (!slug || expected === undefined || !Number.isFinite(expected)) {
      throw new Error("Usage: hivra mem claim <slug> --expected-revision <n> [--status in_progress|done|blocked] [--note <text>]");
    }
    toolName = "memory_claim";
    toolArgs = {
      slug,
      expected_revision: expected,
      status: typeof flags.status === "string" ? flags.status : "in_progress",
      ...(flags.note ? { note: scrubSecretsFromText(String(flags.note)) } : {}),
    };
  } else {
    throw new Error("Usage: hivra mem <brief|recall|remember|read|forget|list|handoff|claim|backfill|scan|status>");
  }

  const resp = await callTool({
    stateDir: dir,
    name: toolName,
    arguments: toolArgs,
    fetchImpl,
  });
  const extracted = extractTextFromMcpResponse(resp);
  if (!extracted.isError) {
    if (action === "brief" && extracted.text.trim()) {
      writeBriefCache(dir, extracted.text.trim());
    } else if (action === "remember" || action === "forget" || action === "handoff" || action === "claim") {
      invalidateBriefCache(dir);
    }
  }
  return {
    ok: !extracted.isError,
    tool: toolName,
    text: extracted.text,
    raw: resp,
  };
}
