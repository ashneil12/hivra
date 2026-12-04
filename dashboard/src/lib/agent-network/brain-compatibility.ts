// Single source of truth for which Hivra agent / product types support
// Shared Memory, which runtimes can be auto-wired with zero setup on launch,
// and where each runtime reads its native SKILL.md directory.
//
// Proactively classifies both existing AND future catalog apps/agents from
// their manifest metadata (or explicit `manifest.sharedMemory` override) so
// dropping new catalog entries never requires manual allowlist maintenance.

import { getClientCatalogSharedMemoryInput } from "@/lib/hivra/catalog-manifests/client-index";
import type { CatalogAppManifest } from "@/lib/hivra/catalog-manifests/schema";

export type BrainLinkRuntime = "claude-code" | "codex" | "hermes" | "aeon";

export type SharedMemorySupportMode = "auto_seed" | "compatible" | "none";

export interface SharedMemoryCompatibility {
  compatible: boolean;
  mode: SharedMemorySupportMode;
  runtime: BrainLinkRuntime | null;
  reason: string;
}

const AUTO_SEED_RUNTIME_BY_TYPE: Record<string, BrainLinkRuntime> = {
  "claude-code": "claude-code",
  codex: "codex",
  hermes: "hermes",
  "hermes-computer": "hermes",
  aeon: "aeon",
};

/**
 * First-party built-in AI agent types (outside the universal catalog) that can
 * participate in Hivra Shared Memory.
 */
export const COMPATIBLE_SHARED_MEMORY_AGENT_TYPES: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "hermes",
  "hermes-computer",
  "aeon",
  "openclaw",
  "agent-zero",
  "openbot",
  "nuphos",
  "deepseek-harness",
]);

const BUILTIN_NON_AGENT_TYPES: ReadonlySet<string> = new Set([
  "github-app",
  "ubuntu-desktop",
  "ubuntu-server",
  "linux-desktop",
  "linux-terminal",
  "claude-code-sandbox",
  "omarchy",
  "windows",
]);

const SKILL_PATH_BY_RUNTIME: Record<BrainLinkRuntime, string> = {
  "claude-code": ".claude/skills/hivra-shared-memory/SKILL.md",
  // Codex reads OpenAI skills spec directory (~/.agents/skills), not ~/.codex/skills.
  codex: ".agents/skills/hivra-shared-memory/SKILL.md",
  hermes: ".hermes/skills/hivra-shared-memory/SKILL.md",
  aeon: ".claude/skills/hivra-shared-memory/SKILL.md",
};

const COMPATIBLE_CATALOG_BADGES: ReadonlySet<string> = new Set([
  "personal agent",
  "coding agent",
  "ai workspace",
  "mcp agent",
  "swe agent",
  "rust agent",
]);

const CATALOG_AGENT_INTENT_RE =
  /\b(ai agents?|coding agents?|software engineering agent|marketing agent|general-purpose .* agent|autonomous(?:,\s*persistent)?(?: personal)? ai agents?|multi-agent|agent orchestrat\w*|agent framework|farm of .* agents|team of ai bots|personal ai assistant|ai assistant|ai companion|ai home companion|ai chat assistant|ai chat workspace|open-source chatgpt|ai workspace for ai agents|control plane for ai agents|remote control for your coding agents|build ai agents|self-hosted ai agent|pi coding agent|llm chat|chat interface for llms|claude code|openclaw|codex|hermes|nanobot|zeroclaw|picoclaw|opencode|openhands|aider|qwen-code|anythingllm|open webui|open-webui|librechat|lobechat)\b/i;

const CATALOG_NON_AGENT_EXCLUDE_RE =
  /\b(vector database|vector search|model server|api server|api proxy|api2api|2api|router|gateway|load balancer|media server|jellyfin|plex|latex|file browser|file server|smb|sftp|podcast|supermarket|meal planner|recipe|email testing|smtp|rss|atom|feed manager|analytics|visibility tracking|artifact server|web search|tavily|design editor|kubernetes|note-taking|evernote|obsidian|google keep|jira alternative|stock portfolio|contact management|file and note sharing|langfuse|monitoring and management of ai|nutrition|gym|workout|uptime|monitor|torrent|download|music|book|comic|manga|calendar|finance|budget|invoice|erp|crm|cms|blog|search and research infrastructure|agent infrastructure|business os|persistent memory for ai|graphics card|run large ai chat models)\b/i;

function normalizeType(type?: string | null): string {
  return typeof type === "string" ? type.trim().toLowerCase() : "";
}

export type CatalogManifestCompatibilityInput = Pick<
  CatalogAppManifest,
  "id" | "name" | "tagline" | "category" | "badge" | "sharedMemory"
> & {
  description?: string;
  jobs?: readonly string[];
};

/**
 * Proactively classifies a universal catalog manifest (current or future) as
 * Shared Memory compatible or non-agent. Honors an explicit `manifest.sharedMemory`
 * declaration first, then infers cleanly from badge, name, and tagline.
 */
export function inferCatalogSharedMemoryCompatibility(
  manifest: CatalogManifestCompatibilityInput,
): SharedMemoryCompatibility {
  const runtime = brainLinkRuntimeForType(manifest.id);

  if (manifest.sharedMemory === "none") {
    return { compatible: false, mode: "none", runtime: null, reason: "manifest_explicit_none" };
  }
  if (manifest.sharedMemory === "auto") {
    return {
      compatible: true,
      mode: runtime ? "auto_seed" : "compatible",
      runtime,
      reason: "manifest_explicit_auto",
    };
  }
  if (manifest.sharedMemory === "compatible") {
    return {
      compatible: true,
      mode: "compatible",
      runtime,
      reason: "manifest_explicit_compatible",
    };
  }

  const summary = `${manifest.name ?? ""} — ${manifest.tagline ?? ""}`;
  if (CATALOG_NON_AGENT_EXCLUDE_RE.test(summary)) {
    return { compatible: false, mode: "none", runtime: null, reason: "catalog_excluded_non_agent" };
  }

  const badgeLower = (manifest.badge ?? "").trim().toLowerCase();
  if (COMPATIBLE_CATALOG_BADGES.has(badgeLower) || CATALOG_AGENT_INTENT_RE.test(summary)) {
    return {
      compatible: true,
      mode: runtime ? "auto_seed" : "compatible",
      runtime,
      reason: "catalog_inferred_agent",
    };
  }

  return { compatible: false, mode: "none", runtime: null, reason: "catalog_non_agent" };
}

/**
 * Classifies any Hivra launch profile or agent type (built-in or universal
 * catalog) for Shared Memory compatibility.
 */
export function classifySharedMemoryCompatibility(
  type?: string | null,
): SharedMemoryCompatibility {
  const normalized = normalizeType(type);
  if (!normalized) {
    return { compatible: false, mode: "none", runtime: null, reason: "empty_type" };
  }

  const autoRuntime = AUTO_SEED_RUNTIME_BY_TYPE[normalized] ?? null;
  if (autoRuntime) {
    return {
      compatible: true,
      mode: "auto_seed",
      runtime: autoRuntime,
      reason: "builtin_auto_seed",
    };
  }

  if (COMPATIBLE_SHARED_MEMORY_AGENT_TYPES.has(normalized)) {
    return {
      compatible: true,
      mode: "compatible",
      runtime: null,
      reason: "builtin_agent",
    };
  }

  if (BUILTIN_NON_AGENT_TYPES.has(normalized)) {
    return {
      compatible: false,
      mode: "none",
      runtime: null,
      reason: "builtin_non_agent",
    };
  }

  const catalogInput = getClientCatalogSharedMemoryInput(normalized);
  if (catalogInput) {
    return inferCatalogSharedMemoryCompatibility(catalogInput);
  }

  return { compatible: false, mode: "none", runtime: null, reason: "unknown_type" };
}

/** True iff this agent/product type supports Hivra Shared Memory. */
export function isSharedMemoryCompatibleType(type?: string | null): boolean {
  return classifySharedMemoryCompatibility(type).compatible;
}

/**
 * Returns the auto-seeded MCP/skill runtime flavor for a compatible agent type,
 * or `null` when the type is incompatible or does not support automatic box seeding.
 */
export function brainLinkRuntimeForType(type?: string | null): BrainLinkRuntime | null {
  const normalized = normalizeType(type);
  if (!normalized) return null;
  return AUTO_SEED_RUNTIME_BY_TYPE[normalized] ?? null;
}

/** Box-home-relative path where the Hivra Shared Memory SKILL.md should be written. */
export function brainSkillPathForRuntime(runtime: BrainLinkRuntime): string {
  return SKILL_PATH_BY_RUNTIME[runtime];
}
